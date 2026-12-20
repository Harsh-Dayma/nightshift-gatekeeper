import fs from "node:fs";
import path from "node:path";

export interface NightshiftConfig {
  sonarHostUrl: string;
  sonarToken: string;
  sonarProjectKey: string;
  sonarOrg: string;
  targetRepoUrl: string;
  targetRepoDir: string;
  maxIssuesPerNight: number;
  maxRetries: number;
  tirionTimeoutSec: number;
  uiPort: number;
  discordWebhookUrl: string;
  geminiApiKey: string;
  embedModel: string;
  embedDimensions: number;
  memoryDbPath: string;
  runsDir: string;
  reportPath: string;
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

export function getConfig(cwd = process.cwd()): NightshiftConfig {
  loadDotEnv(cwd);
  const env = process.env;
  const targetDirRaw = env.TARGET_REPO_DIR || "../nightshift-target";
  return {
    sonarHostUrl: (env.SONAR_HOST_URL || "https://sonarcloud.io").replace(/\/+$/, ""),
    sonarToken: env.SONAR_TOKEN || "",
    sonarProjectKey: env.SONAR_PROJECT_KEY || "nightshift-target",
    sonarOrg: env.SONAR_ORG || "",
    targetRepoUrl: env.TARGET_REPO_URL || "",
    targetRepoDir: path.resolve(cwd, targetDirRaw),
    maxIssuesPerNight: Number(env.MAX_ISSUES_PER_NIGHT || 12),
    maxRetries: Number(env.MAX_RETRIES || 2),
    tirionTimeoutSec: Number(env.TIRION_TIMEOUT_SEC || 900),
    uiPort: Number(env.UI_PORT || 4310),
    discordWebhookUrl: env.DISCORD_WEBHOOK_URL || "",
    geminiApiKey: env.GEMINI_API_KEY || env.GOOGLE_API_KEY || "",
    embedModel: env.EMBED_MODEL || "gemini-embedding-001",
    embedDimensions: Number(env.EMBED_DIMENSIONS || 1536),
    memoryDbPath: path.resolve(cwd, env.MEMORY_DB || ".memory/nightshift.db"),
    runsDir: path.resolve(cwd, "runs"),
    reportPath: path.resolve(cwd, "MORNING_REPORT.md"),
  };
}
