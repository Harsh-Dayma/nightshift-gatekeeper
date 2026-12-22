import fs from "node:fs";
import path from "node:path";

export interface NightshiftConfig {
  /** Directory the crew was started from (used to resolve relative paths). */
  rootDir: string;
  // SonarQube Cloud (work queue + acceptance gate)
  sonarHostUrl: string;
  sonarToken: string;
  sonarProjectKey: string;
  sonarOrg: string;
  sonarScannerBin: string;
  sonarScannerTimeoutSec: number;
  // Target repo (the sandbox the crew fixes)
  targetRepoUrl: string;
  targetRepoDir: string;
  targetBaseBranch: string;
  targetTestCmd: string;
  targetCoverageCmd: string;
  // Run limits
  maxIssuesPerNight: number;
  maxRetries: number;
  tirionTimeoutSec: number;
  tirionBin: string;
  tirionPromptMode: "inline" | "@path";
  gatePollTimeoutSec: number;
  gatePollIntervalSec: number;
  minRunHours: number;
  maxRunHours: number;
  watchPollSec: number;
  // Scout policy
  scoutSkipRisky: boolean;
  scoutExtraSkipRules: string[];
  // UI / delivery
  uiPort: number;
  discordWebhookUrl: string;
  // Memory (Omega vector search + knowledge graph)
  geminiApiKey: string;
  embedModel: string;
  embedDimensions: number;
  memoryDbPath: string;
  // Outputs
  runsDir: string;
  reportPath: string;
  // Omega agents' model
  omegaModel: string;
}

export function loadDotEnv(cwd = process.cwd()): void {
  const envPath = path.join(cwd, ".env");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return !/^(0|false|no|off)$/i.test(value.trim());
}

function stripTrailingSlashes(value: string): string {
  let out = value;
  while (out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out;
}

export function getConfig(cwd = process.cwd()): NightshiftConfig {
  loadDotEnv(cwd);
  const env = process.env;
  const targetDirRaw = env.TARGET_REPO_DIR || "../nightshift-target";
  const promptMode = (env.TIRION_PROMPT_MODE || "@path").trim().toLowerCase();
  return {
    rootDir: cwd,
    sonarHostUrl: stripTrailingSlashes(env.SONAR_HOST_URL || "https://sonarcloud.io"),
    sonarToken: env.SONAR_TOKEN || "",
    sonarProjectKey: env.SONAR_PROJECT_KEY || "nightshift-target",
    // SONAR_ORGANIZATION is the sonar-scanner name; SONAR_ORG kept for older .env files.
    sonarOrg: env.SONAR_ORGANIZATION || env.SONAR_ORG || "",
    sonarScannerBin: env.SONAR_SCANNER_BIN || "sonar-scanner",
    sonarScannerTimeoutSec: num(env.SONAR_SCANNER_TIMEOUT_SEC, 900),
    targetRepoUrl: env.TARGET_REPO_URL || "",
    targetRepoDir: path.resolve(cwd, targetDirRaw),
    targetBaseBranch: env.TARGET_BASE_BRANCH || "main",
    targetTestCmd: (env.TARGET_TEST_CMD || "").trim(),
    targetCoverageCmd: (env.TARGET_COVERAGE_CMD || "").trim(),
    maxIssuesPerNight: num(env.MAX_ISSUES_PER_NIGHT, 12),
    maxRetries: num(env.MAX_FIX_RETRIES ?? env.MAX_RETRIES, 2),
    tirionTimeoutSec: num(env.TIRION_TIMEOUT_SEC, 900),
    tirionBin: env.TIRION_BIN || "tirion",
    tirionPromptMode: promptMode === "inline" ? "inline" : "@path",
    gatePollTimeoutSec: num(env.GATE_POLL_TIMEOUT_SEC, 1200),
    gatePollIntervalSec: num(env.GATE_POLL_INTERVAL_SEC, 20),
    minRunHours: num(env.MIN_RUN_HOURS, 6),
    maxRunHours: num(env.MAX_RUN_HOURS, 8),
    watchPollSec: num(env.WATCH_POLL_SEC, 300),
    scoutSkipRisky: bool(env.SCOUT_SKIP_RISKY, true),
    scoutExtraSkipRules: (env.SCOUT_EXTRA_SKIP_RULES || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    uiPort: num(env.UI_PORT, 4310),
    discordWebhookUrl: env.DISCORD_WEBHOOK_URL || "",
    geminiApiKey: env.GEMINI_API_KEY || env.GOOGLE_API_KEY || "",
    embedModel: env.EMBED_MODEL || "gemini-embedding-001",
    embedDimensions: num(env.EMBED_DIMENSIONS, 1536),
    memoryDbPath: path.resolve(cwd, env.MEMORY_DB || ".memory/nightshift.db"),
    runsDir: path.resolve(cwd, "runs"),
    reportPath: path.resolve(cwd, "MORNING_REPORT.md"),
    omegaModel: env.OMEGA_MODEL || "echo",
  };
}

/**
 * Paths used for `--dry-run` (plan mode). Kept under `.work/dry-run/` so a plan
 * run can never be mistaken for, or pollute, the real unattended run in `runs/`.
 */
export function withDryRunPaths(config: NightshiftConfig): NightshiftConfig {
  const dir = path.join(config.rootDir, ".work", "dry-run");
  return {
    ...config,
    runsDir: path.join(dir, "runs"),
    memoryDbPath: path.join(dir, "memory.db"),
    reportPath: path.join(dir, "MORNING_REPORT.md"),
  };
}
