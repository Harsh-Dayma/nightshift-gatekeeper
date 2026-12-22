import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { NightshiftConfig } from "../config.js";
import { createSonarClient, type QualityGateStatus } from "../sources/sonarqube.js";
import type { SonarIssue } from "../types.js";

const execFileAsync = promisify(execFile);

export interface CheckStatus {
  ok: boolean;
  label: string;
  detail: string;
}

export interface SystemHealthReport {
  checkedAt: string;
  sonarqube: CheckStatus & { mode: "sonarcloud" | "local-static"; gate: QualityGateStatus };
  tirion: CheckStatus;
  githubCli: CheckStatus;
  memoryDb: CheckStatus & { embedderConfigured: boolean };
  targetRepo: CheckStatus & { branch?: string };
  liveBacklog: {
    ok: boolean;
    gate: QualityGateStatus;
    issues: SonarIssue[];
    error?: string;
    fetchedAt: string;
  };
}

async function execQuiet(cmd: string, args: string[], cwd?: string): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      shell: process.platform === "win32",
      timeout: 6000,
    });
    return { ok: true, out: `${stdout}\n${stderr}`.trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, out: `${e.stdout || ""}\n${e.stderr || e.message || ""}`.trim() };
  }
}

function trimTrailingPunctuation(line: string): string {
  let end = line.length;
  while (end > 0 && /[,:\s]/.test(line[end - 1])) {
    end -= 1;
  }
  return line.slice(0, end);
}

export async function checkSystemHealth(config: NightshiftConfig): Promise<SystemHealthReport> {
  const checkedAt = new Date().toISOString();
  const sonar = createSonarClient(config);

  const [backlogResult, tirionRes, ghRes, gitBranchRes] = await Promise.all([
    (async () => {
      try {
        const [gate, issues] = await Promise.all([
          sonar.getQualityGateStatus(),
          sonar.listIssues(),
        ]);
        return { ok: true, gate, issues, fetchedAt: new Date().toISOString() };
      } catch (err) {
        return {
          ok: false,
          gate: "UNKNOWN" as QualityGateStatus,
          issues: [] as SonarIssue[],
          error: String(err).slice(0, 300),
          fetchedAt: new Date().toISOString(),
        };
      }
    })(),
    execQuiet(config.tirionBin || "tirion", ["auth", "status"]),
    execQuiet("gh", ["auth", "status"]),
    execQuiet("git", ["rev-parse", "--abbrev-ref", "HEAD"], config.targetRepoDir),
  ]);

  const tirionConfigured =
    tirionRes.ok &&
    /(configured|oauth|authenticated|active)/i.test(tirionRes.out) &&
    !/no \[provider_profiles/i.test(tirionRes.out);

  const ghAuthed = ghRes.ok && /Logged in to github\.com/i.test(ghRes.out);
  const memExists = fs.existsSync(config.memoryDbPath);
  const repoExists = fs.existsSync(path.join(config.targetRepoDir, ".git"));

  return {
    checkedAt,
    sonarqube: {
      ok: backlogResult.ok,
      mode: sonar.mode,
      gate: backlogResult.gate,
      label: sonar.mode === "sonarcloud" ? "SonarQube Cloud" : "Local Static Fallback",
      detail: backlogResult.ok
        ? `Connected (${config.sonarProjectKey}) · Gate: ${backlogResult.gate} · ${backlogResult.issues.length} open items`
        : backlogResult.error || "Connection failed",
    },
    tirion: {
      ok: tirionConfigured,
      label: "Tirion CLI",
      detail: tirionConfigured
        ? "Authenticated & ready for headless runs"
        : tirionRes.out
          ? "Installed, provider not authenticated — run `tirion auth login --setup`"
          : "Not found on PATH",
    },
    githubCli: {
      ok: ghAuthed,
      label: "GitHub CLI (gh)",
      detail: ghAuthed
        ? "Authenticated for PR creation"
        : !ghRes.out || /not recognized|not found|ENOENT/i.test(ghRes.out)
          ? "Not found on PATH — install GitHub CLI or run `gh auth login`"
          : trimTrailingPunctuation(ghRes.out.split(/\r?\n/)[0] || "") ||
            "Not logged in — run `gh auth login`",
    },
    memoryDb: {
      ok: true,
      embedderConfigured: Boolean(config.geminiApiKey),
      label: "Omega SQLite Memory",
      detail: `${memExists ? "SQLite active" : "Ready (will initialize on first write)"} · ${config.geminiApiKey ? "Gemini embeddings enabled" : "Lexical + Graph only (no GEMINI_API_KEY)"}`,
    },
    targetRepo: {
      ok: repoExists || Boolean(config.targetRepoUrl.trim()),
      branch: gitBranchRes.ok ? gitBranchRes.out : undefined,
      label: "Target Repository",
      detail: repoExists
        ? `${path.basename(config.targetRepoDir)} (branch: ${gitBranchRes.ok ? gitBranchRes.out : "unknown"})`
        : config.targetRepoUrl.trim()
          ? `Ready to auto-clone ${config.targetRepoUrl.trim()} into ${config.targetRepoDir}`
          : `Missing git repository at ${config.targetRepoDir}`,
    },
    liveBacklog: backlogResult,
  };
}
