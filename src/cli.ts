#!/usr/bin/env node
import fs from "node:fs";
import { getConfig, type NightshiftConfig } from "./config.js";
import { runNightshiftCrew, type CrewRunOptions } from "./crew.js";
import { openNightshiftMemory } from "./memory/store.js";
import { StateStore } from "./state/store.js";
import { startUiServer } from "./ui/server.js";
import { writeAndNotifyMorningReport } from "./agents/chronicler.js";

function parseFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--")) return args[idx + 1];
  return undefined;
}

function printRunSummary(store: StateStore, cfg: NightshiftConfig): void {
  const s = store.state;
  const all = s.queueOrder.map((k) => s.issues[k]).filter(Boolean);
  const done = all.filter((r) => r.step === "done");
  const skipped = all.filter((r) => r.step === "skipped");
  const needs = all.filter((r) => r.step === "needs_human");
  const open = all.filter((r) => !store.isTerminal(r.step));
  console.log(`Run ${s.runId} finished with status=${s.status}`);
  console.log(
    `  queue=${all.length} fixed=${done.length} skipped=${skipped.length} needs_human=${needs.length} open=${open.length}`
  );
  console.log(
    `  gate(base ${cfg.targetBaseBranch}): ${s.stats.gateBefore} -> ${s.stats.gateAfter} | branches gate OK=${s.stats.branchesGateOk}`
  );
  console.log(
    `  tirion runs=${s.stats.tirionRuns} resumed=${s.stats.tirionResumedSessions} providerDrops=${s.stats.providerDrops} tokens=${s.stats.totalTokens}`
  );
  if (open.length > 0) {
    console.log(`  resumable issues: ${open.map((r) => `${r.issue.key}@${r.step}`).join(", ")}`);
  }
  if (fs.existsSync(cfg.reportPath)) console.log(`  report: ${cfg.reportPath}`);
}

function printPlan(store: StateStore): void {
  const s = store.state;
  const queued = s.queueOrder.map((k) => s.issues[k]).filter((r) => r && r.step === "triaged");
  const skipped = s.queueOrder.map((k) => s.issues[k]).filter((r) => r && r.step === "skipped");
  console.log(`Plan run ${s.runId} (dry-run: target repo untouched, Tirion not invoked)`);
  console.log(`  gate(base): ${s.stats.gateBefore}`);
  console.log(`  would fix (${queued.length}):`);
  for (const r of queued) {
    console.log(
      `    - ${r.issue.key} ${r.issue.rule} ${r.issue.file}:${r.issue.line} ${r.issue.type}/${r.issue.severity} blastRadius=${r.blastRadius} tests=${r.relatedTests?.length ?? 0}`
    );
  }
  console.log(`  would skip (${skipped.length}):`);
  for (const r of skipped) {
    console.log(`    - ${r.issue.key} ${r.issue.rule} ${r.issue.file}:${r.issue.line} — ${r.skipReason}`);
  }
  console.log(`  plan artifacts: ${s.runId} under ${store.runsDir}`);
}

async function main(): Promise<void> {
  // eslint-disable-next-line no-unused-vars
  const [, , cmd = "help", ...rest] = process.argv;
  const config = getConfig();
  const noPr = rest.includes("--no-pr");
  const hours = Number(parseFlag(rest, "--hours") || 0);
  const pollSec = Number(parseFlag(rest, "--poll-sec") || 0);

  const runAndReport = async (opts: CrewRunOptions, plan = false): Promise<void> => {
    const store = await runNightshiftCrew(config, opts);
    if (plan) printPlan(store);
    else printRunSummary(store, config);
  };

  if (cmd === "ui") {
    startUiServer(config);
    return;
  }

  if (cmd === "run") {
    const dryRun = rest.includes("--dry-run") || rest.includes("--plan");
    const minutes = Number(parseFlag(rest, "--minutes") || 0);
    const durationMs =
      hours > 0 ? hours * 3600 * 1000 : minutes > 0 ? minutes * 60 * 1000 : undefined;
    await runAndReport(
      {
        dryRun,
        openPr: !dryRun && !noPr,
        mode: durationMs ? "night" : "once",
        minDurationMs: durationMs,
        maxDurationMs: durationMs,
        pollIntervalMs: pollSec > 0 ? pollSec * 1000 : undefined,
      },
      dryRun
    );
    return;
  }

  if (cmd === "night") {
    const minMs = Math.max(0.001, config.minRunHours) * 3600 * 1000;
    const maxMs = Math.max(config.minRunHours, config.maxRunHours) * 3600 * 1000;
    await runAndReport({
      openPr: !noPr,
      mode: "night",
      minDurationMs: minMs,
      maxDurationMs: maxMs,
      pollIntervalMs: pollSec > 0 ? pollSec * 1000 : config.watchPollSec * 1000,
    });
    return;
  }

  if (cmd === "resume") {
    await runAndReport({
      resume: true,
      openPr: !noPr,
      minDurationMs: hours > 0 ? hours * 3600 * 1000 : undefined,
      maxDurationMs: hours > 0 ? hours * 3600 * 1000 : undefined,
      pollIntervalMs: pollSec > 0 ? pollSec * 1000 : config.watchPollSec * 1000,
    });
    return;
  }

  if (cmd === "status") {
    const store = new StateStore(config.runsDir);
    console.log(JSON.stringify(store.state, null, 2));
    return;
  }

  if (cmd === "report") {
    const store = new StateStore(config.runsDir);
    const mem = await openNightshiftMemory(config);
    try {
      const report = await writeAndNotifyMorningReport(config, store, mem);
      console.log(report);
    } finally {
      await mem.close();
    }
    return;
  }

  if (cmd === "memory:ask") {
    const query = rest.filter((x) => x !== "--").join(" ").trim();
    if (!query) {
      console.error('Usage: npm run memory:ask -- "<question or file path>"');
      process.exitCode = 1;
      return;
    }
    const mem = await openNightshiftMemory(config);
    try {
      const hits = await mem.store.search({
        text: query,
        scopes: ["workspace"],
        workspaceId: mem.workspaceId,
        limit: 5,
      });
      const graph = await mem.expandGraph(query);
      console.log(`Query: ${query}`);
      console.log(
        `Embedder: ${mem.embedderEnabled ? "Gemini" : "lexical+graph (no GEMINI_API_KEY)"} | Ontology: ${mem.ontologyId}`
      );
      console.log(`\nMemory hits (${hits.length}):`);
      for (const h of hits) {
        console.log(`- [${h.score.toFixed(3)}] ${h.record.content.split("\n")[0]}`);
      }
      console.log(`\nGraph entities (${graph.entities.length}):`);
      for (const e of graph.entities.slice(0, 8)) {
        console.log(`- ${e.name} (${e.kind}, score=${e.score.toFixed(3)})`);
      }
    } finally {
      await mem.close();
    }
    return;
  }

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(
      [
        "nightshift-gatekeeper CLI",
        "  run [--dry-run] [--no-pr] [--hours N] [--minutes N] [--poll-sec N]",
        "                                          Drain the queue once (or for N hours)",
        "  night [--no-pr]                         Unattended timed shift (MIN_RUN_HOURS..MAX_RUN_HOURS)",
        "  resume [--no-pr] [--hours N]            Resume from runs/state.json after crash/kill",
        "  ui                                      Start the Mission Control web UI",
        "  status                                  Print current runs/state.json",
        "  report                                  Regenerate MORNING_REPORT.md",
        '  memory:ask -- "<query>"                 Query Omega vector + graph memory',
      ].join("\n")
    );
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
