import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getConfig } from "../config.js";
import { runNightshiftCrew } from "../crew.js";
import { openNightshiftMemory } from "../memory/store.js";
import { StateStore } from "../state/store.js";
import { buildUnifiedKnowledgeGraph } from "../ui/graphBuilder.js";
import type { SonarIssue } from "../types.js";

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Unified Knowledge Graph (real data only)", () => {
  it("builds real code, rule, and memory nodes/edges without inventing entities", async () => {
    const dir = makeTmp("ng-kg-");
    const targetDir = path.join(dir, "target");
    fs.mkdirSync(path.join(targetDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(targetDir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(targetDir, "src", "core.ts"), "export const a = 1;\n");
    fs.writeFileSync(
      path.join(targetDir, "src", "api.ts"),
      "import { a } from './core.js';\nexport const b = a + 1;\n"
    );
    fs.writeFileSync(
      path.join(targetDir, "tests", "api.test.ts"),
      "import { b } from '../src/api.js';\nconsole.log(b);\n"
    );

    const cfg = {
      ...getConfig(dir),
      rootDir: dir,
      targetRepoDir: targetDir,
      geminiApiKey: "",
      sonarToken: "",
      sonarProjectKey: "test-proj",
      memoryDbPath: path.join(dir, "memory.db"),
      runsDir: path.join(dir, "runs"),
      reportPath: path.join(dir, "MORNING_REPORT.md"),
    };

    const store = new StateStore(cfg.runsDir, { fresh: true, mode: "once" });
    const issue: SonarIssue = {
      key: "K-1",
      rule: "typescript:S1440",
      severity: "MAJOR",
      type: "CODE_SMELL",
      component: "test-proj:src/api.ts",
      file: "src/api.ts",
      line: 2,
      message: "Use ===",
    };
    store.upsertIssue(issue, "triaged");

    // First verify honest emptyReasons when memory DB doesn't exist yet
    const gEmpty = await buildUnifiedKnowledgeGraph(cfg, store.state, []);
    assert.equal(gEmpty.counts.files, 2);
    assert.equal(gEmpty.counts.tests, 1);
    assert.equal(gEmpty.counts.rules, 1);
    assert.equal(gEmpty.counts.memories, 0);
    assert.ok(gEmpty.emptyReasons.some((r) => r.includes("No Omega memory")));

    // Now write one real memory card and confirm it joins the graph
    const mem = await openNightshiftMemory(cfg);
    await mem.recordFixCard({
      issueKey: "K-1",
      rule: "typescript:S1440",
      file: "src/api.ts",
      line: 2,
      message: "Use ===",
      outcome: "fixed",
      summary: "Replaced ==",
    });
    await mem.close();

    const gFull = await buildUnifiedKnowledgeGraph(cfg, store.state, []);
    assert.equal(gFull.counts.memories, 1);
    assert.ok(gFull.edges.some((e) => e.relation === "VIOLATES" && e.from === "src/api.ts"));
    assert.ok(gFull.edges.some((e) => e.relation === "IMPORTS" && e.from === "src/api.ts"));
    assert.ok(gFull.edges.some((e) => e.relation === "TESTS" && e.from === "tests/api.test.ts"));
    assert.ok(gFull.edges.some((e) => e.relation === "RECORDED_FOR" && e.to === "src/api.ts"));
  });
});

describe("6-hour continuous shift abort & persistence", () => {
  it("stops cleanly via AbortSignal during a timed night shift and persists state", async () => {
    const dir = makeTmp("ng-night-");
    const targetDir = path.join(dir, "target");
    fs.mkdirSync(path.join(targetDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(targetDir, "src", "clean.ts"), "export const ok = true;\n");

    const cfg = {
      ...getConfig(dir),
      rootDir: dir,
      targetRepoDir: targetDir,
      geminiApiKey: "",
      sonarToken: "",
      sonarProjectKey: "night-test",
      memoryDbPath: path.join(dir, "memory.db"),
      runsDir: path.join(dir, "runs"),
      reportPath: path.join(dir, "MORNING_REPORT.md"),
      watchPollSec: 1,
    };

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 350);

    const store = await runNightshiftCrew(cfg, {
      mode: "night",
      minDurationMs: 60_000,
      maxDurationMs: 60_000,
      pollIntervalMs: 500,
      openPr: false,
      signal: ac.signal,
    });

    assert.equal(store.state.status, "stopped");
    assert.ok(store.state.stats.pollsCompleted >= 1);
    assert.ok(fs.existsSync(store.statePath));
    const events = store.readEvents(50);
    assert.ok(events.some((e) => e.event === "stop.requested"));
  });
});
