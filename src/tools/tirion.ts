import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface TirionRunOptions {
  prompt: string;
  /** Prompt file path when promptMode is "@path" (keeps long prompts off argv). */
  promptFile?: string;
  promptMode?: "inline" | "@path";
  cwd: string;
  bin?: string;
  timeoutSec?: number;
  resumeSessionId?: string;
  accessMode?: string;
  logDir?: string;
  issueKey?: string;
}

export type TirionOutcome =
  | "completed"
  | "provider_drop"
  | "failed"
  | "session_missing"
  | "interrupted"
  | "bad_command"
  | "not_found";

export interface TirionResult {
  exitCode: number;
  outcome: TirionOutcome;
  finalText: string;
  sessionId?: string;
  tokensUsed?: number;
  /** How many times exit 75 forced a same-command retry. */
  providerDrops: number;
  rawStdout: string;
  rawStderr: string;
  logPath?: string;
}

interface AttemptResult {
  code: number;
  stdout: string;
  stderr: string;
  spawnError?: string;
}

export function classifyTirionExit(code: number): TirionOutcome {
  if (code === 0) return "completed";
  if (code === 75) return "provider_drop";
  if (code === 2) return "bad_command";
  if (code === 3) return "session_missing";
  if (code === 130 || code === 143 || code === 124) return "interrupted";
  return "failed";
}

function quoteForCmd(arg: string): string {
  if (arg === "") return '""';
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * On Windows, `.cmd`/`.bat` shims (npm global installs, fake test binaries) must
 * go through cmd.exe. Build one fixed command string and pass it to
 * `cmd.exe /d /s /c "<line>"` instead of spawn(shell: true), which avoids
 * Node's shell-args deprecation warning and keeps quoting explicit.
 */
export function windowsShellCommand(bin: string, args: string[]): { cmd: string; args: string[] } {
  const comspec = process.env.ComSpec || "cmd.exe";
  const line = [quoteForCmd(bin), ...args.map(quoteForCmd)].join(" ");
  return { cmd: comspec, args: ["/d", "/s", "/c", `"${line}"`] };
}

function buildArgs(opts: TirionRunOptions, resumeId?: string): string[] {
  const promptArg =
    opts.promptMode === "@path" && opts.promptFile ? `@${opts.promptFile}` : opts.prompt;
  const args = [
    "--prompt",
    promptArg,
    "--cd",
    opts.cwd,
    "--format",
    "result-json",
    "--timeout",
    String(Math.max(1, Math.round(opts.timeoutSec ?? 900))),
    "--prompt-permission-mode",
    "fail-on-ask",
  ];
  if (opts.accessMode) args.push("--access", opts.accessMode);
  if (resumeId) args.push("--resume", resumeId);
  return args;
}

function spawnTirionOnce(bin: string, args: string[], cwd: string, timeoutSec: number): Promise<AttemptResult> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const isWin = process.platform === "win32";
    // .cmd/.bat shims (npm global installs) need cmd.exe on Windows; real .exe files do not.
    const needsShell = isWin && !/\.(exe|com)$/i.test(bin);
    const cmdSpec = needsShell ? windowsShellCommand(bin, args) : { cmd: bin, args };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmdSpec.cmd, cmdSpec.args, {
        cwd,
        shell: false,
        windowsVerbatimArguments: needsShell,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ code: 1, stdout: "", stderr: String(err), spawnError: String(err) });
      return;
    }

    const done = (result: AttemptResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    // Hard stop if the CLI ignores --timeout.
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      done({
        code: 124,
        stdout,
        stderr: `${stderr}\n[nightshift] tirion killed after hard timeout`,
      });
    }, (Math.max(5, timeoutSec) + 30) * 1000);

    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      done({
        code: err.code === "ENOENT" ? 127 : 1,
        stdout,
        stderr: `${stderr}\n${String(err)}`.trim(),
        spawnError: err.code || "error",
      });
    });
    child.on("close", (code) => {
      done({ code: code ?? 1, stdout, stderr });
    });
  });
}

function parseResult(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    const lastLine = trimmed.split(/\r?\n/).filter(Boolean).pop() || "";
    try {
      return JSON.parse(lastLine) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
}

/**
 * Invoke Tirion in headless mode (`--format result-json --prompt-permission-mode fail-on-ask`).
 * Exit 75 (transient provider drop) retries the same command once; exit 3 drops the
 * stale session and restarts that issue fresh once.
 */
export async function runTirion(opts: TirionRunOptions): Promise<TirionResult> {
  const bin = opts.bin || "tirion";
  const timeoutSec = opts.timeoutSec ?? 900;
  let providerDrops = 0;
  let exitCodeOverride: number | undefined;

  let attempt = await spawnTirionOnce(bin, buildArgs(opts, opts.resumeSessionId), opts.cwd, timeoutSec);

  // Exit 75 = provider connection dropped; safe to retry the exact same command.
  if (attempt.code === 75) {
    providerDrops += 1;
    attempt = await spawnTirionOnce(bin, buildArgs(opts, opts.resumeSessionId), opts.cwd, timeoutSec);
  }
  // Exit 3 = session id missing; drop the session and retry fresh once.
  if (attempt.code === 3 && opts.resumeSessionId) {
    attempt = await spawnTirionOnce(bin, buildArgs(opts, undefined), opts.cwd, timeoutSec);
  }

  let outcome: TirionOutcome = classifyTirionExit(attempt.code);
  if (outcome === "failed" && attempt.spawnError === "ENOENT") {
    outcome = "not_found";
    exitCodeOverride = 127;
  }
  // If a same-command retry after a provider drop still fails with 75, surface it
  // as a provider drop (counts one attempt, retried by the Fixer on the next loop).
  if (providerDrops > 0 && attempt.code === 75) {
    outcome = "provider_drop";
  }

  const parsed = parseResult(attempt.stdout);
  const usage = (parsed?.usage as Record<string, unknown> | undefined) || undefined;
  const sessionUsage = (usage?.session as Record<string, unknown> | undefined) || undefined;
  const tokensUsed =
    typeof usage?.total_tokens === "number"
      ? usage.total_tokens
      : typeof usage?.input_tokens === "number" && typeof usage?.output_tokens === "number"
        ? usage.input_tokens + usage.output_tokens
        : typeof sessionUsage?.total_tokens === "number"
          ? sessionUsage.total_tokens
          : typeof sessionUsage?.input_tokens === "number" &&
              typeof sessionUsage?.output_tokens === "number"
            ? sessionUsage.input_tokens + sessionUsage.output_tokens
            : undefined;

  let logPath: string | undefined;
  if (opts.logDir) {
    try {
      fs.mkdirSync(opts.logDir, { recursive: true });
      const safeIssue = (opts.issueKey || "issue").replace(/[^a-zA-Z0-9._-]/g, "-");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      logPath = path.join(opts.logDir, `${safeIssue}-${stamp}.json`);
      fs.writeFileSync(
        logPath,
        JSON.stringify(
          {
            ts: new Date().toISOString(),
            issueKey: opts.issueKey,
            bin,
            cwd: opts.cwd,
            args: buildArgs(opts, opts.resumeSessionId).map((a, i, all) =>
              i === 1 && all[0] === "--prompt" && !String(a).startsWith("@") ? "(inline prompt)" : a
            ),
            exitCode: exitCodeOverride ?? attempt.code,
            outcome,
            providerDrops,
            parsed,
            stdout: attempt.stdout,
            stderr: attempt.stderr,
          },
          null,
          2
        ),
        "utf8"
      );
    } catch {
      // Evidence logging must never fail a fix attempt.
    }
  }

  return {
    exitCode: exitCodeOverride ?? attempt.code,
    outcome,
    finalText: typeof parsed?.final_text === "string" ? parsed.final_text : attempt.stdout.trim(),
    sessionId: typeof parsed?.session_id === "string" ? parsed.session_id : undefined,
    tokensUsed,
    providerDrops,
    rawStdout: attempt.stdout,
    rawStderr: attempt.stderr,
    logPath,
  };
}
