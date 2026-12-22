import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getConfig } from "../config.js";
import { runNightshiftCrew } from "../crew.js";
import { openNightshiftMemory } from "../memory/store.js";
import { scanLocalStaticIssues } from "../sources/sonarqube.js";
import { StateStore } from "../state/store.js";
import { buildUnifiedKnowledgeGraph } from "../ui/graphBuilder.js";
import { checkSystemHealth } from "../ui/health.js";
import { startUiServer } from "../ui/server.js";
import {
  ensureTargetRepoCloned,
  normalizeGitUrl,
  runTargetCoverage,
  runTargetTests,
} from "../tools/git.js";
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

describe("Mission Control UI server & cross-project isolation", () => {
  it("serves state/graph/health/config and isolates stale runs when switching projectKey", async () => {
    const dir = makeTmp("ng-ui-");
    const targetDir = path.join(dir, "target");
    fs.mkdirSync(path.join(targetDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(targetDir, "src", "app.ts"), "export const x = 1;\n");
    fs.writeFileSync(
      path.join(targetDir, "package.json"),
      JSON.stringify({ name: "t", private: true, scripts: { test: "node -e \"process.exit(0)\"" } })
    );

    const cfg = {
      ...getConfig(dir),
      rootDir: dir,
      targetRepoDir: targetDir,
      targetRepoUrl: "https://github.com/acme/demo-repo.git",
      geminiApiKey: "",
      sonarToken: "",
      sonarProjectKey: "proj-a",
      memoryDbPath: path.join(dir, "memory.db"),
      runsDir: path.join(dir, "runs"),
      reportPath: path.join(dir, "MORNING_REPORT.md"),
      uiPort: 0,
    };

    const store = new StateStore(cfg.runsDir, { fresh: true, mode: "once" });
    store.upsertIssue(
      {
        key: "A-1",
        rule: "typescript:S1440",
        severity: "MAJOR",
        type: "CODE_SMELL",
        component: "proj-a:src/app.ts",
        file: "src/app.ts",
        line: 1,
        message: "msg",
      },
      "done"
    );
    fs.writeFileSync(cfg.reportPath, "# Old Report\n", "utf8");

    const savedEnv = { ...process.env };
    const server = startUiServer(cfg);
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once("listening", () => resolve());
    });

    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const base = `http://127.0.0.1:${port}`;

      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(await htmlRes.text(), /Nightshift Gatekeeper/);

      const health = await checkSystemHealth(cfg);
      assert.equal(health.targetRepo.ok, true);

      const stRes = await fetch(`${base}/api/state`);
      assert.equal(stRes.status, 200);
      const stBody = (await stRes.json()) as {
        hasLiveRun: boolean;
        targetRepoSlug: string;
        state: { queueOrder: string[] };
      };
      assert.equal(stBody.hasLiveRun, true);
      assert.equal(stBody.targetRepoSlug, "acme/demo-repo");
      assert.deepEqual(stBody.state.queueOrder, ["A-1"]);

      const graphRes = await fetch(`${base}/api/graph`);
      assert.equal(graphRes.status, 200);

      const cfgRes = await fetch(`${base}/api/config`);
      assert.equal(cfgRes.status, 200);

      // Switching to another project archives the old state and clears stale report/queue.
      const postRes = await fetch(`${base}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sonarProjectKey: "proj-b",
          targetRepoUrl: "https://github.com/other/repo-b.git",
        }),
      });
      assert.equal(postRes.status, 200);

      const stAfter = (await (await fetch(`${base}/api/state`)).json()) as {
        hasLiveRun: boolean;
        projectKey: string;
        targetRepoSlug: string;
        report: string;
      };
      assert.equal(stAfter.projectKey, "proj-b");
      assert.equal(stAfter.targetRepoSlug, "other/repo-b");
      assert.equal(stAfter.hasLiveRun, false);
      assert.equal(stAfter.report, "");

      const crashRes = await fetch(`${base}/api/crash`, { method: "POST" });
      assert.equal(crashRes.status, 200);
      const stopRes = await fetch(`${base}/api/stop`, { method: "POST" });
      assert.equal(stopRes.status, 200);

      assert.equal((await fetch(`${base}/api/health`)).status, 200);
      assert.equal((await fetch(`${base}/vendor/cytoscape.min.js`)).status, 404);
      assert.equal((await fetch(`${base}/nope`)).status, 404);
      assert.equal((await fetch(`${base}/api/graph/expand`)).status, 400);
      assert.equal((await fetch(`${base}/api/graph/expand?q=S1440`)).status, 200);
      assert.equal((await fetch(`${base}/api/memory/ask`)).status, 400);

      const mem = await openNightshiftMemory(cfg);
      await mem.recordFixCard({
        issueKey: "A-1",
        rule: "typescript:S1440",
        file: "src/app.ts",
        line: 1,
        message: "msg",
        outcome: "fixed",
        summary: "fixed",
      });
      await mem.close();

      assert.equal((await fetch(`${base}/api/graph/expand?q=S1440`)).status, 200);
      assert.equal((await fetch(`${base}/api/memory/ask?q=S1440`)).status, 200);

      const dryRes = await fetch(`${base}/api/run?dryRun=true`, { method: "POST" });
      assert.equal(dryRes.status, 202);
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 150));
        const s = (await (await fetch(`${base}/api/state`)).json()) as {
          crewRunning: boolean;
          dryRunPlan: unknown;
        };
        if (!s.crewRunning && s.dryRunPlan) break;
      }

      // Exercise custom test command, coverage skip, and auto-clone error handling
      assert.equal((await runTargetTests(targetDir, 'node -e "process.exit(0)"')).ok, true);
      assert.equal((await runTargetCoverage(targetDir)).ok, true);
      assert.equal((await ensureTargetRepoCloned(path.join(dir, "missing"), "")).ok, false);

      // Verify SonarHostUrl validation & clearSonarToken flag in POST /api/config
      const badHostRes = await fetch(`${base}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sonarHostUrl: "ftp://invalid.example.com" }),
      });
      assert.equal(badHostRes.status, 400);

      const tokSet = await fetch(`${base}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sonarToken: "dummy-tok-123" }),
      });
      assert.equal(tokSet.status, 200);
      assert.equal(((await (await fetch(`${base}/api/config`)).json()) as { hasSonarToken: boolean }).hasSonarToken, true);

      const tokClear = await fetch(`${base}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearSonarToken: true }),
      });
      assert.equal(tokClear.status, 200);
      assert.equal(((await (await fetch(`${base}/api/config`)).json()) as { hasSonarToken: boolean }).hasSonarToken, false);
    } finally {
      server.close();
      for (const k of Object.keys(process.env)) {
        if (!(k in savedEnv)) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  });

  it("auto-clones a user repository via Configure APIs, detects origin mismatches, and scans root-level TS repos", async () => {
    const dir = makeTmp("ng-onboard-");
    const seedDir = path.join(dir, "seed-repo");
    fs.mkdirSync(seedDir, { recursive: true });
    fs.writeFileSync(
      path.join(seedDir, "app.ts"),
      "export function eq(x: number) { return x == 1; }\n",
      "utf8"
    );
    execFileSync("git", ["init"], { cwd: seedDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: seedDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: seedDir, stdio: "ignore" });
    execFileSync("git", ["add", "-A"], { cwd: seedDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: seedDir, stdio: "ignore" });

    // Root-level repo without src/ should still scan cleanly in local-static mode
    const rootIssues = scanLocalStaticIssues(seedDir, "root-proj");
    assert.ok(rootIssues.some((i) => i.rule === "typescript:S1440" && i.file === "app.ts"));

    // Auto-clone fresh target repo cleanly
    const clonedDir = path.join(dir, "cloned-repo");
    const cloneRes = await ensureTargetRepoCloned(clonedDir, seedDir);
    assert.equal(cloneRes.ok, true);
    assert.ok(fs.existsSync(path.join(clonedDir, "app.ts")));

    // Origin mismatch should fail explicitly instead of running on wrong repo
    assert.equal(
      normalizeGitUrl("git@github.com:AcMe/My-Repo.git"),
      normalizeGitUrl("https://github.com/acme/my-repo/")
    );
    const mismatchRes = await ensureTargetRepoCloned(clonedDir, "https://github.com/someone/different.git");
    assert.equal(mismatchRes.ok, false);
    assert.match(mismatchRes.stderr, /already cloned from/i);

    const cfg = {
      ...getConfig(dir),
      rootDir: dir,
      targetRepoDir: clonedDir,
      targetRepoUrl: "https://github.com/someone/different.git",
      sonarToken: "",
      sonarProjectKey: "root-proj",
      geminiApiKey: "",
      memoryDbPath: path.join(dir, "mem.db"),
      runsDir: path.join(dir, "runs"),
      reportPath: path.join(dir, "MORNING_REPORT.md"),
    };
    const health = await checkSystemHealth(cfg);
    assert.equal(health.targetRepo.ok, false);
    assert.match(health.targetRepo.detail, /not https:\/\/github\.com\/someone\/different\.git/i);

    // Clone failure stops crew cleanly with repo.clone_failed event
    const failedCrewStore = await runNightshiftCrew(
      { ...cfg, targetRepoDir: path.join(dir, "never-cloned"), targetRepoUrl: "" },
      { dryRun: true, mode: "once" }
    );
    assert.equal(failedCrewStore.state.status, "stopped");
    assert.match(failedCrewStore.state.stats.lastError || "", /TARGET_REPO_URL is not set/i);
  });
});
