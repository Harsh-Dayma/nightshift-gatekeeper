import { spawn } from "node:child_process";

export interface TirionRunOptions {
  prompt: string;
  cwd: string;
  timeoutSec?: number;
  resumeSessionId?: string;
  accessMode?: string;
}

export interface TirionResult {
  exitCode: number;
  outcome: "completed" | "provider_drop" | "failed" | "session_missing" | "interrupted" | "bad_command";
  finalText: string;
  sessionId?: string;
  tokensUsed?: number;
  rawStdout: string;
  rawStderr: string;
}

function classifyExit(code: number): TirionResult["outcome"] {
  if (code === 0) return "completed";
  if (code === 75) return "provider_drop";
  if (code === 2) return "bad_command";
  if (code === 3) return "session_missing";
  if (code === 130 || code === 143) return "interrupted";
  return "failed";
}

function spawnTirionOnce(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("tirion", args, {
      cwd,
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => {
      resolve({ code: 1, stdout, stderr: `${stderr}\n${String(err)}`.trim() });
    });
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Invoke Tirion in headless mode (`--format result-json --prompt-permission-mode fail-on-ask`).
 * Automatically retries once on exit code 75 (transient provider connection drop).
 */
export async function runTirion(opts: TirionRunOptions): Promise<TirionResult> {
  const buildArgs = (resumeId?: string): string[] => {
    const args = [
      "--prompt",
      opts.prompt,
      "--cd",
      opts.cwd,
      "--format",
      "result-json",
      "--timeout",
      String(opts.timeoutSec ?? 900),
      "--prompt-permission-mode",
      "fail-on-ask",
    ];
    if (opts.accessMode) {
      args.push("--access", opts.accessMode);
    }
    if (resumeId) {
      args.push("--resume", resumeId);
    }
    return args;
  };

  let attempt = await spawnTirionOnce(buildArgs(opts.resumeSessionId), opts.cwd);

  // Exit 75 = provider connection dropped; safe to retry the same command
  if (attempt.code === 75) {
    attempt = await spawnTirionOnce(buildArgs(opts.resumeSessionId), opts.cwd);
  }

  // Exit 3 = session id missing; drop session and retry fresh once
  if (attempt.code === 3 && opts.resumeSessionId) {
    attempt = await spawnTirionOnce(buildArgs(undefined), opts.cwd);
  }

  let parsed: Record<string, unknown> | null = null;
  const trimmed = attempt.stdout.trim();
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      const lastLine = trimmed.split(/\r?\n/).pop() || "";
      try {
        parsed = JSON.parse(lastLine) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }
  }

  const usage = (parsed?.usage as Record<string, unknown> | undefined) || undefined;
  const tokensUsed =
    typeof usage?.total_tokens === "number"
      ? usage.total_tokens
      : typeof usage?.input_tokens === "number" && typeof usage?.output_tokens === "number"
        ? usage.input_tokens + usage.output_tokens
        : undefined;

  return {
    exitCode: attempt.code,
    outcome: classifyExit(attempt.code),
    finalText: typeof parsed?.final_text === "string" ? parsed.final_text : trimmed,
    sessionId: typeof parsed?.session_id === "string" ? parsed.session_id : undefined,
    tokensUsed,
    rawStdout: attempt.stdout,
    rawStderr: attempt.stderr,
  };
}
