import fs from "node:fs";
import path from "node:path";
import type { NightshiftConfig } from "../config.js";
import type { SonarIssue } from "../types.js";

export type QualityGateStatus = "OK" | "ERROR" | "NONE" | "UNKNOWN";

export interface SonarClient {
  listIssues(): Promise<SonarIssue[]>;
  getIssue(key: string): Promise<SonarIssue | null>;
  getQualityGateStatus(): Promise<QualityGateStatus>;
  readonly mode: "sonarcloud" | "local-static";
}

function authHeaders(token: string): Record<string, string> {
  const encoded = Buffer.from(`${token}:`).toString("base64");
  return {
    Authorization: `Basic ${encoded}`,
    Accept: "application/json",
  };
}

function mapSonarIssue(raw: Record<string, unknown>): SonarIssue {
  const component = String(raw.component || "");
  const colonIdx = component.indexOf(":");
  const file = colonIdx >= 0 ? component.slice(colonIdx + 1) : component;
  return {
    key: String(raw.key || ""),
    rule: String(raw.rule || ""),
    severity: (raw.severity as SonarIssue["severity"]) || "MAJOR",
    type: (raw.type as SonarIssue["type"]) || "CODE_SMELL",
    component,
    file,
    line: Number(raw.line || 1),
    message: String(raw.message || ""),
    effort: raw.effort ? String(raw.effort) : undefined,
  };
}

export function createSonarCloudClient(config: NightshiftConfig): SonarClient {
  const base = config.sonarHostUrl;
  const headers = authHeaders(config.sonarToken);

  return {
    mode: "sonarcloud",
    async listIssues(): Promise<SonarIssue[]> {
      const url = new URL(`${base}/api/issues/search`);
      url.searchParams.set("componentKeys", config.sonarProjectKey);
      url.searchParams.set("resolved", "false");
      url.searchParams.set("ps", "100");
      if (config.sonarOrg) url.searchParams.set("organization", config.sonarOrg);

      const res = await fetch(url, { headers });
      if (!res.ok) {
        throw new Error(`SonarQube /api/issues/search failed: ${res.status} ${res.statusText}`);
      }
      const data = (await res.json()) as { issues?: Record<string, unknown>[] };
      return (data.issues || []).map(mapSonarIssue);
    },

    async getIssue(key: string): Promise<SonarIssue | null> {
      const url = new URL(`${base}/api/issues/search`);
      url.searchParams.set("issues", key);
      url.searchParams.set("resolved", "false");
      const res = await fetch(url, { headers });
      if (!res.ok) {
        throw new Error(`SonarQube getIssue(${key}) failed: ${res.status}`);
      }
      const data = (await res.json()) as { issues?: Record<string, unknown>[] };
      const first = (data.issues || [])[0];
      return first ? mapSonarIssue(first) : null;
    },

    async getQualityGateStatus(): Promise<QualityGateStatus> {
      const url = new URL(`${base}/api/qualitygates/project_status`);
      url.searchParams.set("projectKey", config.sonarProjectKey);
      const res = await fetch(url, { headers });
      if (!res.ok) {
        throw new Error(`SonarQube quality gate check failed: ${res.status}`);
      }
      const data = (await res.json()) as { projectStatus?: { status?: string } };
      const status = data.projectStatus?.status;
      if (status === "OK" || status === "ERROR" || status === "NONE") return status;
      return "UNKNOWN";
    },
  };
}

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
  return out;
}

/**
 * Local static scanner fallback when SONAR_TOKEN is not yet configured.
 * Scans the target repo for common SonarQube TypeScript rules so the full crew
 * and Mission Control UI can be exercised offline before connecting SonarQube Cloud.
 */
export function scanLocalStaticIssues(targetDir: string, projectKey = "nightshift-target"): SonarIssue[] {
  const files = walkTsFiles(path.join(targetDir, "src"), targetDir);
  const issues: SonarIssue[] = [];
  let idx = 1;

  for (const rel of files) {
    const full = path.join(targetDir, rel);
    const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);

    lines.forEach((lineText, i) => {
      const lineNum = i + 1;
      const trimmed = lineText.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;

      if (/[^!=]==[^=]/.test(lineText) || /[^!]!=[^=]/.test(lineText)) {
        issues.push({
          key: `LOCAL-${idx++}`,
          rule: "typescript:S1440",
          severity: "MAJOR",
          type: "CODE_SMELL",
          component: `${projectKey}:${rel}`,
          file: rel,
          line: lineNum,
          message: "Use '===' and '!==' instead of '==' and '!='.",
          effort: "5min",
        });
      }

      if (/catch\s*\([^)]*\)\s*\{\s*\}/.test(lineText)) {
        issues.push({
          key: `LOCAL-${idx++}`,
          rule: "typescript:S2486",
          severity: "MINOR",
          type: "CODE_SMELL",
          component: `${projectKey}:${rel}`,
          file: rel,
          line: lineNum,
          message: "Either log or rethrow this exception; empty catch block.",
          effort: "10min",
        });
      }

      if (/\bvar\s+\w+/.test(lineText)) {
        issues.push({
          key: `LOCAL-${idx++}`,
          rule: "typescript:S3504",
          severity: "MINOR",
          type: "CODE_SMELL",
          component: `${projectKey}:${rel}`,
          file: rel,
          line: lineNum,
          message: "Unexpected var, use let or const instead.",
          effort: "2min",
        });
      }

      if (/TODO|FIXME/.test(lineText)) {
        issues.push({
          key: `LOCAL-${idx++}`,
          rule: "typescript:S1135",
          severity: "INFO",
          type: "CODE_SMELL",
          component: `${projectKey}:${rel}`,
          file: rel,
          line: lineNum,
          message: "Complete the task associated to this TODO/FIXME comment.",
          effort: "15min",
        });
      }

      if (/(password|secret|token|md5|sha1|createHash)/i.test(lineText) && /(auth|crypto|session|token)/i.test(rel)) {
        issues.push({
          key: `LOCAL-${idx++}`,
          rule: "typescript:S4790",
          severity: "CRITICAL",
          type: "SECURITY_HOTSPOT",
          component: `${projectKey}:${rel}`,
          file: rel,
          line: lineNum,
          message: "Review cryptographic/auth handling in sensitive module.",
          effort: "30min",
        });
      }
    });
  }

  return issues;
}

export function createLocalSonarClient(config: NightshiftConfig): SonarClient {
  return {
    mode: "local-static",
    async listIssues() {
      return scanLocalStaticIssues(config.targetRepoDir, config.sonarProjectKey);
    },
    async getIssue(key: string) {
      const all = scanLocalStaticIssues(config.targetRepoDir, config.sonarProjectKey);
      return all.find((x) => x.key === key) || null;
    },
    async getQualityGateStatus() {
      const all = scanLocalStaticIssues(config.targetRepoDir, config.sonarProjectKey);
      const actionable = all.filter((i) => i.type !== "SECURITY_HOTSPOT" && i.severity !== "INFO");
      return actionable.length === 0 ? "OK" : "ERROR";
    },
  };
}

export function createSonarClient(config: NightshiftConfig): SonarClient {
  if (config.sonarToken) {
    return createSonarCloudClient(config);
  }
  return createLocalSonarClient(config);
}
