import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runNightshiftCrew } from "../crew.js";
import { sanitizeBranchName } from "../agents/fixer.js";
import { openNightshiftMemory } from "../memory/store.js";
import { scanLocalStaticIssues } from "../sources/sonarqube.js";
import { StateStore } from "../state/store.js";
import { ensureBranch } from "../tools/git.js";
import {
  commitAllSync,
  gitSync,
  initGitRepo,
  makeTempDir,
  makeTestConfig,
  writeFakeTirion,
  writeFiles,
} from "./helpers.js";

const FAKE_ENV_KEYS = [
  "FAKE_TIRION_LOG",
  "FAKE_TIRION_COUNTER",
  "FAKE_TIRION_DROP_FIRST",
  "FAKE_TIRION_ALWAYS_FAIL",
] as const;

function clearFakeEnv(): void {
  for (const key of FAKE_ENV_KEYS) delete process.env[key];
}

afterEach(() => {
  clearFakeEnv();
});

function makeE2ETarget(): string {
  const dir = makeTempDir("ng-e2e-target-");
  writeFiles(dir, {
    "package.json": JSON.stringify({
      name: "e2e-target",
      private: true,
      type: "module",
      scripts: { test: "node --test tests/calc.test.mjs tests/text.test.mjs" },
    }),
    "src/calc.mjs": "export function isEmpty(value) {\n  return value.length == 0;\n}\n",
    "src/text.mjs":
      'export function slug(input) {\n  return input.trim().toLowerCase().replace(/ /g, "-");\n}\n',
    "tests/calc.test.mjs": [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { isEmpty } from "../src/calc.mjs";',
      'test("isEmpty", () => {',
      '  assert.equal(isEmpty(""), true);',
      '  assert.equal(isEmpty("x"), false);',
      "});",
      "",
    ].join("\n"),
    "tests/text.test.mjs": [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { slug } from "../src/text.mjs";',
      'test("slug", () => {',
      '  assert.equal(slug("Hello World"), "hello-world");',
      "});",
      "",
    ].join("\n"),
  });
  initGitRepo(dir);
  commitAllSync(dir, "chore: seeded target");
  return dir;
}

function setup(prefix: string) {
  const root = makeTempDir(prefix);
  const target = makeE2ETarget();
  const fakeBin = writeFakeTirion(path.join(root, "fake-bin"));
  const logPath = path.join(root, "fake-tirion.log");
  process.env.FAKE_TIRION_LOG = logPath;
  process.env.FAKE_TIRION_COUNTER = path.join(root, "fake-tirion.counter");
  const cfg = makeTestConfig(root, target, {
    tirionBin: fakeBin,
    tirionPromptMode: "@path",
    maxRetries: 2,
    maxIssuesPerNight: 10,
    gatePollTimeoutSec: 5,
    gatePollIntervalSec: 0.1,
  });
  return { root, target, cfg, logPath };
}

function readFakeLog(logPath: string): Array<{ call: number; args: string[]; resume: string | null; promptFile: string | null }> {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function branches(target: string): string[] {
  return gitSync(target, ["branch", "--list", "nightshift/*"])
    .split(/\r?\n/)
    .map((s) => s.replace(/^[*+\s]+/, "").trim())
    .filter(Boolean);
}

describe("End-to-end crew loop (offline: local-static scanner + fake Tirion)", () => {
  it("fixes both seeded issues through all gates, survives a provider drop, and a fresh run archives state without repeating work", async () => {
    const { root, target, cfg, logPath } = setup("ng-e2e-");
    process.env.FAKE_TIRION_DROP_FIRST = "1";

    const seeded = scanLocalStaticIssues(target, cfg.sonarProjectKey);
    assert.equal(seeded.length, 2);

    const store = await runNightshiftCrew(cfg, { openPr: false, mode: "once" });
    const state = store.state;
    assert.equal(state.status, "completed");
    assert.equal(state.queueOrder.length, 2);

    for (const key of state.queueOrder) {
      const rec = state.issues[key];
      assert.equal(rec.step, "done", `${key} should be done`);
      assert.equal(rec.gateStatus, "OK");
      assert.equal(rec.testsSummary, "PASSED");
      assert.equal(rec.prSkipped, true);
      assert.match(rec.scanEvidence || "", /sonar|local-static/);
      assert.ok(rec.branch && rec.branch.startsWith("nightshift/"));
    }

    // Stats: gate started and ended RED on the base branch (PRs not merged);
    // both verified branches passed OK; exit 75 was retried transparently.
    assert.equal(state.stats.gateBefore, "ERROR");
    assert.equal(state.stats.gateAfter, "ERROR");
    assert.equal(state.stats.branchesGateOk, 2);
    assert.equal(state.stats.tirionRuns, 2);
    assert.equal(state.stats.tirionResumedSessions, 0);
    assert.equal(state.stats.providerDrops, 1);
    assert.equal(state.stats.totalTokens, 84);

    // Every issue walked the full state machine exactly once, in order.
    const events = store.readEvents(1000, state.runId);
    for (const key of state.queueOrder) {
      const seq = events.filter((e) => e.issueKey === key && e.step).map((e) => e.step);
      assert.deepEqual(seq, [
        "discovered",
        "triaged",
        "branch_created",
        "fix_attempted",
        "tests_passed",
        "scan_passed",
        "done",
      ]);
    }

    // Fake Tirion: 3 invocations = 1 provider drop + same-command retry + issue 2.
    const log = readFakeLog(logPath);
    assert.equal(log.length, 3);
    assert.deepEqual(log[0].args, log[1].args, "exit 75 must retry the exact same command");
    assert.ok(log.every((entry) => entry.args.includes("--prompt")));
    assert.ok(log.every((entry) => entry.args.includes("--format") && entry.args.includes("result-json")));
    assert.ok(log.every((entry) => entry.args.includes("fail-on-ask")));
    for (const entry of log) {
      assert.ok(entry.promptFile, "Tirion must receive the prompt via @file");
      assert.ok(fs.existsSync(entry.promptFile!), "prompt file must exist under runs/prompts");
      assert.ok(entry.promptFile!.startsWith(path.join(cfg.runsDir, "prompts")));
    }
    const tirionLogs = fs.readdirSync(path.join(cfg.runsDir, "tirion"));
    assert.equal(tirionLogs.length, 2, "one archived result-json per Fixer run");

    // Git: one branch per issue, one commit per branch, base branch untouched & clean.
    const branchList = branches(target);
    assert.equal(branchList.length, 2);
    for (const b of branchList) {
      const commits = gitSync(target, ["log", "--oneline", `main..${b}`]).split(/\r?\n/).filter(Boolean);
      assert.equal(commits.length, 1, `${b} must contain exactly one fix commit`);
    }
    assert.equal(gitSync(target, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert.equal(gitSync(target, ["status", "--porcelain"]), "");
    assert.equal(gitSync(target, ["diff", "main", "--", "src"]), "", "base branch must be unmodified");

    // Memory: one fixed card per issue, stored in the SQLite Omega store.
    const mem = await openNightshiftMemory(cfg);
    let cards;
    try {
      cards = await mem.listAll();
    } finally {
      await mem.close();
    }
    assert.equal(cards.length, 2);
    for (const card of cards) {
      assert.ok(card.tags?.includes("outcome:fixed"));
      assert.ok(card.tags?.includes("fix-attempt"));
      assert.ok(card.content.includes("Quality gate: OK"));
    }

    // Honest morning report on disk.
    const report = fs.readFileSync(cfg.reportPath, "utf8");
    assert.ok(fs.existsSync(path.join(cfg.runsDir, "MORNING_REPORT.md")));
    assert.match(report, /2 issues → 2 fixed → 0 skipped \(risky\) → 0 need you/);
    assert.match(report, /gate \(base branch\):\*\* ERROR → ERROR/);
    assert.match(report, /provider drop\(s\) \(exit 75, retried\)/);
    assert.match(report, /PR not opened/);

    // ---- Second night (fresh run): archive the old state, reuse memory, no re-fix ----
    const firstRunId = state.runId;
    const store2 = await runNightshiftCrew(cfg, { openPr: false, mode: "once" });
    const state2 = store2.state;
    assert.notEqual(state2.runId, firstRunId);
    assert.ok(state2.stats.startedAt >= state.stats.startedAt);
    const archiveDir = path.join(cfg.runsDir, "archive");
    assert.ok(fs.existsSync(path.join(archiveDir, `${firstRunId}.state.json`)));
    assert.ok(fs.existsSync(path.join(archiveDir, `${firstRunId}.MORNING_REPORT.md`)));
    assert.equal(state2.queueOrder.length, 2);
    for (const key of state2.queueOrder) {
      const rec = state2.issues[key];
      assert.equal(rec.step, "needs_human");
      assert.match(rec.lastError || "", /Already fixed in a prior run/);
    }
    assert.equal(state2.stats.tirionRuns, 0, "no tokens spent re-fixing an unmerged issue");
    assert.equal(readFakeLog(logPath).length, 3, "Tirion must not be invoked on night 2");
    assert.equal(branches(target).length, 2, "no duplicate branches");
    for (const b of branches(target)) {
      assert.equal(gitSync(target, ["log", "--oneline", `main..${b}`]).split(/\r?\n/).filter(Boolean).length, 1);
    }
    const mem2 = await openNightshiftMemory(cfg);
    try {
      assert.equal((await mem2.listAll()).length, 2, "memory DB survives across nights");
    } finally {
      await mem2.close();
    }
    assert.ok(root);
  });

  it("resumes at branch_created with a saved Tirion session id (uses --resume, no duplicate branch/commit)", async () => {
    const { target, cfg, logPath } = setup("ng-resume-");
    const issue = scanLocalStaticIssues(target, cfg.sonarProjectKey).find(
      (i) => i.rule === "typescript:S1440"
    )!;
    const branch = sanitizeBranchName(issue.key, issue.rule);

    // Simulate a crash right after the branch was created and before Tirion ran.
    const store = new StateStore(cfg.runsDir, { fresh: true, runId: "crash-run-1", mode: "once" });
    store.upsertIssue(issue);
    store.transition(issue.key, "scout", "triaged", { blastRadius: 0, relatedTests: [] });
    await ensureBranch(target, branch, "main");
    store.transition(issue.key, "fixer", "branch_created", {
      branch,
      tirionSessionId: "fake-sess-prev",
    });
    store.updateStats({ gateBefore: "ERROR" });
    store.setRunStatus("running", "fixer", issue.key);

    const resumed = await runNightshiftCrew(cfg, { resume: true, openPr: false });
    const rec = resumed.state.issues[issue.key];
    assert.equal(resumed.state.runId, "crash-run-1");
    assert.equal(rec.step, "done");
    assert.equal(rec.branch, branch);
    assert.equal(resumed.state.stats.resumedCount, 1);
    assert.equal(resumed.state.stats.tirionRuns, 1);
    assert.equal(resumed.state.stats.tirionResumedSessions, 1);
    assert.equal(resumed.state.stats.branchesGateOk, 1);
    assert.equal(resumed.state.stats.gateAfter, "ERROR");

    const log = readFakeLog(logPath);
    assert.equal(log.length, 1, "Tirion runs once on resume");
    assert.equal(log[0].resume, "fake-sess-prev");
    assert.ok(log[0].args.includes("--resume"));

    const events = resumed.readEvents(1000, "crash-run-1");
    assert.equal(events.filter((e) => e.event === "resumed" && e.issueKey === issue.key).length, 1);
    assert.equal(
      events.filter((e) => e.event === "step.branch_created" && e.issueKey === issue.key).length,
      1,
      "the branch must not be created twice"
    );
    assert.equal(
      gitSync(target, ["log", "--oneline", `main..${branch}`]).split(/\r?\n/).filter(Boolean).length,
      1
    );
    assert.equal(gitSync(target, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert.equal(gitSync(target, ["status", "--porcelain"]), "");

    const mem = await openNightshiftMemory(cfg);
    try {
      const cards = await mem.listAll();
      assert.equal(cards.length, 1);
      assert.ok(cards[0].tags?.includes("outcome:fixed"));
    } finally {
      await mem.close();
    }
  });

  it("resumes at fix_attempted straight into the Verifier without invoking Tirion again", async () => {
    const { target, cfg, logPath } = setup("ng-resume2-");
    const issue = scanLocalStaticIssues(target, cfg.sonarProjectKey).find(
      (i) => i.rule === "typescript:S1440"
    )!;
    const branch = sanitizeBranchName(issue.key, issue.rule);

    // Simulate a crash after Tirion edited the file but before Verifier committed/verified.
    const store = new StateStore(cfg.runsDir, { fresh: true, runId: "crash-run-2", mode: "once" });
    store.upsertIssue(issue);
    store.transition(issue.key, "scout", "triaged", { blastRadius: 0, relatedTests: [] });
    await ensureBranch(target, branch, "main");
    store.transition(issue.key, "fixer", "branch_created", { branch });
    const file = path.join(target, "src/calc.mjs");
    fs.writeFileSync(
      file,
      fs.readFileSync(file, "utf8").replace(" == ", " === "),
      "utf8"
    );
    store.transition(issue.key, "fixer", "fix_attempted", {
      branch,
      tirionSessionId: "fake-sess-prev",
    });
    store.updateStats({ gateBefore: "ERROR" });
    store.setRunStatus("running", "verifier", issue.key);

    const resumed = await runNightshiftCrew(cfg, { resume: true, openPr: false });
    const rec = resumed.state.issues[issue.key];
    assert.equal(rec.step, "done");
    assert.equal(resumed.state.stats.tirionRuns, 0, "Fixer step must not repeat");
    assert.equal(readFakeLog(logPath).length, 0, "Tirion must not be invoked after resume at fix_attempted");
    assert.equal(
      gitSync(target, ["log", "--oneline", `main..${branch}`]).split(/\r?\n/).filter(Boolean).length,
      1
    );
    const events = resumed.readEvents(1000, "crash-run-2");
    assert.ok(events.some((e) => e.event === "resumed" && e.step === "fix_attempted"));
    assert.ok(events.some((e) => e.event === "step.tests_passed" && e.issueKey === issue.key));
    assert.ok(events.some((e) => e.event === "step.scan_passed" && e.issueKey === issue.key));
    assert.ok(events.some((e) => e.event === "step.done" && e.issueKey === issue.key));
    assert.equal(gitSync(target, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert.equal(gitSync(target, ["status", "--porcelain"]), "");
  });

  it("stops at needs_human after MAX_FIX_RETRIES failed Tirion attempts, records failed cards, and cleans the repo", async () => {
    const { target, cfg, logPath } = setup("ng-fail-");
    process.env.FAKE_TIRION_ALWAYS_FAIL = "1";

    const store = await runNightshiftCrew(cfg, { openPr: false, mode: "once" });
    const state = store.state;
    assert.equal(state.queueOrder.length, 2);
    for (const key of state.queueOrder) {
      const rec = state.issues[key];
      assert.equal(rec.step, "needs_human");
      assert.equal(rec.retries, 3, "initial attempt + 2 retries");
      assert.match(rec.lastError || "", /Tirion failed \(exit 1\)/);
      assert.equal(rec.gateStatus, undefined);
    }
    assert.equal(state.stats.tirionRuns, 6);
    assert.equal(state.stats.branchesGateOk, 0);
    assert.equal(state.stats.gateAfter, "ERROR", "base gate still measured honestly");
    assert.equal(readFakeLog(logPath).length, 6);
    // Retries after the first attempt resume the Tirion session.
    const log = readFakeLog(logPath);
    assert.equal(log[0].resume, null);
    assert.ok(log[1].resume && log[1].args.includes("--resume"));

    // Abandoned branches have no commits and the sandbox is back on a clean main.
    for (const b of branches(target)) {
      assert.equal(gitSync(target, ["log", "--oneline", `main..${b}`]), "");
    }
    assert.equal(gitSync(target, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert.equal(gitSync(target, ["status", "--porcelain"]), "");

    const mem = await openNightshiftMemory(cfg);
    try {
      const cards = await mem.listAll();
      assert.equal(cards.length, 2);
      assert.ok(cards.every((c) => c.tags?.includes("outcome:failed")));
    } finally {
      await mem.close();
    }

    const report = fs.readFileSync(cfg.reportPath, "utf8");
    assert.match(report, /0 fixed → 0 skipped \(risky\) → 2 need you/);
    assert.match(report, /## Needs you/);
    assert.match(report, /Tirion failed \(exit 1\)/);
  });
});
