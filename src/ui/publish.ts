import fs from "node:fs";
import path from "node:path";
import { getConfig } from "../config.js";
import { buildCodeGraph } from "../memory/codegraph.js";
import { openNightshiftMemory } from "../memory/store.js";
import { StateStore } from "../state/store.js";

async function main(): Promise<void> {
  const cwd = process.cwd();
  const config = getConfig(cwd);
  const docsDir = path.join(cwd, "docs");
  const dataDir = path.join(docsDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  const srcHtml = path.join(cwd, "src", "ui", "public", "index.html");
  fs.copyFileSync(srcHtml, path.join(docsDir, "index.html"));

  const liveStore = new StateStore(config.runsDir);
  const dryRunsDir = path.join(config.rootDir, ".work", "dry-run", "runs");
  const useDry =
    liveStore.state.queueOrder.length === 0 &&
    fs.existsSync(path.join(dryRunsDir, "state.json"));
  const store = useDry ? new StateStore(dryRunsDir) : liveStore;
  const events = store.readEvents(160);
  const dryReport = path.join(path.dirname(dryRunsDir), "MORNING_REPORT.md");
  const reportPath = useDry && fs.existsSync(dryReport) ? dryReport : config.reportPath;
  const report = fs.existsSync(reportPath) ? fs.readFileSync(reportPath, "utf8") : "";

  const codeGraph = buildCodeGraph(config.targetRepoDir);
  const nodes: Array<{ id: string; label: string; kind: string; status?: string; blastRadius?: number }> = [];
  const edges: Array<{ from: string; to: string; label: string }> = [];
  const seen = new Set<string>();

  for (const f of codeGraph.files.slice(0, 28)) {
    const isTest = /(^|\/)(test|tests)\/|\.(test|spec)\./.test(f);
    if (!seen.has(f)) {
      seen.add(f);
      nodes.push({
        id: f,
        label: path.posix.basename(f),
        kind: isTest ? "test" : "file",
        blastRadius: (codeGraph.dependents[f] || []).length,
      });
    }
    for (const imp of codeGraph.imports[f] || []) {
      if (!seen.has(imp)) {
        seen.add(imp);
        nodes.push({
          id: imp,
          label: path.posix.basename(imp),
          kind: "file",
          blastRadius: (codeGraph.dependents[imp] || []).length,
        });
      }
      edges.push({ from: f, to: imp, label: "imports" });
    }
  }

  for (const rec of Object.values(store.state.issues).slice(0, 16)) {
    const ruleId = rec.issue.rule;
    if (!seen.has(ruleId)) {
      seen.add(ruleId);
      nodes.push({ id: ruleId, label: ruleId, kind: "rule", status: rec.step });
    }
    if (seen.has(rec.issue.file)) {
      edges.push({ from: ruleId, to: rec.issue.file, label: rec.step });
    }
  }

  let memoryCount = 0;
  let recentMemories: Array<{ id: string; tags: string[]; content: string; createdAt: string }> = [];
  const embedderEnabled = Boolean(config.geminiApiKey);
  try {
    const dbCandidates = [
      config.memoryDbPath,
      path.join(config.rootDir, ".work", "dry-run", "memory.db"),
    ];
    for (const dbPath of dbCandidates) {
      if (!fs.existsSync(dbPath)) continue;
      // Pass geminiApiKey: "" so static publishing never spends embedding credits
      const mem = await openNightshiftMemory({ ...config, geminiApiKey: "", memoryDbPath: dbPath });
      const all = await mem.listAll();
      await mem.close();
      if (all.length > 0) {
        memoryCount = all.length;
        recentMemories = all
          .slice(-12)
          .reverse()
          .map((r) => ({ id: r.id, tags: r.tags || [], content: r.content, createdAt: r.createdAt }));
        break;
      }
    }
  } catch {
    // non-fatal
  }

  const snapshot = {
    generatedAt: new Date().toISOString(),
    statePayload: {
      mode: "github-pages",
      crewRunning: false,
      projectKey: config.sonarProjectKey,
      sonarMode: "sonarcloud",
      embedderEnabled,
      memoryCount,
      recentMemories,
      codeFilesCount: codeGraph.files.length,
      state: store.state,
      events,
      report,
    },
    graphPayload: { nodes, edges },
  };

  fs.writeFileSync(path.join(dataDir, "snapshot.json"), JSON.stringify(snapshot, null, 2), "utf8");
  console.log(`Published docs/index.html and docs/data/snapshot.json (${nodes.length} graph nodes, ${events.length} events)`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
