import fs from "node:fs";
import path from "node:path";
import { getConfig } from "../config.js";
import { openNightshiftMemory } from "../memory/store.js";
import { createSonarClient } from "../sources/sonarqube.js";
import { StateStore } from "../state/store.js";
import { buildUnifiedKnowledgeGraph } from "./graphBuilder.js";

async function main(): Promise<void> {
  const cwd = process.cwd();
  const config = getConfig(cwd);
  const docsDir = path.join(cwd, "docs");
  const dataDir = path.join(docsDir, "data");
  const vendorDir = path.join(docsDir, "vendor");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(vendorDir, { recursive: true });

  const srcHtml = path.join(cwd, "src", "ui", "public", "index.html");
  fs.copyFileSync(srcHtml, path.join(docsDir, "index.html"));

  const cytoSrc = path.join(cwd, "node_modules", "cytoscape", "dist", "cytoscape.min.js");
  if (fs.existsSync(cytoSrc)) {
    fs.copyFileSync(cytoSrc, path.join(vendorDir, "cytoscape.min.js"));
  }

  // Real state from runs/ only (never disguise dry-run artifacts as a completed 6h shift)
  const liveStore = new StateStore(config.runsDir);
  const hasLiveRun =
    fs.existsSync(liveStore.statePath) && liveStore.state.queueOrder.length > 0;
  const events = hasLiveRun ? liveStore.readEvents(250, liveStore.state.runId) : [];
  const report = fs.existsSync(config.reportPath)
    ? fs.readFileSync(config.reportPath, "utf8")
    : "";

  const sonar = createSonarClient(config);
  let backlogIssues: Awaited<ReturnType<typeof sonar.listIssues>> = [];
  let gate: Awaited<ReturnType<typeof sonar.getQualityGateStatus>> = "UNKNOWN";
  try {
    [gate, backlogIssues] = await Promise.all([
      sonar.getQualityGateStatus(),
      sonar.listIssues(),
    ]);
  } catch {
    // non-fatal during offline publish
  }

  const graphPayload = await buildUnifiedKnowledgeGraph(
    config,
    liveStore.state,
    backlogIssues
  );

  let memoryCount = 0;
  let recentMemories: Array<{ id: string; tags: string[]; content: string; createdAt: string }> = [];
  if (fs.existsSync(config.memoryDbPath)) {
    try {
      const mem = await openNightshiftMemory({ ...config, geminiApiKey: "" });
      const all = await mem.listAll();
      memoryCount = all.length;
      recentMemories = all
        .slice(-12)
        .reverse()
        .map((r) => ({
          id: r.id,
          tags: r.tags || [],
          content: r.content,
          createdAt: r.createdAt,
        }));
      await mem.close();
    } catch {
      // non-fatal
    }
  }

  const snapshot = {
    generatedAt: new Date().toISOString(),
    projectKey: config.sonarProjectKey,
    sonarOrg: config.sonarOrg,
    gate,
    hasLiveRun,
    backlogIssues,
    state: liveStore.state,
    events,
    report,
    memoryCount,
    recentMemories,
    graphPayload,
  };

  fs.writeFileSync(path.join(dataDir, "snapshot.json"), JSON.stringify(snapshot, null, 2), "utf8");
  console.log(
    `Published docs/index.html + docs/data/snapshot.json (${graphPayload.nodes.length} real graph nodes, ${backlogIssues.length} SonarCloud issues, hasLiveRun=${hasLiveRun})`
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
