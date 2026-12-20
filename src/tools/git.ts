import { execFile } from "node:child_process";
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

async function runCmd(
  cmd: string,
  args: string[],
  cwd: string,
  opts: { timeoutMs?: number } = {}
): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      shell: process.platform === "win32",
      maxBuffer: 10 * 1024 * 1024,
      timeout: opts.timeoutMs ?? 300_000,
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
 * Force the sandbox back to a clean base branch (used at the start of a fresh run
 * and after an issue is abandoned, so a later branch never inherits leftovers).
 */
export async function resetToBase(cwd: string, baseBranch = "main"): Promise<ExecResult> {
  const co = await runCmd("git", ["checkout", "-f", baseBranch], cwd);
  if (!co.ok) return co;
  const clean = await runCmd("git", ["clean", "-fd"], cwd);
  if (!clean.ok) {
    // Clean is best-effort; a clean failure is reported via stderr.
    return clean;
  }
  return co;
}

export async function hasWorkingTreeChanges(cwd: string): Promise<boolean> {
  const res = await runCmd("git", ["status", "--porcelain"], cwd);
  return res.ok && res.stdout.length > 0;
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

export async function runTargetTests(cwd: string): Promise<ExecResult> {
  return runCmd("npm", ["test"], cwd, { timeoutMs: 600_000 });
}

/** Best-effort coverage run so SonarQube has an LCOV report for the branch scan. */
export async function runTargetCoverage(cwd: string): Promise<ExecResult> {
  return runCmd("npm", ["run", "test:coverage"], cwd, { timeoutMs: 600_000 });
}

export async function findOpenPrForBranch(
  cwd: string,
  branch: string
): Promise<{ number: number; url: string } | null> {
  const res = await runCmd(
    "gh",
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
  const res = await runCmd(
    "gh",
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
