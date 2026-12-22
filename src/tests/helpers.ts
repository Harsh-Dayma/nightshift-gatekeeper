import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getConfig, type NightshiftConfig } from "../config.js";

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

const SAFE_GIT_CANDIDATES =
  process.platform === "win32"
    ? [
        "C:\\Program Files\\Git\\cmd\\git.exe",
        "C:\\Program Files\\Git\\bin\\git.exe",
        "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
      ]
    : ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"];

function resolveSafeGit(): string {
  for (const candidate of SAFE_GIT_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "git";
}

const SAFE_GIT_BIN = resolveSafeGit();

export function gitSync(cwd: string, args: string[]): string {
  return execFileSync(SAFE_GIT_BIN, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function initGitRepo(dir: string, branch = "main"): void {
  gitSync(dir, ["init", "-b", branch]);
  gitSync(dir, ["config", "user.email", "nightshift-test@example.com"]);
  gitSync(dir, ["config", "user.name", "Nightshift Test"]);
  gitSync(dir, ["config", "commit.gpgsign", "false"]);
  gitSync(dir, ["config", "core.autocrlf", "false"]);
}

export function commitAllSync(dir: string, message: string): void {
  gitSync(dir, ["add", "-A"]);
  gitSync(dir, ["commit", "-m", message]);
}

/** Minimal git repo with a fast `npm test` that always passes. */
export function makePassingTarget(files?: Record<string, string>): string {
  const initialFiles = files ?? { "src/a.ts": "export const a = 1;\n" };
  const dir = makeTempDir("ng-target-");
  writeFiles(dir, {
    "package.json": JSON.stringify({
      name: "ng-test-target",
      private: true,
      scripts: { test: 'node -e "process.exit(0)"' },
    }),
    ...initialFiles,
  });
  initGitRepo(dir);
  commitAllSync(dir, "chore: initial");
  return dir;
}

/** Config pointing every path at temp locations and disabling network/LLM usage. */
export function makeTestConfig(
  root: string,
  targetRepoDir: string,
  overrides: Partial<NightshiftConfig> = {}
): NightshiftConfig {
  return {
    ...getConfig(root),
    geminiApiKey: "",
    sonarToken: "",
    targetRepoDir,
    targetBaseBranch: "main",
    runsDir: path.join(root, "runs"),
    memoryDbPath: path.join(root, "memory.db"),
    reportPath: path.join(root, "MORNING_REPORT.md"),
    gatePollTimeoutSec: 2,
    gatePollIntervalSec: 0.1,
    ...overrides,
  };
}

export const FAKE_TIRION_SOURCE = `import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const getArg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const promptArg = getArg("--prompt") ?? "";
const cwd = getArg("--cd") ?? process.cwd();
const resume = getArg("--resume");
const prompt = promptArg.startsWith("@")
  ? fs.readFileSync(promptArg.slice(1), "utf8")
  : promptArg;

let call = 0;
const counterPath = process.env.FAKE_TIRION_COUNTER;
if (counterPath) {
  if (fs.existsSync(counterPath)) call = Number(fs.readFileSync(counterPath, "utf8")) || 0;
  call += 1;
  fs.writeFileSync(counterPath, String(call));
}
const logPath = process.env.FAKE_TIRION_LOG;
if (logPath) {
  fs.appendFileSync(
    logPath,
    JSON.stringify({
      call,
      args,
      resume: resume ?? null,
      promptFile: promptArg.startsWith("@") ? promptArg.slice(1) : null,
      promptHead: prompt.split("\\n")[0],
    }) + "\\n"
  );
}
if (process.env.FAKE_TIRION_ALWAYS_FAIL === "1") {
  process.stderr.write("fake tirion: simulated failure\\n");
  process.stdout.write(
    JSON.stringify({
      session_id: resume || "fake-fail-sess-" + call,
      final_text: "Could not fix this issue.",
      usage: { total_tokens: 11 },
    }) + "\\n"
  );
  process.exit(1);
}
if (process.env.FAKE_TIRION_DROP_FIRST === "1" && call === 1) {
  process.stderr.write("fake tirion: provider connection dropped\\n");
  process.exit(75);
}
const m = /Fix SonarQube rule (\\S+) at ([^\\s:]+):(\\d+)/.exec(prompt);
if (!m) {
  process.stderr.write("fake tirion: no issue found in prompt\\n");
  process.exit(1);
}
const [, rule, file, lineStr] = m;
const filePath = path.join(cwd, file);
const before = fs.readFileSync(filePath, "utf8");
let text = before;
if (rule === "typescript:S1440") {
  text = text.replace(/ == /, " === ").replace(/ != /, " !== ");
} else if (rule === "typescript:S7781") {
  text = text.replace(/\\.replace\\(\\/ \\/g, "-"\\)/, '.replaceAll(" ", "-")');
} else if (rule === "typescript:S3504") {
  text = text.replace(/\\bvar\\s+/, "let ");
} else if (rule === "javascript:S2228") {
  text = text.split(/\\r?\\n/).filter((l) => !l.includes("console.log")).join("\\n");
} else {
  process.stderr.write("fake tirion: unsupported rule " + rule + "\\n");
  process.exit(1);
}
fs.writeFileSync(filePath, text);
process.stdout.write(
  JSON.stringify({
    session_id: resume || "fake-sess-" + call,
    final_text: "Applied " + rule + " fix at " + file + ":" + lineStr + " (changed=" + (text !== before) + ")",
    usage: { total_tokens: 42 },
  }) + "\\n"
);
`;

/** Writes the fake Tirion CLI + a platform wrapper and returns the binary path. */
export function writeFakeTirion(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "fake-tirion.mjs");
  fs.writeFileSync(script, FAKE_TIRION_SOURCE, "utf8");
  if (process.platform === "win32") {
    const wrapper = path.join(dir, "fake-tirion.cmd");
    fs.writeFileSync(wrapper, `@echo off\r\nnode "${script}" %*\r\n`, "utf8");
    return wrapper;
  }
  const wrapper = path.join(dir, "fake-tirion");
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec node "${script}" "$@"\n`, "utf8");
  fs.chmodSync(wrapper, 0o700);
  return wrapper;
}
