#!/usr/bin/env node
import fs from "node:fs";
import { getConfig } from "./config.js";
import { runNightshiftCrew } from "./crew.js";
import { openNightshiftMemory } from "./memory/store.js";
import { StateStore } from "./state/store.js";
import { startUiServer } from "./ui/server.js";
import { writeAndNotifyMorningReport } from "./agents/chronicler.js";

function parseFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && args[idx + 1]) return args[idx + 1];
  return undefined;
}

async function main(): Promise<void> {
  const [, , cmd = "status", ...rest] = process.argv;
  const config = getConfig();

  if (cmd === "ui") {
    startUiServer(config);
    return;
  }

  if (cmd === "run" || cmd === "resume") {
    const dryRun = rest.includes("--dry-run");
    const noPr = rest.includes("--no-pr");
    const hours = Number(parseFlag(rest, "--hours") || 0);
    const store = await runNightshiftCrew(config, {
      resume: cmd === "resume" || rest.includes("--resume"),
      dryRun,
      openPr: !noPr && !dryRun,
      maxDurationMs: hours > 0 ? hours * 3600 * 1000 : undefined,
    });
    console.log(`Run ${store.state.runId} finished with status=${store.state.status}`);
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
      console.error("Usage: nightshift memory:ask -- \"<question or file>\"");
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
      console.log(`Embedder: ${mem.embedderEnabled ? "Gemini" : "Lexical+Graph"} | Ontology: ${mem.ontologyId}`);
      console.log(`\nVector/Lexical Hits (${hits.length}):`);
      for (const h of hits) {
        console.log(`- [${h.score.toFixed(3)}] ${h.record.content.split("\n")[0]}`);
      }
      console.log(`\nGraph Entities (${graph.entities.length}):`);
      for (const e of graph.entities.slice(0, 8)) {
        console.log(`- ${e.name} (${e.kind}, score=${e.score.toFixed(3)})`);
      }
    } finally {
      await mem.close();
    }
    return;
  }

  if (cmd === "help" || cmd === "--help") {
    console.log([
      "nightshift-gatekeeper CLI",
      "  run [--dry-run] [--no-pr] [--hours N]   Run the 4-agent Gatekeeper crew",
      "  resume [--dry-run] [--no-pr]            Resume from runs/state.json checkpoint",
      "  ui                                      Start the Mission Control web UI",
      "  status                                  Print current runs/state.json",
      "  report                                  Regenerate MORNING_REPORT.md",
      "  memory:ask -- \"<query>\"                 Query Omega vector + graph memory",
    ].join("\n"));
    return;
  }

  // Fallback if report exists
  if (fs.existsSync(config.reportPath)) {
    console.log(fs.readFileSync(config.reportPath, "utf8"));
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
