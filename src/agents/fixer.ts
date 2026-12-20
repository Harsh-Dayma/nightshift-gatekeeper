import type { NightshiftConfig } from "../config.js";
import type { NightshiftMemory } from "../memory/store.js";
import type { StateStore } from "../state/store.js";
import { branchExists, ensureBranch } from "../tools/git.js";
import { runTirion } from "../tools/tirion.js";
import type { IssueRecord } from "../types.js";

function sanitizeBranchName(issueKey: string, rule: string): string {
  const safeKey = issueKey.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
  const safeRule = rule.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
  return `nightshift/${safeKey}-${safeRule}`.slice(0, 64);
}

export interface FixerOutcome {
  ok: boolean;
  summary: string;
  shouldRetry: boolean;
}

export async function runFixer(
  rec: IssueRecord,
  config: NightshiftConfig,
  store: StateStore,
  memory: NightshiftMemory,
  options: { dryRun?: boolean } = {}
): Promise<FixerOutcome> {
  const { issue } = rec;
  const branch = rec.branch || sanitizeBranchName(issue.key, issue.rule);

  if (rec.step === "triaged" || rec.step === "fix_failed") {
    const alreadyExists = await branchExists(config.targetRepoDir, branch);
    await ensureBranch(config.targetRepoDir, branch);
    store.transition(issue.key, "fixer", "branch_created", {
      branch,
    });
    if (alreadyExists) {
      store.appendEvent("fixer", "branch.reused", {
        issueKey: issue.key,
        detail: { branch },
      });
    }
  } else {
    await ensureBranch(config.targetRepoDir, branch);
  }

  // Recall top-3 similar successful fixes from Omega vector+graph memory
  const similar = await memory.recallSimilarFixes(
    `${issue.rule} ${issue.file} ${issue.message}`,
    3
  );
  const hints = similar.map((h) => h.record.content.split("\n").slice(0, 3).join(" "));
  if (hints.length > 0) {
    store.updateStats({
      memoriesRecalled: store.state.stats.memoriesRecalled + hints.length,
    });
  }

  const promptParts = [
    `Fix SonarQube rule ${issue.rule} at ${issue.file}:${issue.line}.`,
    `Issue message: ${issue.message}`,
    `Requirements: make the minimal safe diff, preserve behavior, and run npm test.`,
  ];
  if (rec.lastError) {
    promptParts.push(`Previous attempt failed with: ${rec.lastError}`);
  }
  if (hints.length > 0) {
    promptParts.push(`Similar past fixes recalled from memory:\n- ${hints.join("\n- ")}`);
  }

  const prompt = promptParts.join("\n\n");

  if (options.dryRun) {
    store.transition(issue.key, "fixer", "fix_attempted", {
      branch,
      recalledHints: hints,
      tirionSessionId: rec.tirionSessionId || `dry-run-${issue.key}`,
    });
    return { ok: true, summary: "Dry-run fix simulated", shouldRetry: false };
  }

  const isResume = Boolean(rec.tirionSessionId);
  const res = await runTirion({
    prompt,
    cwd: config.targetRepoDir,
    timeoutSec: config.tirionTimeoutSec,
    resumeSessionId: rec.tirionSessionId,
  });

  store.updateStats({
    tirionRuns: store.state.stats.tirionRuns + 1,
    tirionResumedSessions: store.state.stats.tirionResumedSessions + (isResume ? 1 : 0),
    totalTokens: store.state.stats.totalTokens + (res.tokensUsed || 0),
  });

  if (res.outcome === "bad_command") {
    store.transition(issue.key, "fixer", "needs_human", {
      lastError: `Tirion command error (exit 2): ${res.rawStderr || res.finalText}`,
    });
    return { ok: false, summary: "Malformed Tirion command", shouldRetry: false };
  }

  if (res.outcome === "failed" || res.outcome === "interrupted") {
    const nextRetries = rec.retries + 1;
    const step = nextRetries > config.maxRetries ? "needs_human" : "fix_failed";
    store.transition(issue.key, "fixer", step, {
      retries: nextRetries,
      tirionSessionId: res.sessionId,
      lastError: res.rawStderr || res.finalText || `Tirion exited with code ${res.exitCode}`,
    });
    return {
      ok: false,
      summary: res.finalText || `Exit ${res.exitCode}`,
      shouldRetry: step === "fix_failed",
    };
  }

  store.transition(issue.key, "fixer", "fix_attempted", {
    branch,
    recalledHints: hints,
    tirionSessionId: res.sessionId,
    tokensUsed: (rec.tokensUsed || 0) + (res.tokensUsed || 0),
  });

  return {
    ok: true,
    summary: res.finalText.slice(0, 400) || "Fix applied by Tirion",
    shouldRetry: false,
  };
}
