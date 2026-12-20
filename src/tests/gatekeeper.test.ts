import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../state/store.js";
import { isRiskyIssue } from "../agents/scout.js";
import { buildNightshiftOntology } from "../memory/ontology.js";
import { openNightshiftMemory } from "../memory/store.js";
import { buildCodeGraph, getBlastRadius } from "../memory/codegraph.js";
import { getConfig } from "../config.js";
import { buildOmegaCrewApp } from "../crew.js";
import type { SonarIssue } from "../types.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("StateStore & pull-the-plug resume", () => {
  it("persists checkpoints and resumes mid-issue without repeating terminal steps", () => {
    const dir = makeTempDir("ng-state-");
    const store1 = new StateStore(dir, { runId: "test-run-1", fresh: true });

    const doneIssue: SonarIssue = {
      key: "AZ-1",
      rule: "typescript:S1440",
      severity: "MAJOR",
      type: "CODE_SMELL",
      component: "target:src/a.ts",
      file: "src/a.ts",
      line: 10,
      message: "Use ===",
    };
    const midIssue: SonarIssue = {
      key: "AZ-2",
      rule: "typescript:S2486",
      severity: "MINOR",
      type: "CODE_SMELL",
      component: "target:src/b.ts",
      file: "src/b.ts",
      line: 22,
      message: "Empty catch",
    };

    store1.upsertIssue(doneIssue, "discovered");
    store1.transition("AZ-1", "scout", "triaged");
    store1.transition("AZ-1", "chronicler", "done", { prNumber: 7 });

    store1.upsertIssue(midIssue, "discovered");
    store1.transition("AZ-2", "scout", "triaged");
    store1.transition("AZ-2", "fixer", "branch_created", { branch: "nightshift/az-2" });
    store1.transition("AZ-2", "fixer", "fix_attempted", { tirionSessionId: "sess-xyz" });

    // Simulate process kill & restart
    const store2 = new StateStore(dir);
    const resumable = store2.recordResume();

    assert.equal(resumable.length, 1);
    assert.equal(resumable[0].issue.key, "AZ-2");
    assert.equal(resumable[0].step, "fix_attempted");
    assert.equal(resumable[0].tirionSessionId, "sess-xyz");
    assert.equal(store2.state.stats.resumedCount, 1);

    const events = store2.readEvents(50);
    assert.ok(events.some((e) => e.event === "resumed" && e.issueKey === "AZ-2"));
  });
});

describe("Scout risky filtering", () => {
  it("skips security hotspots and auth/crypto paths", () => {
    const hotspot: SonarIssue = {
      key: "AZ-9",
      rule: "typescript:S4790",
      severity: "CRITICAL",
      type: "SECURITY_HOTSPOT",
      component: "target:src/utils.ts",
      file: "src/utils.ts",
      line: 5,
      message: "Weak hash",
    };
    const authFile: SonarIssue = {
      key: "AZ-10",
      rule: "typescript:S1440",
      severity: "MAJOR",
      type: "CODE_SMELL",
      component: "target:src/auth/session.ts",
      file: "src/auth/session.ts",
      line: 12,
      message: "Use ===",
    };
    const safeIssue: SonarIssue = {
      key: "AZ-11",
      rule: "typescript:S1440",
      severity: "MAJOR",
      type: "CODE_SMELL",
      component: "target:src/orders/calc.ts",
      file: "src/orders/calc.ts",
      line: 15,
      message: "Use ===",
    };

    assert.ok(isRiskyIssue(hotspot));
    assert.ok(isRiskyIssue(authFile));
    assert.equal(isRiskyIssue(safeIssue), null);
  });
});

describe("Omega Memory, Ontology, CodeGraph & Crew", () => {
  it("compiles ontology, stores fix cards, recalls fixes, and builds Omega crew", async () => {
    const dir = makeTempDir("ng-mem-");
    const ontology = buildNightshiftOntology();
    assert.equal(ontology.id, "nightshift-gatekeeper");

    const cfg = {
      ...getConfig(dir),
      geminiApiKey: "",
      memoryDbPath: path.join(dir, "nightshift.db"),
      runsDir: path.join(dir, "runs"),
      reportPath: path.join(dir, "MORNING_REPORT.md"),
    };

    const mem = await openNightshiftMemory(cfg);
    try {
      await mem.recordFixCard({
        issueKey: "AZ-100",
        rule: "typescript:S1440",
        file: "src/orders/calc.ts",
        line: 14,
        message: "Use === instead of ==",
        outcome: "fixed",
        summary: "Replaced == with === in calculateTotal",
        testsSummary: "12 passed, 0 failed",
        gateStatus: "OK",
        prNumber: 4,
      });

      await mem.recordFixCard({
        issueKey: "AZ-101",
        rule: "typescript:S2486",
        file: "src/orders/repo.ts",
        line: 30,
        message: "Empty catch block",
        outcome: "failed",
        summary: "Attempted logging",
        error: "Test timeout",
      });

      const similar = await mem.recallSimilarFixes("S1440 orders calc ===", 3);
      assert.ok(similar.length >= 1);
      assert.ok(similar[0].record.content.includes("typescript:S1440"));

      const fails = await mem.countPriorFailures("typescript:S2486", "src/orders/repo.ts");
      assert.equal(fails, 1);

      const expanded = await mem.expandGraph("src/orders/calc.ts");
      assert.ok(Array.isArray(expanded.entities));

      const store = new StateStore(cfg.runsDir);
      const app = buildOmegaCrewApp(cfg, store, mem);
      assert.ok(app);
    } finally {
      await mem.close();
    }
  });

  it("computes deterministic import blast radius", () => {
    const dir = makeTempDir("ng-cg-");
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/core.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(dir, "src/service.ts"), "import { x } from './core.js';\nexport const y = x + 1;\n");
    fs.writeFileSync(path.join(dir, "src/routes.ts"), "import { y } from './service.js';\nexport const z = y;\n");

    const cg = buildCodeGraph(dir);
    assert.equal(getBlastRadius(cg, "src/core.ts"), 2);
    assert.equal(getBlastRadius(cg, "src/service.ts"), 1);
    assert.equal(getBlastRadius(cg, "src/routes.ts"), 0);
  });
});
