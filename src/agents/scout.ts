import { buildCodeGraph, getBlastRadius, getTestsForFile } from "../memory/codegraph.js";
import type { NightshiftMemory } from "../memory/store.js";
import type { SonarClient } from "../sources/sonarqube.js";
import type { StateStore } from "../state/store.js";
import type { NightshiftConfig } from "../config.js";
import type { IssueRecord, SonarIssue } from "../types.js";

const RISKY_PATH_RE = /(^|\/)(auth|crypto|security|session|password|secret|oauth|jwt)(\/|\.)/i;
const RISKY_RULE_RE = /:(S2068|S2077|S4790|S5122|S5542|S5547|S6440)$/i;

const SEVERITY_SCORE: Record<SonarIssue["severity"], number> = {
  BLOCKER: 50,
  CRITICAL: 40,
  MAJOR: 30,
  MINOR: 20,
  INFO: 10,
};

export function isRiskyIssue(issue: SonarIssue): string | null {
  if (issue.type === "SECURITY_HOTSPOT" || issue.type === "VULNERABILITY") {
    return `Risky issue type (${issue.type}) — human review required`;
  }
  if (RISKY_PATH_RE.test(issue.file)) {
    return `Touches security-sensitive path (${issue.file}) — human review required`;
  }
  if (RISKY_RULE_RE.test(issue.rule)) {
    return `Security-sensitive rule (${issue.rule}) — human review required`;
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

  const gateBefore = await sonar.getQualityGateStatus();
  store.updateStats({ gateBefore });

  const rawIssues = await sonar.listIssues();
  const codeGraph = buildCodeGraph(config.targetRepoDir);

  const candidates: Array<{ rec: IssueRecord; rankScore: number }> = [];

  for (const issue of rawIssues) {
    const rec = store.upsertIssue(issue, "discovered");
    if (store.isTerminal(rec.step) || rec.step !== "discovered") {
      if (!store.isTerminal(rec.step)) {
        candidates.push({ rec, rankScore: SEVERITY_SCORE[issue.severity] });
      }
      continue;
    }

    const riskyReason = isRiskyIssue(issue);
    if (riskyReason) {
      store.transition(issue.key, "scout", "skipped", { skipReason: riskyReason });
      await memory.recordFixCard({
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        line: issue.line,
        message: issue.message,
        outcome: "skipped",
        summary: riskyReason,
      });
      continue;
    }

    const priorFailures = await memory.countPriorFailures(issue.rule, issue.file);
    if (priorFailures >= 2) {
      const reason = `Failed ${priorFailures} times in prior runs (recalled from memory)`;
      store.transition(issue.key, "scout", "needs_human", { lastError: reason });
      continue;
    }

    const blastRadius = getBlastRadius(codeGraph, issue.file);
    const relatedTests = getTestsForFile(codeGraph, issue.file);
    const rankScore = SEVERITY_SCORE[issue.severity] - blastRadius * 3 + (relatedTests.length > 0 ? 5 : 0);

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
    },
  });

  return capped;
}
