import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function runCmd(cmd: string, args: string[], cwd: string): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      shell: process.platform === "win32",
      maxBuffer: 10 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: (e.stdout || "").trim(),
      stderr: (e.stderr || e.message || "").trim(),
    };
  }
}

export async function branchExists(cwd: string, branch: string): Promise<boolean> {
  const res = await runCmd("git", ["rev-parse", "--verify", branch], cwd);
  return res.ok;
}

export async function ensureBranch(cwd: string, branch: string, baseBranch = "main"): Promise<void> {
  const exists = await branchExists(cwd, branch);
  if (exists) {
    const co = await runCmd("git", ["checkout", branch], cwd);
    if (!co.ok) throw new Error(`git checkout ${branch} failed: ${co.stderr}`);
    return;
  }
  const coBase = await runCmd("git", ["checkout", baseBranch], cwd);
  if (!coBase.ok) {
    // Fallback if repo uses master or current HEAD
    await runCmd("git", ["checkout", "-b", branch], cwd);
    return;
  }
  const create = await runCmd("git", ["checkout", "-b", branch], cwd);
  if (!create.ok) throw new Error(`git checkout -b ${branch} failed: ${create.stderr}`);
}

export async function hasWorkingTreeChanges(cwd: string): Promise<boolean> {
  const res = await runCmd("git", ["status", "--porcelain"], cwd);
  return res.ok && res.stdout.length > 0;
}

export async function commitAll(cwd: string, message: string): Promise<boolean> {
  const changed = await hasWorkingTreeChanges(cwd);
  if (!changed) return false;
  await runCmd("git", ["add", "-A"], cwd);
  const commit = await runCmd("git", ["commit", "-m", message], cwd);
  return commit.ok;
}

export async function runTargetTests(cwd: string): Promise<ExecResult> {
  return runCmd("npm", ["test"], cwd);
}

export async function findOpenPrForBranch(
  cwd: string,
  branch: string
): Promise<{ number: number; url: string } | null> {
  const res = await runCmd(
    "gh",
    ["pr", "list", "--head", branch, "--state", "open", "--json", "number,url"],
    cwd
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
  title: string,
  body: string
): Promise<{ number: number; url: string }> {
  const existing = await findOpenPrForBranch(cwd, branch);
  if (existing) return existing;

  await runCmd("git", ["push", "-u", "origin", branch], cwd);
  const res = await runCmd(
    "gh",
    ["pr", "create", "--head", branch, "--title", title, "--body", body],
    cwd
  );
  if (!res.ok) {
    throw new Error(`gh pr create failed: ${res.stderr}`);
  }
  const url = res.stdout.split(/\r?\n/).pop() || "";
  const match = url.match(/\/pull\/(\d+)/);
  return {
    number: match ? Number(match[1]) : 0,
    url,
  };
}
