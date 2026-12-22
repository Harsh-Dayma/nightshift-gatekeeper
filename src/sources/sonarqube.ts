import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { NightshiftConfig } from "../config.js";
import { windowsShellCommand } from "../tools/tirion.js";
import type { SonarIssue } from "../types.js";

export type QualityGateStatus = "OK" | "ERROR" | "NONE" | "UNKNOWN";

export interface ScanOutcome {
  ok: boolean;
  mode: "sonarcloud" | "local-static";
  exitCode: number;
  summary: string;
  logPath?: string;
}

export interface SonarIssueQuery {
  /** Branch to inspect. Omit for the project's main branch. */
  branch?: string;
}

export interface SonarClient {
  readonly mode: "sonarcloud" | "local-static";
  /** Unresolved issues on the base branch (the work queue). */
  listIssues(): Promise<SonarIssue[]>;
  /** Re-query one issue key (optionally on a branch). */
  getIssue(key: string, opts?: SonarIssueQuery): Promise<SonarIssue | null>;
  /**
   * Issues in the same file with the same rule (optionally on a branch).
   * Guards against issue keys being re-minted by a new analysis.
   */
  findMatchingIssues(issue: SonarIssue, opts?: SonarIssueQuery): Promise<SonarIssue[]>;
  getQualityGateStatus(opts?: SonarIssueQuery): Promise<QualityGateStatus>;
  /** Trigger (or, for the local fallback, re-run) analysis for a branch. */
  runAnalysis(opts: { branch: string }): Promise<ScanOutcome>;
}

function authHeaders(token: string): Record<string, string> {
  const encoded = Buffer.from(`${token}:`).toString("base64");
  return {
    Authorization: `Basic ${encoded}`,
    Accept: "application/json",
  };
}

function splitComponent(component: string): string {
  const colonIdx = component.indexOf(":");
  return colonIdx >= 0 ? component.slice(colonIdx + 1) : component;
}

export function mapSonarIssue(raw: Record<string, unknown>): SonarIssue {
  const component = String(raw.component || "");
  return {
    key: String(raw.key || ""),
    rule: String(raw.rule || ""),
    severity: (raw.severity as SonarIssue["severity"]) || "MAJOR",
    type: (raw.type as SonarIssue["type"]) || "CODE_SMELL",
    component,
    file: splitComponent(component),
    line: Number(raw.line || 1),
    message: String(raw.message || ""),
    effort: raw.effort ? String(raw.effort) : undefined,
    creationDate: raw.creationDate ? String(raw.creationDate) : undefined,
    updateDate: raw.updateDate ? String(raw.updateDate) : undefined,
  };
}

function mapHotspot(raw: Record<string, unknown>): SonarIssue {
  const component = String(raw.component || "");
  const probability = String(raw.vulnerabilityProbability || "MEDIUM").toUpperCase();
  const severity: SonarIssue["severity"] =
    probability === "HIGH" ? "CRITICAL" : probability === "LOW" ? "MINOR" : "MAJOR";
  return {
    key: String(raw.key || ""),
    rule: String(raw.ruleKey || ""),
    severity,
    type: "SECURITY_HOTSPOT",
    component,
    file: splitComponent(component),
    line: Number(raw.line || 1),
    message: String(raw.message || ""),
    effort: undefined,
    creationDate: raw.creationDate ? String(raw.creationDate) : undefined,
    updateDate: raw.updateDate ? String(raw.updateDate) : undefined,
  };
}

async function fetchJson(
  url: URL,
  headers: Record<string, string>,
  what: string
): Promise<Record<string, unknown>> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${what} failed: ${res.status} ${res.statusText}${body ? ` — ${body.slice(0, 200)}` : ""}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

export function createSonarCloudClient(config: NightshiftConfig): SonarClient {
  const base = config.sonarHostUrl;
  const headers = authHeaders(config.sonarToken);

  async function searchIssues(params: Record<string, string>): Promise<SonarIssue[]> {
    const all: SonarIssue[] = [];
    const pageSize = 500;
    for (let page = 1; page <= 20; page++) {
      const url = new URL(`${base}/api/issues/search`);
      url.searchParams.set("componentKeys", config.sonarProjectKey);
      url.searchParams.set("resolved", "false");
      url.searchParams.set("ps", String(pageSize));
      url.searchParams.set("p", String(page));
      for (const [k, v] of Object.entries(params)) {
        if (v) url.searchParams.set(k, v);
      }
      const data = await fetchJson(url, headers, `SonarQube /api/issues/search`);
      const batch = ((data.issues as Record<string, unknown>[] | undefined) || []).map(mapSonarIssue);
      all.push(...batch);
      const total = Number((data.paging as Record<string, unknown> | undefined)?.total ?? all.length);
      if (batch.length === 0 || all.length >= total) break;
    }
    return all;
  }

  async function searchHotspots(branch: string): Promise<SonarIssue[]> {
    const all: SonarIssue[] = [];
    try {
      for (let page = 1; page <= 10; page++) {
        const url = new URL(`${base}/api/hotspots/search`);
        url.searchParams.set("projectKey", config.sonarProjectKey);
        url.searchParams.set("status", "TO_REVIEW");
        url.searchParams.set("ps", "500");
        url.searchParams.set("p", String(page));
        if (branch) url.searchParams.set("branch", branch);
        const data = await fetchJson(url, headers, "SonarQube /api/hotspots/search");
        const batch = ((data.hotspots as Record<string, unknown>[] | undefined) || []).map(mapHotspot);
        all.push(...batch);
        const total = Number((data.paging as Record<string, unknown> | undefined)?.total ?? all.length);
        if (batch.length === 0 || all.length >= total) break;
      }
    } catch {
      // Hotspot listing may be unavailable on some plans; code issues still work.
    }
    return all;
  }

  let localFallback: SonarClient | null = null;
  let branchApiRestricted = false;
  const getLocalFallback = () => (localFallback ??= createLocalSonarClient(config));
  const isBranchForbidden = (err: unknown, branch?: string): boolean => {
    if (branch && branch !== config.targetBaseBranch && /\b403\b|Forbidden/i.test(String(err))) {
      branchApiRestricted = true;
      return true;
    }
    return false;
  };

  return {
    mode: "sonarcloud",

    async listIssues(): Promise<SonarIssue[]> {
      const branch = config.targetBaseBranch;
      const [issues, hotspots] = await Promise.all([
        searchIssues({ branch }),
        searchHotspots(branch),
      ]);
      return [...issues, ...hotspots];
    },

    async getIssue(key: string, opts: SonarIssueQuery = {}): Promise<SonarIssue | null> {
      if (branchApiRestricted && opts.branch && opts.branch !== config.targetBaseBranch) {
        return null;
      }
      const url = new URL(`${base}/api/issues/search`);
      url.searchParams.set("issues", key);
      url.searchParams.set("resolved", "false");
      if (opts.branch) url.searchParams.set("branch", opts.branch);
      try {
        const data = await fetchJson(url, headers, `SonarQube getIssue(${key})`);
        const first = ((data.issues as Record<string, unknown>[] | undefined) || [])[0];
        if (first && opts.branch && opts.branch !== config.targetBaseBranch) {
          // SonarCloud Free Plan may ignore ?branch= on ?issues=<key> and return main's issue;
          // if the issue is gone in localFallback, do not treat main's key as still present.
          const localMatch = await getLocalFallback().findMatchingIssues(mapSonarIssue(first), opts);
          if (!localMatch.some((m) => m.line === mapSonarIssue(first).line)) {
            return null;
          }
        }
        return first ? mapSonarIssue(first) : null;
      } catch (err) {
        if (isBranchForbidden(err, opts.branch)) return null;
        throw err;
      }
    },

    async findMatchingIssues(issue: SonarIssue, opts: SonarIssueQuery = {}): Promise<SonarIssue[]> {
      if (issue.type === "SECURITY_HOTSPOT") return [];
      try {
        const found = await searchIssues({
          rules: issue.rule,
          branch: opts.branch || "",
        });
        return found.filter((i) => i.file === issue.file);
      } catch (err) {
        if (isBranchForbidden(err, opts.branch)) {
          return getLocalFallback().findMatchingIssues(issue, opts);
        }
        throw err;
      }
    },

    async getQualityGateStatus(opts: SonarIssueQuery = {}): Promise<QualityGateStatus> {
      const url = new URL(`${base}/api/qualitygates/project_status`);
      url.searchParams.set("projectKey", config.sonarProjectKey);
      if (opts.branch) url.searchParams.set("branch", opts.branch);
      try {
        const data = await fetchJson(url, headers, "SonarQube quality gate check");
        const status = (data.projectStatus as { status?: string } | undefined)?.status;
        if (status === "OK" || status === "ERROR" || status === "NONE") return status;
        return "UNKNOWN";
      } catch (err) {
        if (isBranchForbidden(err, opts.branch)) {
          return getLocalFallback().getQualityGateStatus(opts);
        }
        throw err;
      }
    },

    async runAnalysis({ branch }): Promise<ScanOutcome> {
      const safeBranch = branch.replace(/[^a-zA-Z0-9._-]/g, "-");
      const logDir = path.join(config.runsDir, "sonar");
      fs.mkdirSync(logDir, { recursive: true });
      const logPath = path.join(logDir, `${safeBranch}.log`);
      // The token is passed via the SONAR_TOKEN env var (read natively by
      // sonar-scanner) so it never appears on the command line.
      const args = [
        `-Dsonar.projectKey=${config.sonarProjectKey}`,
        `-Dsonar.host.url=${config.sonarHostUrl}`,
        `-Dsonar.branch.name=${branch}`,
      ];
      if (config.sonarOrg) args.push(`-Dsonar.organization=${config.sonarOrg}`);
      if (!fs.existsSync(path.join(config.targetRepoDir, "sonar-project.properties"))) {
        args.push(
          "-Dsonar.sources=.",
          "-Dsonar.exclusions=node_modules/**,dist/**,build/**,coverage/**,.git/**"
        );
      }

      const bin = config.sonarScannerBin;
      const needsShell = process.platform === "win32" && !/\.(exe|com)$/i.test(bin);
      const timeoutMs = Math.max(30, config.sonarScannerTimeoutSec) * 1000;

      return new Promise<ScanOutcome>((resolve) => {
        let stdout = "";
        let stderr = "";
        let settled = false;
        const started = Date.now();
        const cmdSpec = needsShell
          ? windowsShellCommand(bin, args)
          : { cmd: bin, args };
        const child = spawn(cmdSpec.cmd, cmdSpec.args, {
          cwd: config.targetRepoDir,
          shell: false,
          windowsVerbatimArguments: needsShell,
          windowsHide: true,
          env: { ...process.env, SONAR_TOKEN: config.sonarToken },
          stdio: ["ignore", "pipe", "pipe"],
        });
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          const summary = `sonar-scanner timed out after ${config.sonarScannerTimeoutSec}s`;
          fs.writeFileSync(logPath, `${stdout}\n${stderr}\n${summary}\n`, "utf8");
          resolve({ ok: false, mode: "sonarcloud", exitCode: 124, summary, logPath });
        }, timeoutMs);

        const finish = (exitCode: number, extraError?: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const sanitize = (s: string) =>
            config.sonarToken ? s.split(config.sonarToken).join("***") : s;
          const cleanOut = sanitize(stdout);
          const cleanErr = sanitize(stderr);
          const header = `# sonar-scanner branch=${branch} exit=${exitCode} durationMs=${Date.now() - started}\n# cmd: ${bin} ${sanitize(args.join(" "))}\n\n`;
          fs.writeFileSync(logPath, `${header}${cleanOut}\n${cleanErr}`.trim() + "\n", "utf8");
          const tail = `${cleanErr}\n${cleanOut}`
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(-6)
            .join(" | ");
          const summary = (extraError || tail || `sonar-scanner exited with code ${exitCode}`).slice(0, 600);
          resolve({ ok: exitCode === 0, mode: "sonarcloud", exitCode, summary, logPath });
        };

        child.stdout.on("data", (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.on("error", (err: NodeJS.ErrnoException) => {
          const hint =
            err.code === "ENOENT"
              ? `sonar-scanner not found ("${bin}"). Install the SonarScanner CLI or set SONAR_SCANNER_BIN.`
              : String(err);
          finish(127, hint);
        });
        child.on("close", (code) => finish(code ?? 1));
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Local static scanner fallback
// ---------------------------------------------------------------------------

function walkTsFiles(dir: string, rootDir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, rootDir, out);
    } else if (/\.(ts|js|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(path.relative(rootDir, full).replace(/\\/g, "/"));
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasGlobalReplaceCall(lineText: string): boolean {
  const m = /\.replace\(\s*\/[^/\n]+\/([a-z]{1,6})\s*,/.exec(lineText);
  return Boolean(m?.[1]?.includes("g"));
}

function hasBacktrackingRegexTest(lineText: string): boolean {
  const testIdx = lineText.indexOf("/.test(");
  if (testIdx < 0) return false;
  const openIdx = lineText.lastIndexOf("/", testIdx - 1);
  if (openIdx < 0) return false;
  const body = lineText.slice(openIdx + 1, testIdx);
  return body.includes("(") && (body.includes(")+") || body.includes(")*"));
}

function hasCommentTodoOrFixme(lineText: string): boolean {
  const lineIdx = lineText.indexOf("//");
  if (lineIdx >= 0 && /\b(?:TODO|FIXME)\b/.test(lineText.slice(lineIdx))) return true;
  const blockIdx = lineText.indexOf("/*");
  return blockIdx >= 0 && /\b(?:TODO|FIXME)\b/.test(lineText.slice(blockIdx));
}

function findEmptyCatchBlocks(text: string): Array<{ index: number; raw: string }> {
  const matches: Array<{ index: number; raw: string }> = [];
  const catchHeadRe = /\bcatch\b/g;
  let head: RegExpExecArray | null;
  while ((head = catchHeadRe.exec(text)) !== null) {
    let i = head.index + 5;
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] === "(") {
      let depth = 1;
      i++;
      while (i < text.length && depth > 0) {
        if (text[i] === "(") depth++;
        else if (text[i] === ")") depth--;
        i++;
      }
      while (i < text.length && /\s/.test(text[i])) i++;
    }
    if (text[i] !== "{") continue;
    const openBrace = i;
    const closeBrace = text.indexOf("}", openBrace + 1);
    if (closeBrace < 0) continue;
    const body = text.slice(openBrace + 1, closeBrace);
    const nonComment = body
      .split(/\r?\n/)
      .map((l) => {
        const c = l.indexOf("//");
        return (c >= 0 ? l.slice(0, c) : l).trim();
      })
      .join("");
    if (nonComment.length === 0) {
      matches.push({ index: head.index, raw: text.slice(head.index, closeBrace + 1) });
    }
  }
  return matches;
}

function findSameBranchIfElse(text: string): Array<{ index: number; expr: string }> {
  const matches: Array<{ index: number; expr: string }> = [];
  const re =
    /\bif\s*\(([^)\n]{1,200})\)\s*\{\s*return\s+([^\s;{}\n][^;{}\n]{0,119});\s*\}\s*else\s*\{\s*return\s+([^\s;{}\n][^;{}\n]{0,119});\s*\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[2].trim() === m[3].trim()) {
      matches.push({ index: m.index, expr: m[2].trim() });
    }
  }
  return matches;
}

function findNestedTernaryOffsets(sanitized: string): number[] {
  const offsets: number[] = [];
  let i = 0;
  while (i < sanitized.length) {
    const q1 = sanitized.indexOf("?", i);
    if (q1 < 0) break;
    let colon = -1;
    let valid = true;
    for (let j = q1 + 1; j < sanitized.length; j++) {
      const ch = sanitized[j];
      if (ch === ";" || ch === "{" || ch === "}") {
        valid = false;
        break;
      }
      if (ch === "?" && colon >= 0) {
        offsets.push(q1);
        i = j + 1;
        valid = false;
        break;
      }
      if (ch === ":" && colon < 0) colon = j;
    }
    if (valid) i = q1 + 1;
    else if (offsets.length === 0 || offsets[offsets.length - 1] !== q1) i = q1 + 1;
  }
  return offsets;
}

function stripTrailingLineComment(lineText: string): string {
  let quote: string | null = null;
  for (let i = 0; i < lineText.length; i++) {
    const ch = lineText[i];
    if (quote) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "/" && lineText[i + 1] === "/") {
      return lineText.slice(0, i);
    }
  }
  return lineText;
}

type Draft = Omit<SonarIssue, "key" | "component"> & { anchor: string };

function detectFileIssues(rel: string, text: string): Draft[] {
  const lines = text.split(/\r?\n/);
  const drafts: Draft[] = [];
  const add = (
    rule: string,
    severity: SonarIssue["severity"],
    type: SonarIssue["type"],
    line: number,
    message: string,
    effort: string,
    anchor: string
  ) => {
    drafts.push({ rule, severity, type, line, message, effort, file: rel, anchor });
  };

  // --- line-oriented checks ---
  lines.forEach((lineText, i) => {
    const lineNum = i + 1;
    const trimmed = lineText.trim();
    const isComment = trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");

    if (!isComment) {
      // S1440: loose equality
      if (/[^=!<>]==[^=]/.test(lineText) || /[^!]!=[^=]/.test(lineText)) {
        // Ignore matches that are purely inside a string literal on this line.
        const withoutStrings = lineText.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
        if (/[^=!<>]==[^=]/.test(withoutStrings) || /[^!]!=[^=]/.test(withoutStrings)) {
          add(
            "typescript:S1440",
            "MAJOR",
            "CODE_SMELL",
            lineNum,
            "Change this code to use strict equality ('===' / '!==') instead of loose equality.",
            "5min",
            trimmed
          );
        }
      }

      // S3504: var
      if (/\bvar\s+[A-Za-z_$]/.test(lineText)) {
        add(
          "typescript:S3504",
          "MINOR",
          "CODE_SMELL",
          lineNum,
          "Unexpected var, use let or const instead.",
          "2min",
          trimmed
        );
      }

      // S1481: unused local const/let (simple heuristic, one file scope)
      const decl = /^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/.exec(lineText);
      if (decl && !/^\s*export\b/.test(lineText)) {
        const name = decl[1];
        if (!name.startsWith("_")) {
          const uses = text.match(new RegExp(`\\b${escapeRegExp(name)}\\b`, "g")) || [];
          if (uses.length === 1) {
            add(
              "typescript:S1481",
              "MINOR",
              "CODE_SMELL",
              lineNum,
              `Remove the declaration of the unused '${name}' variable.`,
              "5min",
              trimmed
            );
          }
        }
      }

      // S4624: nested template literal
      if (/\$\{\s*`[^`]*\$\{/.test(lineText)) {
        add(
          "typescript:S4624",
          "MAJOR",
          "CODE_SMELL",
          lineNum,
          "Refactor this template literal to avoid nested templates.",
          "5min",
          trimmed
        );
      }

      // S7781: replace with a global regex instead of replaceAll
      if (hasGlobalReplaceCall(lineText)) {
        add(
          "typescript:S7781",
          "MINOR",
          "CODE_SMELL",
          lineNum,
          "Prefer 'String#replaceAll()' over 'String#replace()' with a global regex.",
          "5min",
          trimmed
        );
      }

      // S2228: console.log
      if (/\bconsole\.log\s*\(/.test(lineText)) {
        add(
          "javascript:S2228",
          "MAJOR",
          "CODE_SMELL",
          lineNum,
          "Remove this console logging statement.",
          "5min",
          trimmed
        );
      }

      // S2068: hardcoded credential (security vulnerability → Scout skips)
      if (
        /\b[A-Za-z_$][\w$]*(?:password|passwd|pwd|secret|token|api_?key)\w*\s*[:=]\s*["'][^"']{8,}["']/i.test(
          lineText
        )
      ) {
        add(
          "typescript:S2068",
          "CRITICAL",
          "VULNERABILITY",
          lineNum,
          "Revoke and change this credential; do not hardcode passwords or secrets in source.",
          "30min",
          trimmed
        );
      }

      // S2245: weak PRNG (security hotspot → Scout skips)
      if (/\bMath\.random\s*\(/.test(lineText)) {
        add(
          "typescript:S2245",
          "CRITICAL",
          "SECURITY_HOTSPOT",
          lineNum,
          "Make sure that using this pseudorandom number generator is safe here.",
          "10min",
          trimmed
        );
      }

      // S5852: regex vulnerable to backtracking (security hotspot → Scout skips)
      if (hasBacktrackingRegexTest(lineText)) {
        add(
          "typescript:S5852",
          "CRITICAL",
          "SECURITY_HOTSPOT",
          lineNum,
          "Make sure the regex used here is not vulnerable to super-linear runtime due to backtracking.",
          "30min",
          trimmed
        );
      }
    }

    // S1135: TODO / FIXME comments
    if (hasCommentTodoOrFixme(lineText)) {
      add(
        "typescript:S1135",
        "INFO",
        "CODE_SMELL",
        lineNum,
        "Complete the task associated to this TODO comment.",
        "15min",
        trimmed
      );
    }
  });

  // --- multi-line checks ---
  // S2486: empty catch block (comments inside do not count as handling)
  for (const emptyCatch of findEmptyCatchBlocks(text)) {
    const line = lineNumberAt(text, emptyCatch.index);
    const anchor = emptyCatch.raw.replace(/\s+/g, " ").trim();
    add(
      "typescript:S2486",
      "MINOR",
      "CODE_SMELL",
      line,
      "Either log or rethrow this exception; do not leave the catch block empty.",
      "10min",
      anchor
    );
  }

  // S3923: all conditional branches return the same value (ternary or if/else)
  let m: RegExpExecArray | null;
  const sameBranchRe = /\?\s*(["'])([^"'\n]*)\1\s*:\s*\1\2\1/g;
  while ((m = sameBranchRe.exec(text)) !== null) {
    const line = lineNumberAt(text, m.index);
    add(
      "typescript:S3923",
      "MAJOR",
      "CODE_SMELL",
      line,
      "Remove this conditional structure or edit its branches so they are not all the same.",
      "15min",
      `same-branch:${m[1]}${m[2]}${m[1]}`
    );
  }
  for (const sameIfElse of findSameBranchIfElse(text)) {
    const line = lineNumberAt(text, sameIfElse.index);
    add(
      "typescript:S3923",
      "MAJOR",
      "CODE_SMELL",
      line,
      "Remove this conditional structure or edit its branches so they are not all the same.",
      "15min",
      `same-if-else:${sameIfElse.expr}`
    );
  }

  // S3358: nested ternary. Blank out string literals, comments, optional chaining
  // and nullish coalescing (same length) so `??` never looks like two ternaries.
  const sanitized = text
    .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, (lit) =>
      lit.replace(/[^\n]/g, " ")
    )
    .replace(/\?\?|\?\./g, "  ")
    .replace(/\/\/[^\n]*/g, (c) => " ".repeat(c.length));
  for (const offset of findNestedTernaryOffsets(sanitized)) {
    const line = lineNumberAt(sanitized, offset);
    const anchorLine = (lines[line - 1] || "").trim();
    add(
      "typescript:S3358",
      "MAJOR",
      "CODE_SMELL",
      line,
      "Extract this nested ternary operation into an independent statement.",
      "5min",
      `nested-ternary:${anchorLine}`
    );
  }

  // S1192: duplicated string literal (>= 10 chars, >= 3 times in the file)
  const literalCounts = new Map<string, Array<{ line: number }>>();
  lines.forEach((lineText, i) => {
    const trimmed = lineText.trim();
    if (
      trimmed.startsWith("//") ||
      trimmed.startsWith("*") ||
      trimmed.startsWith("/*") ||
      trimmed.startsWith("import ") ||
      (trimmed.startsWith("export ") && /\bfrom\b/.test(trimmed))
    ) {
      return;
    }
    const codeOnly = stripTrailingLineComment(lineText);
    const litRe = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;
    let lm: RegExpExecArray | null;
    while ((lm = litRe.exec(codeOnly)) !== null) {
      const token = lm[0];
      const inner = token.slice(1, -1);
      if (inner.length < 10) continue;
      const list = literalCounts.get(token) || [];
      list.push({ line: i + 1 });
      literalCounts.set(token, list);
    }
  });
  for (const [token, occurrences] of literalCounts) {
    if (occurrences.length >= 3) {
      add(
        "typescript:S1192",
        "MINOR",
        "CODE_SMELL",
        occurrences[0].line,
        `Define a constant instead of duplicating this literal ${token} ${occurrences.length} times.`,
        "10min",
        `literal:${token}`
      );
    }
  }

  // S1128: unused named imports
  const importRe = /import\s+(?:type\s+)?\{([\s\S]*?)\}\s+from\s+["'][^"']+["'];?/g;
  const importMatches: Array<{ start: number; end: number; index: number; specs: string }> = [];
  while ((m = importRe.exec(text)) !== null) {
    importMatches.push({ start: m.index, end: m.index + m[0].length, index: m.index, specs: m[1] });
  }
  let nonImportBody = "";
  let cursor = 0;
  for (const imp of importMatches) {
    nonImportBody += text.slice(cursor, imp.start) + " ";
    cursor = imp.end;
  }
  nonImportBody += text.slice(cursor);
  // Strip comments so an identifier mentioned only in a comment is still unused.
  const usageBody = nonImportBody
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ");
  for (const imp of importMatches) {
    const line = lineNumberAt(text, imp.index);
    const specs = imp.specs
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const spec of specs) {
      const cleaned = spec.replace(/^type\s+/, "").trim();
      const asMatch = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
      const localName = asMatch ? asMatch[1] : cleaned;
      if (!/^[A-Za-z_$][\w$]*$/.test(localName)) continue;
      const uses = usageBody.match(new RegExp(`\\b${escapeRegExp(localName)}\\b`, "g")) || [];
      if (uses.length === 0) {
        add(
          "typescript:S1128",
          "MINOR",
          "CODE_SMELL",
          line,
          `Remove this unused import of '${localName}'.`,
          "2min",
          `unused-import:${localName}`
        );
      }
    }
  }

  return drafts;
}

function stableKey(seed: string): string {
  return `LOCAL-${createHash("sha1").update(seed).digest("hex").slice(0, 10)}`;
}

/**
 * Local static scanner fallback when SONAR_TOKEN is not configured yet.
 * It mirrors the rules seeded in `nightshift-target` so the whole crew can be
 * exercised offline. Issue keys are content-addressed (rule + file + anchor),
 * so a rescan after a fix drops exactly the fixed issue and leaves the others
 * untouched.
 */
function scanTextForFile(rel: string, text: string, projectKey: string): SonarIssue[] {
  const drafts = detectFileIssues(rel, text);
  const issues: SonarIssue[] = [];
  const seen = new Map<string, number>();
  for (const d of drafts) {
    const id = `${d.rule}|${d.anchor}`;
    const occ = seen.get(id) ?? 0;
    seen.set(id, occ + 1);
    issues.push({
      key: stableKey(`${projectKey}|${rel}|${id}|${occ}`),
      rule: d.rule,
      severity: d.severity,
      type: d.type,
      component: `${projectKey}:${rel}`,
      file: d.file,
      line: d.line,
      message: d.message,
      effort: d.effort,
    });
  }
  return issues;
}

function sortIssues(issues: SonarIssue[]): SonarIssue[] {
  // Deterministic order: file, line, rule, key.
  return issues.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.rule.localeCompare(b.rule) ||
      a.key.localeCompare(b.key)
  );
}

export function scanLocalStaticIssues(
  targetDir: string,
  projectKey = "nightshift-target"
): SonarIssue[] {
  const srcDir = path.join(targetDir, "src");
  const scanRoot = fs.existsSync(srcDir) ? srcDir : targetDir;
  const files = walkTsFiles(scanRoot, targetDir);
  const issues: SonarIssue[] = [];
  for (const rel of files) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(targetDir, rel), "utf8");
    } catch {
      continue;
    }
    issues.push(...scanTextForFile(rel, text, projectKey));
  }
  return sortIssues(issues);
}

const GIT_PATHS =
  process.platform === "win32"
    ? [
        "C:\\Program Files\\Git\\cmd\\git.exe",
        "C:\\Program Files\\Git\\bin\\git.exe",
        "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
      ]
    : ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"];

function getGitBinary(): string {
  for (const candidate of GIT_PATHS) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "git";
}

const GIT_BIN = getGitBinary();

function gitShow(cwd: string, args: string[]): string | null {
  try {
    return execFileSync(GIT_BIN, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/**
 * Scan the `src/` tree of a git ref (the base branch) without touching the
 * working tree. Used by the local fallback to tell "new" issues on a branch
 * apart from pre-existing tech debt, mirroring SonarQube's Clean-as-You-Code
 * gate on branches. Returns null when the ref cannot be read.
 */
export function scanLocalStaticRef(
  targetDir: string,
  ref: string,
  projectKey = "nightshift-target"
): SonarIssue[] | null {
  const listing = gitShow(targetDir, ["ls-tree", "-r", "--name-only", ref, "--", "src"]);
  if (listing === null) return null;
  const files = listing
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((f) => f.startsWith("src/") && /\.(ts|js|mjs|cjs)$/.test(f) && !f.endsWith(".d.ts"))
    .sort((a, b) => a.localeCompare(b));
  const issues: SonarIssue[] = [];
  for (const rel of files) {
    const content = gitShow(targetDir, ["show", `${ref}:${rel}`]);
    if (content === null) continue;
    issues.push(...scanTextForFile(rel, content, projectKey));
  }
  return sortIssues(issues);
}

function isBlockingOnMain(issue: SonarIssue): boolean {
  return (issue.type === "CODE_SMELL" || issue.type === "BUG") && issue.severity !== "INFO";
}

/** Full-project gate used on the base branch: RED while any non-INFO smell/bug remains. */
export function localGateStatus(issues: SonarIssue[]): QualityGateStatus {
  return issues.some(isBlockingOnMain) ? "ERROR" : "OK";
}

/**
 * Branch gate used by the local fallback (Clean-as-You-Code semantics): OK when
 * the branch introduces no new non-INFO issue compared with the base ref.
 * Pre-existing debt does not block a single-issue branch, exactly like the
 * SonarQube "Sonar way" gate that judges new code on branches.
 */
export function localBranchGateStatus(
  current: SonarIssue[],
  base: SonarIssue[]
): QualityGateStatus {
  const baseKeys = new Set(base.map((i) => i.key));
  const introduced = current.filter((i) => i.severity !== "INFO" && !baseKeys.has(i.key));
  return introduced.length === 0 ? "OK" : "ERROR";
}

export function createLocalSonarClient(config: NightshiftConfig): SonarClient {
  const scan = () => scanLocalStaticIssues(config.targetRepoDir, config.sonarProjectKey);
  const baseScan = (): SonarIssue[] | null => {
    for (const ref of [config.targetBaseBranch, `origin/${config.targetBaseBranch}`]) {
      const res = scanLocalStaticRef(config.targetRepoDir, ref, config.sonarProjectKey);
      if (res !== null) return res;
    }
    return null;
  };
  return {
    mode: "local-static",
    async listIssues() {
      return scan();
    },
    async getIssue(key: string) {
      return scan().find((x) => x.key === key) || null;
    },
    async findMatchingIssues(issue: SonarIssue) {
      return scan().filter((x) => x.rule === issue.rule && x.file === issue.file);
    },
    async getQualityGateStatus(opts: SonarIssueQuery = {}) {
      const current = scan();
      if (!opts.branch) return localGateStatus(current);
      const base = baseScan();
      if (base === null) return localGateStatus(current);
      return localBranchGateStatus(current, base);
    },
    async runAnalysis({ branch }) {
      const current = scan();
      const base = baseScan();
      const gate =
        base === null ? localGateStatus(current) : localBranchGateStatus(current, base);
      const introduced =
        base === null
          ? 0
          : current.filter((i) => i.severity !== "INFO" && !new Set(base.map((b) => b.key)).has(i.key))
              .length;
      return {
        ok: true,
        mode: "local-static",
        exitCode: 0,
        summary: `local-static rescan on ${branch}: ${current.length} issue(s) in tree, ${introduced} new vs ${config.targetBaseBranch}, branch gate ${gate}`,
      };
    },
  };
}

export function createSonarClient(config: NightshiftConfig): SonarClient {
  if (config.sonarToken) {
    return createSonarCloudClient(config);
  }
  return createLocalSonarClient(config);
}
