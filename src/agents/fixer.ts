import fs from "node:fs";
import path from "node:path";
import type { NightshiftConfig } from "../config.js";
import type { NightshiftMemory } from "../memory/store.js";
import type { StateStore } from "../state/store.js";
import { branchExists, ensureBranch, workingTreeSnapshot } from "../tools/git.js";
import { runTirion } from "../tools/tirion.js";
import type { IssueRecord } from "../types.js";

export function sanitizeBranchName(issueKey: string, rule: string): string {
  const safeKey = issueKey.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
  const safeRule = rule.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
  return `nightshift/${safeKey}-${safeRule}`.slice(0, 60);
}

export interface FixerOutcome {
  ok: boolean;
  summary: string;
  shouldRetry: boolean;
}

export interface FixerRunOptions {
  /** Lets an intentional SIGINT/SIGTERM leave the issue resumable without burning a retry. */
  isStopping?: () => boolean;
}

/**
 * Fixer: one issue per branch, every code change made by headless Tirion.
 * - idempotent branch creation (never creates the same branch twice)
 * - recalls similar successful fixes from Omega memory and puts them in the prompt
 * - maps Tirion exit codes to the state machine (75 retried inside runTirion,
 *   3 restarts fresh, 2 / missing binary → needs_human, interrupted → resumable,
 *   others count as a retry)
 */
export async function runFixer(
  rec: IssueRecord,
  config: NightshiftConfig,
  store: StateStore,
  memory: NightshiftMemory,
  options: FixerRunOptions = {}
): Promise<FixerOutcome> {
  const { issue } = rec;
  const branch = rec.branch || sanitizeBranchName(issue.key, issue.rule);

  if (rec.step === "triaged" || rec.step === "fix_failed") {
    const existed = await branchExists(config.targetRepoDir, branch);
    await ensureBranch(config.targetRepoDir, branch, config.targetBaseBranch);
    store.transition(issue.key, "fixer", "branch_created", { branch });
    store.appendEvent("fixer", existed ? "branch.reused" : "branch.created", {
      issueKey: issue.key,
      detail: { branch },
    });
  } else {
    // Resumed at branch_created: make sure the branch is still checked out.
    await ensureBranch(config.targetRepoDir, branch, config.targetBaseBranch);
  }

  // Recall top-3 similar successful fixes from Omega vector+graph memory
  // (no embedding request is made until at least one fix has been recorded).
  const similar = await memory.recallSimilarFixes(
    `${issue.rule} ${issue.file} ${issue.message}`,
    3
  );
  const hints = similar.map((h) => h.record.content.split("\n").slice(0, 5).join(" "));
  if (hints.length > 0) {
    store.updateStats({
      memoriesRecalled: store.state.stats.memoriesRecalled + hints.length,
    });
  }

  const promptParts = [
    `Fix SonarQube rule ${issue.rule} at ${issue.file}:${issue.line}.`,
    `Issue message: ${issue.message}`,
    `Requirements: make the smallest safe diff that resolves exactly this issue and preserve existing behaviour. ` +
      `Edit the files directly in the working tree; do not commit, push, or switch branches — the Verifier commits ` +
      `and the Chronicler opens the PR. Do not edit or weaken tests to make them pass, and run ${config.targetTestCmd || "npm test"} before finishing.`,
  ];
  if (rec.lastError) {
    promptParts.push(`Previous attempt failed with: ${rec.lastError}`);
  }
  if (hints.length > 0) {
    promptParts.push(`Similar past fixes recalled from Omega memory:\n- ${hints.join("\n- ")}`);
  }
  const prompt = promptParts.join("\n\n");

  const promptDir = path.join(config.runsDir, "prompts");
  fs.mkdirSync(promptDir, { recursive: true });
  const safeKey = issue.key.replace(/[^a-zA-Z0-9._-]/g, "-");
  const attempt = rec.retries + 1;
  const promptFile = path.join(promptDir, `${safeKey}-attempt${attempt}.md`);
  fs.writeFileSync(promptFile, prompt, "utf8");

  if (config.tirionPromptMode === "inline") {
    fs.rmSync(promptFile, { force: true });
  }

  const before = await workingTreeSnapshot(config.targetRepoDir);
  const isResume = Boolean(rec.tirionSessionId);
  const res = await runTirion({
    prompt,
    promptFile: config.tirionPromptMode === "@path" ? path.resolve(promptFile) : undefined,
    promptMode: config.tirionPromptMode,
    cwd: config.targetRepoDir,
    bin: config.tirionBin,
    timeoutSec: config.tirionTimeoutSec,
    resumeSessionId: rec.tirionSessionId,
    logDir: path.join(config.runsDir, "tirion"),
    issueKey: issue.key,
  });

  store.updateStats({
    tirionRuns: store.state.stats.tirionRuns + 1,
    tirionResumedSessions: store.state.stats.tirionResumedSessions + (isResume ? 1 : 0),
    providerDrops: store.state.stats.providerDrops + res.providerDrops,
    totalTokens: store.state.stats.totalTokens + (res.tokensUsed || 0),
  });
  store.appendEvent("fixer", "tirion.finished", {
    issueKey: issue.key,
    detail: {
      outcome: res.outcome,
      exitCode: res.exitCode,
      sessionId: res.sessionId,
      providerDrops: res.providerDrops,
      tokensUsed: res.tokensUsed,
      logPath: res.logPath,
    },
  });

  // Our bug or a missing binary: retrying blindly will not help.
  if (res.outcome === "bad_command" || res.outcome === "not_found") {
    const detail = (res.rawStderr || res.finalText || `Tirion exit ${res.exitCode}`).slice(0, 800);
    const err =
      res.outcome === "not_found"
        ? `Tirion binary not found (${config.tirionBin}). ${detail}`
        : `Tirion command error (exit 2): ${detail}`;
    store.transition(issue.key, "fixer", "needs_human", { branch, lastError: err });
    await memory.recordFixCard({
      issueKey: issue.key,
      rule: issue.rule,
      file: issue.file,
      line: issue.line,
      message: issue.message,
      outcome: "failed",
      runId: store.state.runId,
      summary: "Tirion could not be invoked",
      error: err,
    });
    return { ok: false, summary: "Tirion could not be invoked", shouldRetry: false };
  }

  // An intentional stop (SIGINT/SIGTERM) leaves the issue resumable at
  // fix_failed without consuming one of its retries.
  if (res.outcome === "interrupted" && options.isStopping?.()) {
    store.transition(issue.key, "fixer", "fix_failed", {
      branch,
      tirionSessionId: res.sessionId ?? rec.tirionSessionId,
      lastError: `Interrupted (exit ${res.exitCode}); resumable with the same session.`,
    });
    return { ok: false, summary: "Interrupted — resumable", shouldRetry: true };
  }

  if (res.outcome !== "completed") {
    const nextRetries = rec.retries + 1;
    const step = nextRetries > config.maxRetries ? "needs_human" : "fix_failed";
    const err = (
      res.rawStderr ||
      res.finalText ||
      `Tirion exited with code ${res.exitCode} (${res.outcome})`
    ).slice(0, 800);
    const lastError = `Tirion ${res.outcome} (exit ${res.exitCode}): ${err}`;
    store.transition(issue.key, "fixer", step, {
      branch,
      retries: nextRetries,
      tirionSessionId: res.sessionId ?? rec.tirionSessionId,
      lastError,
    });
    if (step === "needs_human") {
      await memory.recordFixCard({
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        line: issue.line,
        message: issue.message,
        outcome: "failed",
        runId: store.state.runId,
        summary: "Tirion failed repeatedly",
        error: lastError,
      });
    }
    return {
      ok: false,
      summary: res.finalText || `Exit ${res.exitCode}`,
      shouldRetry: step === "fix_failed",
    };
  }

  // Tirion reported success but changed nothing in a clean tree. Do not spend a
  // SonarQube scan on an empty diff — count it as a failed attempt instead.
  const after = await workingTreeSnapshot(config.targetRepoDir);
  if (before === "" && after === "") {
    const nextRetries = rec.retries + 1;
    const step = nextRetries > config.maxRetries ? "needs_human" : "fix_failed";
    const lastError = "Tirion exited 0 but left the working tree unchanged — nothing to verify.";
    store.transition(issue.key, "fixer", step, {
      branch,
      retries: nextRetries,
      tirionSessionId: res.sessionId ?? rec.tirionSessionId,
      lastError,
    });
    if (step === "needs_human") {
      await memory.recordFixCard({
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        line: issue.line,
        message: issue.message,
        outcome: "failed",
        runId: store.state.runId,
        summary: "Tirion made no changes",
        error: lastError,
      });
    }
    return { ok: false, summary: lastError, shouldRetry: step === "fix_failed" };
  }

  store.transition(issue.key, "fixer", "fix_attempted", {
    branch,
    recalledHints: hints,
    tirionSessionId: res.sessionId,
    tokensUsed: (rec.tokensUsed || 0) + (res.tokensUsed || 0),
    lastError: undefined,
  });

  return {
    ok: true,
    summary: res.finalText.slice(0, 400) || "Fix applied by Tirion",
    shouldRetry: false,
  };
}
