import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

export interface CommitResult {
  ok: boolean;
  committed: boolean;
  error?: string;
}

interface CmdOptions {
  timeoutMs?: number;
}

async function runCmd(
  cmd: string,
  args: string[],
  cwd: string,
  opts: CmdOptions = {}
): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      timeout: opts.timeoutMs ?? 300_000,
      windowsHide: true,
    });
    return { ok: true, code: 0, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err: unknown) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      message?: string;
      code?: number | string;
      killed?: boolean;
    };
    const code = typeof e.code === "number" ? e.code : e.killed ? 124 : 1;
    return {
      ok: false,
      code,
      stdout: (e.stdout || "").trim(),
      stderr: (e.stderr || e.message || "").trim(),
    };
  }
}

const WINDOWS_GH_FALLBACK = "C:\\Program Files\\GitHub CLI\\gh.exe";

/** Run `gh`, falling back to its default Windows install path if PATH is stale. */
async function runGh(args: string[], cwd: string, opts: CmdOptions = {}): Promise<ExecResult> {
  const res = await runCmd("gh", args, cwd, opts);
  if (
    !res.ok &&
    process.platform === "win32" &&
    /ENOENT/.test(res.stderr) &&
    fs.existsSync(WINDOWS_GH_FALLBACK)
  ) {
    return runCmd(WINDOWS_GH_FALLBACK, args, cwd, opts);
  }
  return res;
}

/**
 * Run an npm script without the shell-args deprecation warning: on Windows npm
 * is a `.cmd` shim, so hand one fixed command string to cmd.exe explicitly.
 */
async function runNpmScript(cwd: string, scriptArgs: string[], timeoutMs: number): Promise<ExecResult> {
  if (process.platform === "win32") {
    const comspec = process.env.ComSpec || "cmd.exe";
    return runCmd(comspec, ["/d", "/s", "/c", `npm ${scriptArgs.join(" ")}`], cwd, { timeoutMs });
  }
  return runCmd("npm", scriptArgs, cwd, { timeoutMs });
}

export async function branchExists(cwd: string, branch: string): Promise<boolean> {
  const res = await runCmd("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], cwd);
  return res.ok;
}

export async function currentBranch(cwd: string): Promise<string> {
  const res = await runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  return res.ok ? res.stdout : "";
}

/**
 * Make sure `branch` is checked out. If it does not exist it is created from
 * `baseBranch` (never from whatever half-finished branch happens to be checked out).
 */
export async function ensureBranch(cwd: string, branch: string, baseBranch = "main"): Promise<void> {
  if (await branchExists(cwd, branch)) {
    const co = await runCmd("git", ["checkout", branch], cwd);
    if (!co.ok) throw new Error(`git checkout ${branch} failed: ${co.stderr}`);
    return;
  }
  const coBase = await runCmd("git", ["checkout", baseBranch], cwd);
  if (!coBase.ok) {
    throw new Error(
      `Cannot create ${branch}: git checkout ${baseBranch} failed (${coBase.stderr || "base branch missing"})`
    );
  }
  const create = await runCmd("git", ["checkout", "-b", branch], cwd);
  if (!create.ok) throw new Error(`git checkout -b ${branch} failed: ${create.stderr}`);
}

/**
 * Force the sandbox back to a clean base branch (used at the start of a fresh run,
 * after an issue is abandoned, and before measuring the base gate at shift end).
 */
export async function resetToBase(cwd: string, baseBranch = "main"): Promise<ExecResult> {
  const co = await runCmd("git", ["checkout", "-f", baseBranch], cwd);
  if (!co.ok) return co;
  return runCmd("git", ["clean", "-fd"], cwd);
}

export async function hasWorkingTreeChanges(cwd: string): Promise<boolean> {
  const res = await runCmd("git", ["status", "--porcelain"], cwd);
  return res.ok && res.stdout.length > 0;
}

/** Snapshot of the working tree (tracked + untracked); equal snapshots mean no edits. */
export async function workingTreeSnapshot(cwd: string): Promise<string | null> {
  const res = await runCmd("git", ["status", "--porcelain"], cwd);
  return res.ok ? res.stdout : null;
}

/** Stage and commit everything. Returns committed=false when there was nothing to commit. */
export async function commitAll(cwd: string, message: string): Promise<CommitResult> {
  const add = await runCmd("git", ["add", "-A"], cwd);
  if (!add.ok) return { ok: false, committed: false, error: `git add failed: ${add.stderr}` };
  const staged = await runCmd("git", ["diff", "--cached", "--quiet"], cwd);
  // `git diff --cached --quiet` exits 1 when there are staged changes to commit.
  if (staged.ok) return { ok: true, committed: false };
  const commit = await runCmd("git", ["commit", "-m", message], cwd);
  if (!commit.ok) {
    return { ok: false, committed: false, error: `git commit failed: ${commit.stderr || commit.stdout}` };
  }
  return { ok: true, committed: true };
}

async function runShellCommand(cwd: string, command: string, timeoutMs: number): Promise<ExecResult> {
  if (process.platform === "win32") {
    const comspec = process.env.ComSpec || "cmd.exe";
    return runCmd(comspec, ["/d", "/s", "/c", command], cwd, { timeoutMs });
  }
  return runCmd("sh", ["-c", command], cwd, { timeoutMs });
}

export function normalizeGitUrl(url: string): string {
  let out = url.trim().replace(/\\/g, "/");
  while (out.endsWith("/")) out = out.slice(0, -1);
  if (out.toLowerCase().endsWith(".git")) out = out.slice(0, -4);
  const sshMatch = /^git@([^:]+):(.+)$/i.exec(out);
  if (sshMatch) {
    return `${sshMatch[1].toLowerCase()}/${sshMatch[2].toLowerCase()}`;
  }
  const httpMatch = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/i.exec(out);
  if (httpMatch) {
    return `${httpMatch[1].toLowerCase()}/${httpMatch[2].toLowerCase()}`;
  }
  return out.toLowerCase();
}

export async function getGitOriginUrl(repoDir: string): Promise<string> {
  if (!fs.existsSync(path.join(repoDir, ".git"))) return "";
  const res = await runCmd("git", ["remote", "get-url", "origin"], repoDir, { timeoutMs: 5000 });
  return res.ok ? res.stdout.trim() : "";
}

async function ensureNodeDependencies(repoDir: string): Promise<ExecResult | null> {
  if (!fs.existsSync(path.join(repoDir, "package.json"))) return null;
  if (fs.existsSync(path.join(repoDir, "node_modules"))) return null;
  const hasLock = fs.existsSync(path.join(repoDir, "package-lock.json"));
  const args = hasLock ? ["ci", "--no-audit", "--no-fund"] : ["install", "--no-audit", "--no-fund"];
  return runNpmScript(repoDir, args, 300_000);
}

export async function ensureTargetRepoCloned(
  repoDir: string,
  repoUrl: string
): Promise<ExecResult> {
  const cleanUrl = repoUrl.trim();
  if (fs.existsSync(path.join(repoDir, ".git"))) {
    if (cleanUrl) {
      const origin = await getGitOriginUrl(repoDir);
      if (origin && normalizeGitUrl(origin) !== normalizeGitUrl(cleanUrl)) {
        const lastPart = cleanUrl.split("/").pop() || "";
        const folderHint =
          (lastPart.toLowerCase().endsWith(".git") ? lastPart.slice(0, -4) : lastPart) ||
          "my-project";
        return {
          ok: false,
          code: 1,
          stdout: "",
          stderr: `Target directory "${repoDir}" is already cloned from "${origin}", which does not match TARGET_REPO_URL "${cleanUrl}". Set TARGET_REPO_DIR to a fresh folder (e.g. ../${folderHint}).`,
        };
      }
    }
    const deps = await ensureNodeDependencies(repoDir);
    if (deps && !deps.ok) return deps;
    return { ok: true, code: 0, stdout: "already cloned", stderr: "" };
  }
  if (!cleanUrl) {
    if (fs.existsSync(repoDir)) {
      const deps = await ensureNodeDependencies(repoDir);
      if (deps && !deps.ok) return deps;
      return { ok: true, code: 0, stdout: "local directory present", stderr: "" };
    }
    return {
      ok: false,
      code: 1,
      stdout: "",
      stderr: `Target repo directory "${repoDir}" does not exist and TARGET_REPO_URL is not set.`,
    };
  }
  fs.mkdirSync(path.dirname(repoDir), { recursive: true });
  const cloneRes = await runCmd("git", ["clone", cleanUrl, repoDir], path.dirname(repoDir), {
    timeoutMs: 300_000,
  });
  if (!cloneRes.ok) return cloneRes;
  const deps = await ensureNodeDependencies(repoDir);
  if (deps && !deps.ok) return deps;
  return cloneRes;
}

export async function runTargetTests(cwd: string, customCmd?: string): Promise<ExecResult> {
  if (customCmd && customCmd.trim()) {
    return runShellCommand(cwd, customCmd.trim(), 600_000);
  }
  return runNpmScript(cwd, ["test"], 600_000);
}

/** Best-effort coverage run so SonarQube has an LCOV report for the branch scan. */
export async function runTargetCoverage(cwd: string, customCmd?: string): Promise<ExecResult> {
  if (customCmd && customCmd.trim()) {
    return runShellCommand(cwd, customCmd.trim(), 600_000);
  }
  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      if (!pkg.scripts?.["test:coverage"]) {
        return { ok: true, code: 0, stdout: "no test:coverage script", stderr: "" };
      }
    } catch {
      // fall through to npm run test:coverage
    }
  } else {
    return { ok: true, code: 0, stdout: "no package.json", stderr: "" };
  }
  return runNpmScript(cwd, ["run", "test:coverage"], 600_000);
}

export async function findOpenPrForBranch(
  cwd: string,
  branch: string
): Promise<{ number: number; url: string } | null> {
  const res = await runGh(
    ["pr", "list", "--head", branch, "--state", "open", "--json", "number,url"],
    cwd,
    { timeoutMs: 60_000 }
  );
  if (!res.ok || !res.stdout) return null;
  try {
    const list = JSON.parse(res.stdout) as Array<{ number: number; url: string }>;
    return list[0] || null;
  } catch {
    return null;
  }
}

export async function createPrForBranch(
  cwd: string,
  branch: string,
  base: string,
  title: string,
  body: string
): Promise<{ number: number; url: string; created: boolean }> {
  const existing = await findOpenPrForBranch(cwd, branch);
  if (existing) return { ...existing, created: false };

  const push = await runCmd("git", ["push", "-u", "origin", branch], cwd, { timeoutMs: 180_000 });
  if (!push.ok) {
    throw new Error(`git push origin ${branch} failed: ${push.stderr || push.stdout}`);
  }
  const res = await runGh(
    ["pr", "create", "--base", base, "--head", branch, "--title", title, "--body", body],
    cwd,
    { timeoutMs: 120_000 }
  );
  if (!res.ok) {
    throw new Error(`gh pr create failed: ${res.stderr || res.stdout}`);
  }
  const url = res.stdout.split(/\r?\n/).filter(Boolean).pop() || "";
  const match = url.match(/\/pull\/(\d+)/);
  return {
    number: match ? Number(match[1]) : 0,
    url,
    created: true,
  };
}
