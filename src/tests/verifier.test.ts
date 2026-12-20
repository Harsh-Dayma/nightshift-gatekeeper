import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runVerifier } from "../agents/verifier.js";
import { runChroniclerForIssue } from "../agents/chronicler.js";
import { openNightshiftMemory } from "../memory/store.js";
import type { QualityGateStatus, ScanOutcome, SonarClient } from "../sources/sonarqube.js";
import { StateStore } from "../state/store.js";
import type { IssueRecord, SonarIssue } from "../types.js";
import { gitSync, makePassingTarget, makeTempDir, makeTestConfig, writeFiles } from "./helpers.js";

interface Harness {
  root: string;
  target: string;
  runsDir: string;
  store: StateStore;
  issue: SonarIssue;
  rec: IssueRecord;
  memory: Awaited<ReturnType<typeof openNightshiftMemory>>;
  close: () => Promise<void>;
}

async function makeHarness(opts: { testCommand?: string; retries?: number } = {}): Promise<Harness> {
  const root = makeTempDir("ng-ver-");
  const target = opts.testCommand
    ? (() => {
        const dir = makeTempDir("ng-ver-target-");
        writeFiles(dir, {
          "package.json": JSON.stringify({
            name: "ng-ver-target",
            private: true,
            scripts: { test: opts.testCommand },
          }),
          "src/a.ts": "export const a = 1;\n",
        });
        gitSync(dir, ["init", "-b", "main"]);
        gitSync(dir, ["config", "user.email", "test@example.com"]);
        gitSync(dir, ["config", "user.name", "Test"]);
        gitSync(dir, ["config", "commit.gpgsign", "false"]);
        gitSync(dir, ["add", "-A"]);
        gitSync(dir, ["commit", "-m", "chore: initial"]);
        return dir;
      })()
    : makePassingTarget();

  // A fix candidate left uncommitted on the issue branch (Verifier commits it).
  gitSync(target, ["checkout", "-b", "nightshift/test-branch"]);
  fs.writeFileSync(path.join(target, "src/a.ts"), "export const a = 2;\n", "utf8");

  const cfg = makeTestConfig(root, target, { maxRetries: 2 });
  const store = new StateStore(cfg.runsDir, { fresh: true, runId: "verify-test", mode: "once" });
  const issue: SonarIssue = {
    key: "AZ-V1",
    rule: "typescript:S1440",
    severity: "MAJOR",
    type: "CODE_SMELL",
    component: "nightshift-target:src/a.ts",
    file: "src/a.ts",
    line: 10,
    message: "Use === instead of ==",
  };
  store.upsertIssue(issue);
  store.transition(issue.key, "scout", "triaged");
  store.transition(issue.key, "fixer", "branch_created", { branch: "nightshift/test-branch" });
  const rec = store.transition(issue.key, "fixer", "fix_attempted", {
    tirionSessionId: "sess-1",
  });
  rec.retries = opts.retries ?? 0;
  const memory = await openNightshiftMemory(cfg);
  return {
    root,
    target,
    runsDir: cfg.runsDir,
    store,
    issue,
    rec,
    memory,
    close: async () => {
      await memory.close();
    },
  };
}

function makeSonar(partial: Partial<SonarClient> = {}): SonarClient {
  return {
    mode: "local-static",
    listIssues: async () => [],
    getIssue: async () => null,
    findMatchingIssues: async () => [],
    getQualityGateStatus: async () => "OK",
    runAnalysis: async ({ branch }): Promise<ScanOutcome> => ({
      ok: true,
      mode: "local-static",
      exitCode: 0,
      summary: `fake scan on ${branch}`,
    }),
    ...partial,
  };
}

describe("Verifier: all four gates must pass", () => {
  it("blocks on a branch quality gate ERROR (never weakened) and writes a failed memory card", async () => {
    const h = await makeHarness();
    try {
      const cfg = makeTestConfig(h.root, h.target);
      let issueGoneChecked = false;
      const sonar = makeSonar({
        getQualityGateStatus: async () => "ERROR",
        getIssue: async () => {
          issueGoneChecked = true;
          return null;
        },
      });
      const out = await runVerifier(h.rec, cfg, sonar, h.store, h.memory, "minimal diff");
      assert.equal(out.passed, false);
      assert.equal(out.gateStatus, "ERROR");
      assert.equal(h.rec.step, "fix_failed");
      assert.equal(h.rec.retries, 1);
      assert.equal(h.rec.gateStatus, "ERROR");
      assert.match(h.rec.lastError || "", /Quality gate is ERROR on branch nightshift\/test-branch/);
      // Gate 4 must not be reported as passing once gate 3 failed.
      assert.equal(issueGoneChecked, false);
      // The verified change was committed on the branch before scanning.
      assert.match(gitSync(h.target, ["log", "-1", "--format=%s"]), /^fix\(typescript:S1440\):/);
      assert.equal(gitSync(h.target, ["status", "--porcelain"]), "");
      // Base-branch gate stat is not overwritten by a branch result.
      assert.equal(h.store.state.stats.gateAfter, "UNKNOWN");
      assert.equal(h.store.state.stats.branchesGateOk, 0);
      // Memory remembers the failed attempt.
      const cards = await h.memory.listAll();
      assert.equal(cards.length, 1);
      assert.ok(cards[0].tags?.includes("outcome:failed"));
      assert.ok(cards[0].content.includes("Quality gate: ERROR"));
    } finally {
      await h.close();
    }
  });

  it("polls NONE until the gate is decided, then passes when the issue is gone", async () => {
    const h = await makeHarness();
    try {
      const cfg = makeTestConfig(h.root, h.target, {
        gatePollIntervalSec: 0.01,
        gatePollTimeoutSec: 3,
      });
      const statuses: QualityGateStatus[] = ["NONE", "UNKNOWN", "OK"];
      let polls = 0;
      let scanCalls = 0;
      const sonar = makeSonar({
        runAnalysis: async ({ branch }) => {
          scanCalls += 1;
          return { ok: true, mode: "local-static", exitCode: 0, summary: `scan ${branch}` };
        },
        getQualityGateStatus: async () => statuses[Math.min(polls++, statuses.length - 1)],
        getIssue: async () => null,
        findMatchingIssues: async () => [],
      });
      const out = await runVerifier(h.rec, cfg, sonar, h.store, h.memory, "minimal diff");
      assert.equal(out.passed, true);
      assert.equal(out.gateStatus, "OK");
      assert.equal(polls, 3);
      assert.equal(scanCalls, 1);
      assert.equal(h.rec.step, "scan_passed");
      assert.equal(h.rec.gateStatus, "OK");
      assert.equal(h.rec.testsSummary, "PASSED");
      assert.equal(h.store.state.stats.branchesGateOk, 1);
      const events = h.store.readEvents(100, "verify-test").map((e) => e.event);
      assert.ok(events.includes("gate.tests"));
      assert.ok(events.includes("change.committed"));
      assert.ok(events.includes("scan.triggered"));
      assert.ok(events.includes("gate.quality"));
      assert.ok(events.includes("gate.issue_gone"));
    } finally {
      await h.close();
    }
  });

  it("fails gate 4 when the same rule is still present at the SAME line (re-keyed issue)", async () => {
    const h = await makeHarness();
    try {
      const cfg = makeTestConfig(h.root, h.target);
      const sonar = makeSonar({
        getIssue: async () => null,
        findMatchingIssues: async () => [{ ...h.issue, key: "AZ-REMINTED", line: h.issue.line }],
      });
      const out = await runVerifier(h.rec, cfg, sonar, h.store, h.memory, "minimal diff");
      assert.equal(out.passed, false);
      assert.equal(h.rec.step, "fix_failed");
      assert.match(h.rec.lastError || "", /still present on branch nightshift\/test-branch/);
    } finally {
      await h.close();
    }
  });

  it("does NOT fail gate 4 for a sibling issue at a different line of the same file", async () => {
    const h = await makeHarness();
    try {
      const cfg = makeTestConfig(h.root, h.target);
      const sonar = makeSonar({
        getIssue: async () => null,
        findMatchingIssues: async () => [{ ...h.issue, key: "AZ-SIBLING", line: h.issue.line + 5 }],
      });
      const out = await runVerifier(h.rec, cfg, sonar, h.store, h.memory, "minimal diff");
      assert.equal(out.passed, true);
      assert.equal(h.rec.step, "scan_passed");
    } finally {
      await h.close();
    }
  });

  it("sends the issue to needs_human when retries are exhausted", async () => {
    const h = await makeHarness({ retries: 2 });
    try {
      const cfg = makeTestConfig(h.root, h.target, { maxRetries: 2 });
      const sonar = makeSonar({ getQualityGateStatus: async () => "ERROR" });
      const out = await runVerifier(h.rec, cfg, sonar, h.store, h.memory, "minimal diff");
      assert.equal(out.passed, false);
      assert.equal(h.rec.step, "needs_human");
      assert.equal(h.rec.retries, 3);
    } finally {
      await h.close();
    }
  });

  it("fails gate 1 without scanning when npm test is red", async () => {
    const h = await makeHarness({ testCommand: 'node -e "process.exit(1)"' });
    try {
      const cfg = makeTestConfig(h.root, h.target, { maxRetries: 2 });
      let scanCalls = 0;
      const sonar = makeSonar({
        runAnalysis: async () => {
          scanCalls += 1;
          return { ok: true, mode: "local-static", exitCode: 0, summary: "should not run" };
        },
      });
      const out = await runVerifier(h.rec, cfg, sonar, h.store, h.memory, "minimal diff");
      assert.equal(out.passed, false);
      assert.equal(scanCalls, 0);
      assert.equal(h.rec.step, "fix_failed");
      assert.equal(h.rec.testsSummary, "FAILED");
      assert.equal(h.rec.gateStatus, "NOT_CHECKED");
      // Nothing was committed when tests failed.
      assert.equal(gitSync(h.target, ["status", "--porcelain"]), "M src/a.ts");
    } finally {
      await h.close();
    }
  });

  it("Chronicler refuses to open a PR unless scan_passed with gate OK", async () => {
    const h = await makeHarness();
    try {
      const cfg = makeTestConfig(h.root, h.target);
      h.store.transition(h.issue.key, "verifier", "tests_passed", { testsSummary: "PASSED" });
      h.store.transition(h.issue.key, "verifier", "scan_passed", {
        testsSummary: "PASSED",
        gateStatus: "ERROR",
      });
      await runChroniclerForIssue(
        h.rec,
        cfg,
        h.store,
        h.memory,
        { testsSummary: "PASSED", gateStatus: "ERROR", summary: "x" },
        { openPr: true }
      );
      assert.equal(h.rec.step, "needs_human");
      assert.match(h.rec.lastError || "", /Refusing to open a PR/);
      assert.equal(h.rec.prNumber, undefined);
    } finally {
      await h.close();
    }
  });
});
