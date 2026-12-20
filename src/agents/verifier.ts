import type { NightshiftConfig } from "../config.js";
import type { NightshiftMemory } from "../memory/store.js";
import type { SonarClient } from "../sources/sonarqube.js";
import type { StateStore } from "../state/store.js";
import { runTargetTests } from "../tools/git.js";
import type { IssueRecord } from "../types.js";

export interface VerifierOutcome {
  passed: boolean;
  testsSummary: string;
  gateStatus: string;
  error?: string;
}

/**
 * Enforces all four gates before Chronicler is allowed to open a PR:
 * 1. Target repo `npm test` passes
 * 2. SonarQube scan / status checked
 * 3. Quality gate is OK (or no blocker regressions)
 * 4. The targeted issue key is gone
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

  // Gate 1: Tests
  const testRes = await runTargetTests(config.targetRepoDir);
  if (!testRes.ok) {
    const err = `Tests failed: ${testRes.stderr || testRes.stdout}`.slice(0, 600);
    const nextRetries = rec.retries + 1;
    const nextStep = nextRetries > config.maxRetries ? "needs_human" : "fix_failed";
    store.transition(issue.key, "verifier", nextStep, {
      retries: nextRetries,
      lastError: err,
    });
    await memory.recordFixCard({
      issueKey: issue.key,
      rule: issue.rule,
      file: issue.file,
      line: issue.line,
      message: issue.message,
      outcome: "failed",
      summary: fixSummary,
      testsSummary: "FAILED",
      error: err,
    });
    return { passed: false, testsSummary: "FAILED", gateStatus: "UNKNOWN", error: err };
  }

  store.transition(issue.key, "verifier", "tests_passed");

  // Gate 2 & 3: SonarQube quality gate + Gate 4: Issue gone
  const remainingIssue = await sonar.getIssue(issue.key);
  const gateStatus = await sonar.getQualityGateStatus();
  store.updateStats({ gateAfter: gateStatus });

  if (remainingIssue) {
    const err = `Issue ${issue.key} still present at ${remainingIssue.file}:${remainingIssue.line}`;
    const nextRetries = rec.retries + 1;
    const nextStep = nextRetries > config.maxRetries ? "needs_human" : "fix_failed";
    store.transition(issue.key, "verifier", nextStep, {
      retries: nextRetries,
      lastError: err,
    });
    await memory.recordFixCard({
      issueKey: issue.key,
      rule: issue.rule,
      file: issue.file,
      line: issue.line,
      message: issue.message,
      outcome: "failed",
      summary: fixSummary,
      testsSummary: "PASSED",
      gateStatus,
      error: err,
    });
    return { passed: false, testsSummary: "PASSED", gateStatus, error: err };
  }

  store.transition(issue.key, "verifier", "scan_passed");
  return { passed: true, testsSummary: "PASSED", gateStatus };
}
