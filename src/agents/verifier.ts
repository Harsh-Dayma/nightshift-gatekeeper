import type { NightshiftConfig } from "../config.js";
import type { NightshiftMemory } from "../memory/store.js";
import type { QualityGateStatus, SonarClient } from "../sources/sonarqube.js";
import type { StateStore } from "../state/store.js";
import { commitAll, runTargetCoverage, runTargetTests } from "../tools/git.js";
import type { IssueRecord, IssueStep } from "../types.js";

export interface VerifierOutcome {
  passed: boolean;
  testsSummary: string;
  gateStatus: string;
  error?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll the branch quality gate until it is decided (OK / ERROR). "NONE" or
 * "UNKNOWN" means SonarQube has not finished processing the scan yet.
 */
async function waitForGate(
  sonar: SonarClient,
  branch: string,
  config: NightshiftConfig
): Promise<QualityGateStatus> {
  const timeoutMs = Math.max(0, config.gatePollTimeoutSec) * 1000;
  const intervalMs = Math.max(100, config.gatePollIntervalSec * 1000);
  const deadline = Date.now() + timeoutMs;
  let last: QualityGateStatus = "UNKNOWN";
  for (;;) {
    try {
      last = await sonar.getQualityGateStatus({ branch });
    } catch {
      last = "UNKNOWN";
    }
    if (last === "OK" || last === "ERROR") return last;
    const now = Date.now();
    if (now >= deadline) return last;
    await sleep(Math.min(intervalMs, Math.max(0, deadline - now)));
  }
}

/**
 * Verifier: ALL FOUR gates must pass before Chronicler may open a PR.
 *   1. `npm test` is green in the target repo
 *   2. a SonarQube analysis for the branch was triggered and succeeded
 *   3. the branch's quality gate is OK (never weakened, never skipped)
 *   4. the issue is gone on that branch (re-queried by key and by rule+file)
 * Any failure records evidence and sends the issue back for a retry (≤ maxRetries)
 * or to needs_human.
 */
export async function runVerifier(
  rec: IssueRecord,
  config: NightshiftConfig,
  sonar: SonarClient,
  store: StateStore,
  memory: NightshiftMemory,
  fixSummary: string
): Promise<VerifierOutcome> {
  const { issue } = rec;
  const branch = rec.branch || "";

  const fail = async (
    err: string,
    testsSummary: string,
    gateStatus: string,
    forceNeedsHuman = false
  ): Promise<VerifierOutcome> => {
    const clipped = err.slice(0, 800);
    const nextRetries = rec.retries + 1;
    const nextStep: IssueStep =
      forceNeedsHuman || nextRetries > config.maxRetries ? "needs_human" : "fix_failed";
    store.transition(issue.key, "verifier", nextStep, {
      retries: nextRetries,
      lastError: clipped,
      testsSummary,
      gateStatus,
    });
    await memory.recordFixCard({
      issueKey: issue.key,
      rule: issue.rule,
      file: issue.file,
      line: issue.line,
      message: issue.message,
      outcome: "failed",
      runId: store.state.runId,
      summary: fixSummary,
      testsSummary,
      gateStatus,
      error: clipped,
    });
    return { passed: false, testsSummary, gateStatus, error: clipped };
  };

  if (!branch) {
    return fail("No branch recorded for this issue", "NOT_RUN", "UNKNOWN", true);
  }

  // ---- Gate 1: tests -------------------------------------------------------
  const testRes = await runTargetTests(config.targetRepoDir, config.targetTestCmd);
  store.appendEvent("verifier", "gate.tests", {
    issueKey: issue.key,
    detail: { ok: testRes.ok, code: testRes.code },
  });
  if (!testRes.ok) {
    const err = `Tests failed: ${testRes.stderr || testRes.stdout || `exit ${testRes.code}`}`;
    return fail(err, "FAILED", "NOT_CHECKED");
  }

  store.transition(issue.key, "verifier", "tests_passed", { testsSummary: "PASSED" });

  // Commit the verified working tree on the branch before analysis, so the scan
  // measures exactly what a PR would contain.
  const commit = await commitAll(
    config.targetRepoDir,
    `fix(${issue.rule}): resolve ${issue.key} in ${issue.file}`
  );
  store.appendEvent("verifier", "change.committed", {
    issueKey: issue.key,
    detail: { branch, committed: commit.committed, error: commit.error },
  });
  if (!commit.ok) {
    return fail(`Could not commit the fix: ${commit.error || "git error"}`, "PASSED", "NOT_CHECKED");
  }

  // ---- Gate 2: trigger SonarQube analysis ----------------------------------
  if (sonar.mode === "sonarcloud") {
    // Best-effort coverage report so the scanner can send LCOV data.
    const cov = await runTargetCoverage(config.targetRepoDir, config.targetCoverageCmd);
    store.appendEvent("verifier", "coverage.generated", {
      issueKey: issue.key,
      detail: { ok: cov.ok, code: cov.code },
    });
  }
  const scan = await sonar.runAnalysis({ branch });
  store.appendEvent("verifier", "scan.triggered", {
    issueKey: issue.key,
    detail: {
      ok: scan.ok,
      mode: scan.mode,
      exitCode: scan.exitCode,
      summary: scan.summary,
      logPath: scan.logPath,
    },
  });
  if (!scan.ok) {
    return fail(
      `SonarQube scan failed (exit ${scan.exitCode}): ${scan.summary}`,
      "PASSED",
      "NOT_CHECKED"
    );
  }

  // ---- Gate 3: quality gate OK on the branch (never weakened) --------------
  // NB: `stats.gateAfter` is reserved for the BASE branch gate at the end of
  // the shift; a branch gate result is recorded per issue, never as the base.
  const gateStatus = await waitForGate(sonar, branch, config);
  store.appendEvent("verifier", "gate.quality", {
    issueKey: issue.key,
    detail: { branch, status: gateStatus },
  });
  if (gateStatus !== "OK") {
    return fail(
      `Quality gate is ${gateStatus} on branch ${branch} (scanner evidence: ${scan.logPath || scan.summary})`,
      "PASSED",
      gateStatus
    );
  }

  // ---- Gate 4: the targeted issue is gone on the branch -------------------
  // Re-query by key first. If the key is gone, also check for an equivalent
  // issue of the same rule re-minted at the SAME line (SonarQube can re-key an
  // issue when a line's content hash changes). Sibling issues at other lines
  // of the same file are intentionally NOT treated as a failure.
  const byKey = await sonar.getIssue(issue.key, { branch });
  const sameRuleAndFile = await sonar.findMatchingIssues(issue, { branch });
  const stillAtLine = sameRuleAndFile.filter((m) => m.line === issue.line);
  store.appendEvent("verifier", "gate.issue_gone", {
    issueKey: issue.key,
    detail: {
      stillByKey: Boolean(byKey),
      stillAtLine: stillAtLine.map((i) => i.key),
      sameRuleElsewhere: sameRuleAndFile.filter((i) => i.line !== issue.line).map((i) => i.key),
    },
  });
  if (byKey || stillAtLine.length > 0) {
    const where = byKey || stillAtLine[0];
    return fail(
      `Issue ${issue.rule} is still present on branch ${branch} at ${where.file}:${where.line} (${where.key})`,
      "PASSED",
      gateStatus
    );
  }

  store.updateStats({ branchesGateOk: store.state.stats.branchesGateOk + 1 });
  store.transition(issue.key, "verifier", "scan_passed", {
    testsSummary: "PASSED",
    gateStatus,
    scanEvidence: scan.logPath || scan.summary,
    lastError: undefined,
  });
  return { passed: true, testsSummary: "PASSED", gateStatus };
}
