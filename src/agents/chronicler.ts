import fs from "node:fs";
import type { NightshiftConfig } from "../config.js";
import type { NightshiftMemory } from "../memory/store.js";
import type { StateStore } from "../state/store.js";
import { commitAll, createPrForBranch, findOpenPrForBranch } from "../tools/git.js";
import type { IssueRecord } from "../types.js";

export async function runChroniclerForIssue(
  rec: IssueRecord,
  config: NightshiftConfig,
  store: StateStore,
  memory: NightshiftMemory,
  verification: { testsSummary: string; gateStatus: string; summary: string },
  options: { openPr?: boolean } = {}
): Promise<void> {
  const { issue } = rec;
  const branch = rec.branch || `nightshift/${issue.key.toLowerCase()}`;

  await commitAll(
    config.targetRepoDir,
    `fix(${issue.rule}): resolve ${issue.key} in ${issue.file}`
  );

  let prNumber = rec.prNumber;
  let prUrl = rec.prUrl;

  if (options.openPr !== false) {
    try {
      const existing = await findOpenPrForBranch(config.targetRepoDir, branch);
      if (existing) {
        prNumber = existing.number;
        prUrl = existing.url;
      } else {
        const created = await createPrForBranch(
          config.targetRepoDir,
          branch,
          `[Nightshift] Fix ${issue.rule} in ${issue.file}:${issue.line}`,
          [
            `Automated fix by **nightshift-gatekeeper** (Omega + Tirion).`,
            ``,
            `- **Issue:** \`${issue.key}\` (\`${issue.rule}\`)`,
            `- **Location:** \`${issue.file}:${issue.line}\``,
            `- **Tests:** ${verification.testsSummary}`,
            `- **SonarQube Gate:** ${verification.gateStatus}`,
          ].join("\n")
        );
        prNumber = created.number;
        prUrl = created.url;
      }
    } catch (err) {
      store.appendEvent("chronicler", "pr.skipped_local_only", {
        issueKey: issue.key,
        detail: { reason: String(err), branch },
      });
    }
  }

  store.transition(issue.key, "chronicler", "pr_opened", { prNumber, prUrl });
  store.transition(issue.key, "chronicler", "done", { prNumber, prUrl });

  await memory.recordFixCard({
    issueKey: issue.key,
    rule: issue.rule,
    file: issue.file,
    line: issue.line,
    message: issue.message,
    outcome: "fixed",
    summary: verification.summary,
    testsSummary: verification.testsSummary,
    gateStatus: verification.gateStatus,
    prNumber,
  });
}

export function generateMorningReport(store: StateStore, memoryCount: number): string {
  const { stats, issues, queueOrder } = store.state;
  const all = queueOrder.map((k) => issues[k]).filter(Boolean);
  const fixed = all.filter((r) => r.step === "done");
  const skipped = all.filter((r) => r.step === "skipped");
  const needsHuman = all.filter((r) => r.step === "needs_human");

  const events = store.readEvents(500);
  const resumedEvents = events.filter((e) => e.event === "resumed");

  const lines: string[] = [
    `# Morning Report — ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST`,
    ``,
    `## The night in numbers`,
    `- **Queue:** ${all.length} issues -> ${fixed.length} fixed -> ${skipped.length} skipped (risky) -> ${needsHuman.length} need you`,
    `- **Quality gate:** ${stats.gateBefore} -> ${stats.gateAfter}`,
    `- **Tirion:** ${stats.tirionRuns} runs · ${stats.tirionResumedSessions} resumed sessions · ${stats.providerDrops} provider drops`,
    `- **Tokens:** ${stats.totalTokens.toLocaleString()}`,
    `- **Crash recoveries:** ${stats.resumedCount} resume(s)`,
    ``,
    `## Fixed`,
  ];

  if (fixed.length === 0) {
    lines.push(`_No issues fixed in this run._`);
  } else {
    lines.push(`| Issue | Rule | File | PR |`);
    lines.push(`|---|---|---|---|`);
    for (const r of fixed) {
      const prCol = r.prNumber ? `[#${r.prNumber}](${r.prUrl || ""})` : r.branch || "local";
      lines.push(`| ${r.issue.key} | \`${r.issue.rule}\` | \`${r.issue.file}:${r.issue.line}\` | ${prCol} |`);
    }
  }

  lines.push(``, `## Skipped (risky — human review)`);
  if (skipped.length === 0) {
    lines.push(`_None._`);
  } else {
    for (const r of skipped) {
      lines.push(`- \`${r.issue.file}:${r.issue.line}\` (\`${r.issue.rule}\`) — ${r.skipReason || "Risky path"}`);
    }
  }

  lines.push(``, `## Needs you`);
  if (needsHuman.length === 0) {
    lines.push(`_Nothing failed._`);
  } else {
    for (const r of needsHuman) {
      lines.push(`- \`${r.issue.key}\` (\`${r.issue.file}:${r.issue.line}\`) — ${r.lastError || "Exceeded retries"}`);
    }
  }

  lines.push(``, `## What went wrong`);
  if (resumedEvents.length === 0 && stats.embeddingDegradedCount === 0 && needsHuman.length === 0) {
    lines.push(`- Clean run — no crashes or degraded embeddings.`);
  } else {
    for (const ev of resumedEvents) {
      lines.push(`- ${ev.ts}: Process resumed at \`${ev.issueKey}\` (step \`${ev.step}\`). Nothing redone.`);
    }
    if (stats.embeddingDegradedCount > 0) {
      lines.push(`- Embedding fallback triggered ${stats.embeddingDegradedCount} time(s); lexical + graph legs remained active.`);
    }
    for (const r of needsHuman) {
      lines.push(`- \`${r.issue.key}\` stopped after ${r.retries} retries.`);
    }
  }

  lines.push(
    ``,
    `## What I remembered`,
    `- **Memory records stored:** ${memoryCount}`,
    `- **Memories recalled into Fixer prompts:** ${stats.memoriesRecalled}`,
    ``
  );

  return lines.join("\n");
}

export async function writeAndNotifyMorningReport(
  config: NightshiftConfig,
  store: StateStore,
  memory: NightshiftMemory
): Promise<string> {
  const all = await memory.listAll();
  const report = generateMorningReport(store, all.length);
  fs.writeFileSync(config.reportPath, report, "utf8");
  store.appendEvent("chronicler", "report.written", {
    detail: { path: config.reportPath },
  });

  if (config.discordWebhookUrl) {
    try {
      await fetch(config.discordWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: report.slice(0, 1900),
        }),
      });
    } catch {
      // Non-fatal
    }
  }

  return report;
}
