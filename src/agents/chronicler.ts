import fs from "node:fs";
import path from "node:path";
import type { NightshiftConfig } from "../config.js";
import type { NightshiftMemory } from "../memory/store.js";
import type { StateStore } from "../state/store.js";
import { commitAll, createPrForBranch, findOpenPrForBranch } from "../tools/git.js";
import type { IssueRecord } from "../types.js";

export interface VerificationEvidence {
  testsSummary: string;
  gateStatus: string;
  summary: string;
}

/**
 * Chronicler: open a PR only for an issue that passed all four gates, check for
 * an existing PR first (idempotent across crash/restart), then record the night's
 * memory card. When PRs are disabled (`--no-pr`), the verified branch is marked
 * done without pretending a PR exists.
 */
export async function runChroniclerForIssue(
  rec: IssueRecord,
  config: NightshiftConfig,
  store: StateStore,
  memory: NightshiftMemory,
  verification: VerificationEvidence,
  options: { openPr?: boolean } = {}
): Promise<void> {
  const { issue } = rec;
  const branch = rec.branch;
  if (!branch) {
    store.transition(issue.key, "chronicler", "needs_human", {
      lastError: "Verified issue has no branch recorded; refusing to open a PR.",
    });
    return;
  }

  // Defensive gate: a PR may never be opened unless the branch gate was OK.
  if (rec.gateStatus !== "OK" || rec.step === "fix_attempted" || rec.step === "tests_passed") {
    store.transition(issue.key, "chronicler", "needs_human", {
      lastError: `Refusing to open a PR: branch ${branch} has no passing quality gate evidence (step=${rec.step}, gate=${rec.gateStatus ?? "none"}).`,
    });
    return;
  }

  // Idempotent: in case Verifier's commit did not happen (e.g. resumed right at scan_passed).
  if (rec.step === "scan_passed") {
    const commit = await commitAll(
      config.targetRepoDir,
      `fix(${issue.rule}): resolve ${issue.key} in ${issue.file}`
    );
    if (!commit.ok) {
      store.transition(issue.key, "chronicler", "needs_human", {
        lastError: `Could not commit verified fix: ${commit.error || "git error"}`,
      });
      return;
    }
  }

  let prNumber = rec.prNumber;
  let prUrl = rec.prUrl;
  let prSkipped = rec.prSkipped ?? false;

  if (options.openPr !== false) {
    try {
      const existing = await findOpenPrForBranch(config.targetRepoDir, branch);
      if (existing) {
        prNumber = existing.number;
        prUrl = existing.url;
        store.appendEvent("chronicler", "pr.reused", {
          issueKey: issue.key,
          detail: { prNumber, prUrl, branch },
        });
      } else {
        const created = await createPrForBranch(
          config.targetRepoDir,
          branch,
          config.targetBaseBranch,
          `[Nightshift] Fix ${issue.rule} in ${issue.file}:${issue.line}`,
          [
            `Automated fix by **nightshift-gatekeeper** (Omega + Tirion).`,
            ``,
            `- **Issue:** \`${issue.key}\` (\`${issue.rule}\`)`,
            `- **Location:** \`${issue.file}:${issue.line}\``,
            `- **Tests:** ${verification.testsSummary}`,
            `- **SonarQube gate on branch:** ${verification.gateStatus}`,
            `- **Scan evidence:** ${rec.scanEvidence || "see runs/sonar/"}`,
            ``,
            `All four verifier gates passed before this PR was opened.`,
          ].join("\n")
        );
        prNumber = created.number;
        prUrl = created.url;
        store.appendEvent("chronicler", "pr.created", {
          issueKey: issue.key,
          detail: { prNumber, prUrl, branch },
        });
      }
    } catch (err) {
      const errText = `Verified fix on branch ${branch}, but opening the PR failed: ${String(err)}`.slice(
        0,
        800
      );
      store.transition(issue.key, "chronicler", "needs_human", { lastError: errText });
      await memory.recordFixCard({
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        line: issue.line,
        message: issue.message,
        outcome: "failed",
        runId: store.state.runId,
        summary: verification.summary,
        testsSummary: verification.testsSummary,
        gateStatus: verification.gateStatus,
        error: errText,
      });
      return;
    }

    if (rec.step !== "pr_opened") {
      store.transition(issue.key, "chronicler", "pr_opened", { prNumber, prUrl, prSkipped: false });
    }
  } else {
    prSkipped = true;
    store.appendEvent("chronicler", "pr.skipped", {
      issueKey: issue.key,
      detail: { reason: "PR creation disabled (--no-pr / plan run)", branch },
    });
  }

  store.transition(issue.key, "chronicler", "done", {
    prNumber,
    prUrl,
    prSkipped,
    testsSummary: verification.testsSummary,
    gateStatus: verification.gateStatus,
  });

  await memory.recordFixCard({
    issueKey: issue.key,
    rule: issue.rule,
    file: issue.file,
    line: issue.line,
    message: issue.message,
    outcome: "fixed",
    runId: store.state.runId,
    summary: verification.summary,
    testsSummary: verification.testsSummary,
    gateStatus: verification.gateStatus,
    prNumber,
  });
}

export function generateMorningReport(store: StateStore, memoryCount: number): string {
  const { stats, issues, queueOrder, runId, status } = store.state;
  const all = queueOrder.map((k) => issues[k]).filter(Boolean);
  const fixed = all.filter((r) => r.step === "done");
  const skipped = all.filter((r) => r.step === "skipped");
  const needsHuman = all.filter((r) => r.step === "needs_human");
  const open = all.filter(
    (r) => !store.isTerminal(r.step) && r.step !== "triaged"
  );

  const events = store.readEvents(5000, runId);
  const resumedEvents = events.filter((e) => e.event === "resumed");
  const errors = events.filter((e) => e.event === "run.error" || e.event === "scout.error");

  const startedMs = Date.parse(stats.startedAt);
  const durationMin = Number.isFinite(startedMs)
    ? Math.max(0, Math.round((Date.now() - startedMs) / 60000))
    : 0;
  const hours = Math.floor(durationMin / 60);
  const mins = durationMin % 60;

  const lines: string[] = [
    `# Morning Report — ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST`,
    ``,
    `Run \`${runId}\` · status: **${status}** · duration: ${hours}h ${mins}m`,
    ``,
    `## The night in numbers`,
    `- **Queue:** ${all.length} issues → ${fixed.length} fixed → ${skipped.length} skipped (risky) → ${needsHuman.length} need you${open.length > 0 ? ` → ${open.length} in progress` : ""}`,
    `- **Quality gate (base branch):** ${stats.gateBefore} → ${stats.gateAfter} · ${stats.branchesGateOk} verified branch(es) passed gate OK${stats.gateAfter === "ERROR" ? " (base turns green once the PRs are merged)" : ""}`,
    `- **Tirion:** ${stats.tirionRuns} runs · ${stats.tirionResumedSessions} resumed sessions · ${stats.providerDrops} provider drop(s) (exit 75, retried)`,
    `- **Tokens (Tirion usage):** ${stats.totalTokens.toLocaleString()}`,
    `- **Crash recoveries:** ${stats.resumedCount} resume(s)`,
    ``,
    `## Fixed`,
  ];

  if (fixed.length === 0) {
    lines.push(`_No issues fixed in this run._`);
  } else {
    lines.push(`| Issue | Rule | File | PR / branch | Tests | Sonar gate |`);
    lines.push(`|---|---|---|---|---|---|`);
    for (const r of fixed) {
      const prCol = r.prNumber
        ? `[#${r.prNumber}](${r.prUrl || ""})`
        : r.prSkipped
          ? `\`${r.branch || "local"}\` (PR not opened)`
          : `\`${r.branch || "local"}\``;
      lines.push(
        `| ${r.issue.key} | \`${r.issue.rule}\` | \`${r.issue.file}:${r.issue.line}\` | ${prCol} | ${r.testsSummary || "PASSED"} | ${r.gateStatus || "OK"} |`
      );
    }
  }

  lines.push(``, `## Skipped (risky — human review)`);
  if (skipped.length === 0) {
    lines.push(`_None._`);
  } else {
    for (const r of skipped) {
      lines.push(
        `- \`${r.issue.file}:${r.issue.line}\` (\`${r.issue.rule}\`, ${r.issue.type}) — ${r.skipReason || "Risky path"}`
      );
    }
  }

  lines.push(``, `## Needs you`);
  if (needsHuman.length === 0) {
    lines.push(`_Nothing failed._`);
  } else {
    for (const r of needsHuman) {
      lines.push(
        `- \`${r.issue.key}\` (\`${r.issue.rule}\`) at \`${r.issue.file}:${r.issue.line}\` — ${r.lastError || r.skipReason || "Exceeded retries"}`
      );
    }
  }

  if (open.length > 0) {
    lines.push(``, `## Still in progress when the run stopped`);
    for (const r of open) {
      lines.push(`- \`${r.issue.key}\` (\`${r.issue.rule}\`) at step \`${r.step}\` — resume to continue.`);
    }
  }

  lines.push(``, `## What went wrong`);
  const wrong: string[] = [];
  for (const ev of resumedEvents) {
    wrong.push(
      `- ${ev.ts}: Process resumed at \`${ev.issueKey}\` (step \`${ev.step}\`). Nothing already done was repeated.`
    );
  }
  if (stats.providerDrops > 0) {
    wrong.push(
      `- Tirion provider connection dropped ${stats.providerDrops} time(s) (exit 75); the same command was retried.`
    );
  }
  if (stats.embeddingDegradedCount > 0) {
    wrong.push(
      `- Embedding fallback triggered ${stats.embeddingDegradedCount} time(s); lexical + graph memory legs remained active.`
    );
  }
  for (const r of needsHuman) {
    wrong.push(
      `- \`${r.issue.key}\` stopped (${r.retries} retry/retries): ${(r.lastError || r.skipReason || "unknown reason").slice(0, 300)}`
    );
  }
  for (const e of errors) {
    wrong.push(`- Run error: ${String((e.detail as { error?: string } | undefined)?.error ?? "unknown")}`);
  }
  if (wrong.length === 0) {
    lines.push(`- Clean run — no crashes, failed attempts or degraded embeddings.`);
  } else {
    lines.push(...wrong);
  }

  lines.push(
    ``,
    `## What I remembered`,
    `- **Memory records stored (workspace total):** ${memoryCount}`,
    `- **Fix cards written this run:** ${all.reduce((n, r) => n + countCards(r), 0)}`,
    `- **Memories recalled into Fixer prompts:** ${stats.memoriesRecalled}`,
    `- **Skipped from memory of prior failures:** ${stats.priorFailureSkips}`,
    ``
  );

  return lines.join("\n");
}

function countCards(r: IssueRecord): number {
  // skipped: 1 card; needs_human/done: at least one card (attempts may add more).
  if (r.step === "skipped") return 1;
  if (r.step === "done") return Math.max(1, r.retries);
  if (r.step === "needs_human") return Math.max(1, r.retries + 1);
  return r.step === "triaged" || r.step === "discovered" ? 0 : r.retries + 1;
}

export async function writeAndNotifyMorningReport(
  config: NightshiftConfig,
  store: StateStore,
  memory: NightshiftMemory
): Promise<string> {
  const all = await memory.listAll();
  const report = generateMorningReport(store, all.length);
  fs.mkdirSync(path.dirname(config.reportPath), { recursive: true });
  fs.writeFileSync(config.reportPath, report, "utf8");
  fs.mkdirSync(config.runsDir, { recursive: true });
  fs.writeFileSync(path.join(config.runsDir, "MORNING_REPORT.md"), report, "utf8");
  store.appendEvent("chronicler", "report.written", {
    detail: { path: config.reportPath },
  });

  if (config.discordWebhookUrl) {
    try {
      await fetch(config.discordWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: report.slice(0, 1900) }),
      });
    } catch {
      // Optional delivery must never fail the run.
    }
  }

  return report;
}
