import type { NightshiftConfig } from "../config.js";
import { buildCodeGraph, getBlastRadius, getTestsForFile } from "../memory/codegraph.js";
import type { NightshiftMemory } from "../memory/store.js";
import type { SonarClient } from "../sources/sonarqube.js";
import type { StateStore } from "../state/store.js";
import type { IssueRecord, SonarIssue } from "../types.js";

const RISKY_PATH_RE = /(^|\/)(auth|crypto|security|session|password|secret|oauth|jwt)(\/|\.)/i;
const RISKY_RULE_RE =
  /:(S2068|S2077|S2245|S4790|S5122|S5332|S5542|S5547|S5852|S6418|S6440|S1523)$/i;

const SEVERITY_SCORE: Record<SonarIssue["severity"], number> = {
  BLOCKER: 50,
  CRITICAL: 40,
  MAJOR: 30,
  MINOR: 20,
  INFO: 10,
};

export interface ScoutPolicy {
  skipRisky?: boolean;
  extraSkipRules?: string[];
}

export function isRiskyIssue(issue: SonarIssue, policy: ScoutPolicy = {}): string | null {
  const skipRisky = policy.skipRisky !== false;
  if (skipRisky) {
    if (issue.type === "SECURITY_HOTSPOT" || issue.type === "VULNERABILITY") {
      return `Risky issue type (${issue.type}) — human review required`;
    }
    if (RISKY_PATH_RE.test(issue.file)) {
      return `Touches security-sensitive path (${issue.file}) — human review required`;
    }
    if (RISKY_RULE_RE.test(issue.rule)) {
      return `Security-sensitive rule (${issue.rule}) — human review required`;
    }
  }
  const extra = (policy.extraSkipRules || []).map((r) => r.toLowerCase());
  if (extra.includes(issue.rule.toLowerCase())) {
    return `Rule ${issue.rule} is on the Scout skip list — human review required`;
  }
  return null;
}

export async function runScout(
  config: NightshiftConfig,
  sonar: SonarClient,
  store: StateStore,
  memory: NightshiftMemory
): Promise<IssueRecord[]> {
  store.setRunStatus("running", "scout", null);
  store.appendEvent("scout", "scout.started", {
    detail: { sonarMode: sonar.mode, projectKey: config.sonarProjectKey },
  });

  const gateBefore = store.state.stats.gateBefore === "UNKNOWN"
    ? await sonar.getQualityGateStatus()
    : store.state.stats.gateBefore;
  store.updateStats({ gateBefore });

  const rawIssues = await sonar.listIssues();
  const codeGraph = buildCodeGraph(config.targetRepoDir);
  const policy: ScoutPolicy = {
    skipRisky: config.scoutSkipRisky,
    extraSkipRules: config.scoutExtraSkipRules,
  };

  const candidates: Array<{ rec: IssueRecord; rankScore: number }> = [];

  for (const issue of rawIssues) {
    const rec = store.upsertIssue(issue, "discovered");
    if (store.isTerminal(rec.step)) continue;
    if (rec.step !== "discovered") {
      // Non-terminal issue already in the queue (e.g. resumed shift) — keep it.
      candidates.push({ rec, rankScore: SEVERITY_SCORE[issue.severity] });
      continue;
    }

    const riskyReason = isRiskyIssue(issue, policy);
    if (riskyReason) {
      store.transition(issue.key, "scout", "skipped", { skipReason: riskyReason });
      await memory.recordFixCard({
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        line: issue.line,
        message: issue.message,
        outcome: "skipped",
        runId: store.state.runId,
        summary: riskyReason,
      });
      continue;
    }

    const priorFailures = await memory.countPriorFailures(
      issue.rule,
      issue.file,
      store.state.runId
    );
    if (priorFailures >= 2) {
      const reason = `Failed ${priorFailures} times in prior runs (recalled from memory)`;
      store.transition(issue.key, "scout", "needs_human", { lastError: reason });
      store.updateStats({ priorFailureSkips: store.state.stats.priorFailureSkips + 1 });
      continue;
    }

    // A fix from a previous night may still be waiting to be merged; the base
    // branch would list the same issue again. Do not burn tokens re-fixing it.
    const priorFixes = await memory.countPriorFixes(issue.rule, issue.file, store.state.runId);
    if (priorFixes >= 1) {
      store.transition(issue.key, "scout", "needs_human", {
        lastError: `Already fixed in a prior run (${priorFixes} fix card(s) in memory, PR awaiting merge) — not re-opened`,
      });
      continue;
    }

    const blastRadius = getBlastRadius(codeGraph, issue.file);
    const relatedTests = getTestsForFile(codeGraph, issue.file);
    const rankScore =
      SEVERITY_SCORE[issue.severity] - blastRadius * 3 + (relatedTests.length > 0 ? 5 : 0);

    const triaged = store.transition(issue.key, "scout", "triaged", {
      blastRadius,
      relatedTests,
    });
    candidates.push({ rec: triaged, rankScore });
  }

  candidates.sort((a, b) => b.rankScore - a.rankScore);
  const capped = candidates.slice(0, config.maxIssuesPerNight).map((c) => c.rec);

  store.appendEvent("scout", "scout.completed", {
    detail: {
      discovered: rawIssues.length,
      queued: capped.length,
      gateBefore,
      top: capped.slice(0, 5).map((r) => ({
        key: r.issue.key,
        rule: r.issue.rule,
        file: r.issue.file,
        line: r.issue.line,
      })),
    },
  });

  return capped;
}
