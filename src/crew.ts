import { agent, createOmega, tool } from "@future-agi/omega-sdk";
import { withDryRunPaths, type NightshiftConfig } from "./config.js";
import { openNightshiftMemory, type NightshiftMemory } from "./memory/store.js";
import { createSonarClient } from "./sources/sonarqube.js";
import { StateStore } from "./state/store.js";
import { runScout } from "./agents/scout.js";
import { runFixer } from "./agents/fixer.js";
import { runVerifier } from "./agents/verifier.js";
import {
  runChroniclerForIssue,
  writeAndNotifyMorningReport,
} from "./agents/chronicler.js";
import { ensureTargetRepoCloned, resetToBase } from "./tools/git.js";

export interface CrewRunOptions {
  resume?: boolean;
  /** Plan mode: triage + rank the queue in `.work/dry-run/`, never edit or invoke Tirion. */
  dryRun?: boolean;
  openPr?: boolean;
  mode?: "once" | "night";
  /** Minimum shift length; a timed shift polls for new work until this much time passed. */
  minDurationMs?: number;
  /** Hard cap; defaults to minDurationMs. */
  maxDurationMs?: number;
  pollIntervalMs?: number;
  /** Optional AbortSignal for stopping a background shift from the UI server. */
  signal?: AbortSignal;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function queueCounts(store: StateStore) {
  const all = store.state.queueOrder.map((k) => store.state.issues[k]).filter(Boolean);
  return {
    total: all.length,
    done: all.filter((r) => r.step === "done").length,
    skipped: all.filter((r) => r.step === "skipped").length,
    needsHuman: all.filter((r) => r.step === "needs_human").length,
    pending: all.filter((r) => !store.isTerminal(r.step)).length,
  };
}

/**
 * Registers the 4-agent Gatekeeper crew on Omega (`createOmega` + `agent` + `tool`)
 * with shared workspace memory enabled. Orchestration is deterministic and runs
 * with Omega's keyless `echo` provider — no LLM tokens are spent on agent chatter.
 */
export function buildOmegaCrewApp(
  config: NightshiftConfig,
  store: StateStore,
  memory: NightshiftMemory
) {
  const sonar = createSonarClient(config);

  const listQueueTool = tool({
    name: "list_sonar_queue",
    description: "Fetch unresolved SonarQube issues and current quality gate status.",
    inputSchema: { type: "object", properties: {} },
    execute: async () => {
      const issues = await sonar.listIssues();
      const gate = await sonar.getQualityGateStatus();
      return { gate, count: issues.length, issues: issues.slice(0, 20) as unknown as never };
    },
  });

  const recallMemoryTool = tool({
    name: "recall_past_fixes",
    description: "Search Omega vector + graph memory for similar past SonarQube fixes.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
    execute: async (input: { query: string }) => {
      const hits = await memory.recallSimilarFixes(input.query, 3);
      return {
        hits: hits.map((h) => ({ score: h.score, content: h.record.content })),
      };
    },
  });

  const statusTool = tool({
    name: "read_gatekeeper_state",
    description: "Read current durable checkpoint state from runs/state.json.",
    inputSchema: { type: "object", properties: {} },
    execute: async () =>
      JSON.parse(
        JSON.stringify({
          runId: store.state.runId,
          status: store.state.status,
          queueCount: store.state.queueOrder.length,
          stats: store.state.stats,
        })
      ) as never,
  });

  const chronicler = agent({
    name: "chronicler",
    instructions:
      "Open verified PRs via gh (idempotently), append to runs/nightshift.jsonl, and produce an honest MORNING_REPORT.md.",
    tools: [statusTool],
    memory: { enabled: true, scopes: ["workspace"] },
  });

  const verifier = agent({
    name: "verifier",
    instructions:
      "Enforce all 4 gates (npm test, SonarQube scan, quality gate OK, issue key gone) before handing off to chronicler.",
    tools: [listQueueTool, statusTool],
    handoffs: ["chronicler"],
    memory: { enabled: true, scopes: ["workspace"] },
  });

  const fixer = agent({
    name: "fixer",
    instructions:
      "Create an isolated branch, recall similar fixes from memory, and invoke headless Tirion with a minimal-diff prompt.",
    tools: [recallMemoryTool, statusTool],
    handoffs: ["verifier"],
    memory: { enabled: true, scopes: ["workspace"] },
  });

  const scout = agent({
    name: "scout",
    instructions:
      "Pull SonarQube issues, skip security hotspots/auth/crypto paths, rank by blast radius, and hand off to fixer.",
    tools: [listQueueTool, recallMemoryTool, statusTool],
    handoffs: ["fixer"],
    memory: { enabled: true, scopes: ["workspace"] },
  });

  return createOmega({
    agents: [scout, fixer, verifier, chronicler],
    defaultAgent: "scout",
    memory: memory.store,
  });
}

export async function runNightshiftCrew(
  config: NightshiftConfig,
  options: CrewRunOptions = {}
): Promise<StateStore> {
  const plan = Boolean(options.dryRun);
  const cfg = plan ? withDryRunPaths(config) : config;
  const store =
    options.resume && !plan
      ? new StateStore(cfg.runsDir)
      : new StateStore(cfg.runsDir, { fresh: true, mode: options.mode ?? "once" });

  const memory = await openNightshiftMemory(cfg, (reason) => {
    store.updateStats({
      embeddingDegradedCount: store.state.stats.embeddingDegradedCount + 1,
    });
    store.appendEvent("system", "memory.embedding.degraded", { detail: { reason } });
  });

  // Register the crew on the Omega SDK (agents + handoffs + shared memory).
  buildOmegaCrewApp(cfg, store, memory);
  const sonar = createSonarClient(cfg);

  store.appendEvent("system", "crew.registered", {
    detail: {
      agents: ["scout", "fixer", "verifier", "chronicler"],
      sonarMode: sonar.mode,
      memory: memory.embedderEnabled ? "gemini-embeddings" : "lexical+graph",
      ontology: memory.ontologyId,
      omegaModel: cfg.omegaModel,
      plan,
      resume: Boolean(options.resume),
      openPr: options.openPr !== false,
    },
  });

  // Timed shift bookkeeping. A resumed shift keeps its original deadline unless
  // an explicit new duration was passed.
  let shiftMs = options.minDurationMs ?? options.maxDurationMs ?? 0;
  if (options.resume) {
    if (
      options.minDurationMs === undefined &&
      options.maxDurationMs === undefined &&
      store.state.shiftEndsAt
    ) {
      const remaining = Date.parse(store.state.shiftEndsAt) - Date.now();
      shiftMs = remaining > 0 ? remaining : 0;
    } else if (shiftMs > 0) {
      store.setShift(new Date(Date.now() + shiftMs).toISOString(), options.mode ?? "night");
    }
  } else if (shiftMs > 0) {
    store.setShift(new Date(Date.now() + shiftMs).toISOString(), options.mode ?? "night");
  }
  const hardCapMs = Math.max(shiftMs, options.maxDurationMs ?? shiftMs);
  const startTime = Date.now();
  let stopping = false;

  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    store.appendEvent("system", "signal.received", {
      detail: { activeIssueKey: store.state.activeIssueKey, activeAgent: store.state.activeAgent },
    });
    store.setRunStatus("stopped", store.state.activeAgent, store.state.activeIssueKey);
  };
  const onAbort = () => {
    if (stopping) return;
    stopping = true;
    store.appendEvent("system", "stop.requested", {
      detail: { activeIssueKey: store.state.activeIssueKey, activeAgent: store.state.activeAgent },
    });
    store.setRunStatus("stopped", store.state.activeAgent, store.state.activeIssueKey);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }

  const cleanupAfterFailure = async (key: string) => {
    const r = store.state.issues[key];
    if (!r?.branch) return;
    try {
      const res = await resetToBase(cfg.targetRepoDir, cfg.targetBaseBranch);
      store.appendEvent("system", "repo.cleaned", {
        issueKey: key,
        detail: { branch: r.branch, ok: res.ok, stderr: res.stderr.slice(0, 200) },
      });
    } catch (err) {
      store.appendEvent("system", "repo.clean_failed", {
        issueKey: key,
        detail: { error: String(err).slice(0, 200) },
      });
    }
  };

  const processIssue = async (key: string): Promise<void> => {
    try {
      while (!stopping) {
        const rec = store.state.issues[key];
        if (!rec || store.isTerminal(rec.step)) break;

        if (rec.step === "triaged" || rec.step === "branch_created" || rec.step === "fix_failed") {
          store.setRunStatus("running", "fixer", key);
          await runFixer(rec, cfg, store, memory, { isStopping: () => stopping });
          continue;
        }
        if (rec.step === "fix_attempted" || rec.step === "tests_passed") {
          store.setRunStatus("running", "verifier", key);
          await runVerifier(
            rec,
            cfg,
            sonar,
            store,
            memory,
            "Minimal diff applied by Tirion"
          );
          continue;
        }
        if (rec.step === "scan_passed" || rec.step === "pr_opened") {
          store.setRunStatus("running", "chronicler", key);
          await runChroniclerForIssue(
            rec,
            cfg,
            store,
            memory,
            {
              testsSummary: rec.testsSummary ?? "PASSED",
              gateStatus: rec.gateStatus ?? "OK",
              summary: `Resolved ${rec.issue.rule} in ${rec.issue.file}:${rec.issue.line}`,
            },
            { openPr: options.openPr }
          );
          continue;
        }

        store.appendEvent("system", "issue.unexpected_step", { issueKey: key, step: rec.step });
        break;
      }
    } catch (err) {
      const msg = `Unexpected error: ${String(err)}`.slice(0, 800);
      store.appendEvent("system", "issue.error", { issueKey: key, detail: { error: msg } });
      const rec = store.state.issues[key];
      if (rec && !store.isTerminal(rec.step)) {
        const agent: "fixer" | "verifier" | "chronicler" =
          rec.step === "triaged" || rec.step === "branch_created" || rec.step === "fix_failed"
            ? "fixer"
            : rec.step === "fix_attempted" || rec.step === "tests_passed"
              ? "verifier"
              : "chronicler";
        store.transition(key, agent, "needs_human", { lastError: msg });
      }
    }
    const finalRec = store.state.issues[key];
    if (finalRec?.step === "needs_human") {
      await cleanupAfterFailure(key);
    }
    // One batched embedding call per finished non-skipped issue (skipped cards
    // are embedded together with the next real flush or at shift end). This
    // keeps Gemini usage to the minimum needed for intra-night recall.
    if (!plan && finalRec?.step !== "skipped") await memory.flushVectors();
  };

  const processQueue = async (keys: string[]): Promise<void> => {
    for (const key of keys) {
      if (stopping) break;
      await processIssue(key);
    }
  };

  try {
    const cloneRes = await ensureTargetRepoCloned(cfg.targetRepoDir, cfg.targetRepoUrl);
    if (!cloneRes.ok) {
      const msg = (cloneRes.stderr || cloneRes.stdout || "Target repository setup failed").slice(
        0,
        500
      );
      store.updateStats({ lastError: msg, lastErrorAt: new Date().toISOString() });
      store.appendEvent("system", "repo.clone_failed", {
        detail: { targetRepoDir: cfg.targetRepoDir, targetRepoUrl: cfg.targetRepoUrl, error: msg },
      });
      store.setRunStatus("stopped", null, null);
      return store;
    }
    if (plan) {
      // Plan mode: triage + rank only. The target repo and real runs/ are untouched.
      store.setRunStatus("running", "scout", null);
      const planned = await runScout(cfg, sonar, store, memory);
      store.appendEvent("system", "plan.completed", {
        detail: {
          queued: planned.length,
          order: planned.map((r) => ({
            key: r.issue.key,
            rule: r.issue.rule,
            file: r.issue.file,
            line: r.issue.line,
            blastRadius: r.blastRadius,
            tests: r.relatedTests?.length ?? 0,
          })),
        },
      });
      store.setRunStatus("completed", null, null);
      return store;
    }

    let queueKeys: string[] = [];
    if (options.resume) {
      queueKeys = store.recordResume().map((r) => r.issue.key);
    } else {
      // Fresh shift: make sure the sandbox starts from a clean base branch.
      try {
        const reset = await resetToBase(cfg.targetRepoDir, cfg.targetBaseBranch);
        store.appendEvent("system", "repo.base_ready", {
          detail: { branch: cfg.targetBaseBranch, ok: reset.ok, stderr: reset.stderr.slice(0, 200) },
        });
      } catch (err) {
        store.appendEvent("system", "repo.base_failed", {
          detail: { branch: cfg.targetBaseBranch, error: String(err).slice(0, 200) },
        });
      }
    }

    const scoutSafely = async (): Promise<string[]> => {
      try {
        const found = await runScout(cfg, sonar, store, memory);
        store.updateStats({
          pollsCompleted: (store.state.stats.pollsCompleted ?? 0) + 1,
          lastSuccessAt: new Date().toISOString(),
        });
        return found.map((r) => r.issue.key);
      } catch (err) {
        const msg = String(err).slice(0, 500);
        store.updateStats({
          pollsCompleted: (store.state.stats.pollsCompleted ?? 0) + 1,
          lastError: msg,
          lastErrorAt: new Date().toISOString(),
        });
        store.appendEvent("scout", "scout.error", { detail: { error: msg } });
        return [];
      }
    };

    if (options.resume && queueKeys.length === 0) {
      queueKeys = await scoutSafely();
    } else if (!options.resume) {
      queueKeys = await scoutSafely();
    }

    await processQueue(queueKeys);

    // Timed unattended shift (night mode / --hours N): keep polling for new work.
    const pollMs = options.pollIntervalMs ?? Math.max(1, cfg.watchPollSec) * 1000;
    while (!stopping && Date.now() - startTime < shiftMs) {
      if (Date.now() - startTime >= hardCapMs) break;
      const remaining = Math.min(shiftMs - (Date.now() - startTime), hardCapMs - (Date.now() - startTime));
      const sleepFor = Math.max(0, Math.min(pollMs, remaining));
      const wakeAt = Date.now() + sleepFor;
      store.updateStats({ nextPollAt: new Date(wakeAt).toISOString() });
      while (!stopping && Date.now() < wakeAt) {
        await sleep(Math.min(1000, wakeAt - Date.now()));
      }
      store.updateStats({ nextPollAt: undefined });
      if (stopping) break;

      const elapsedMin = Math.round((Date.now() - startTime) / 60000);
      store.appendEvent("system", "shift.heartbeat", {
        detail: {
          elapsedMin,
          shiftEndsAt: store.state.shiftEndsAt,
          queue: queueCounts(store),
          pollSec: Math.round(pollMs / 1000),
        },
      });

      const freshKeys = await scoutSafely();
      if (freshKeys.length > 0) await processQueue(freshKeys);
    }

    // Leave the sandbox clean on the base branch and measure the base-branch
    // gate honestly at the end of the shift (the local fallback scans the
    // working tree; for SonarQube Cloud the API always reports the base branch).
    const hasOpenIssues = store.state.queueOrder.some(
      (k) => !store.isTerminal(store.state.issues[k].step)
    );
    if (!hasOpenIssues) {
      try {
        const reset = await resetToBase(cfg.targetRepoDir, cfg.targetBaseBranch);
        store.appendEvent("system", "repo.base_restored", {
          detail: { branch: cfg.targetBaseBranch, ok: reset.ok, stderr: reset.stderr.slice(0, 200) },
        });
      } catch {
        // best-effort
      }
    }
    try {
      const finalGate = await sonar.getQualityGateStatus();
      store.updateStats({ gateAfter: finalGate });
    } catch (err) {
      store.appendEvent("system", "gate.final_check_failed", { detail: { error: String(err).slice(0, 300) } });
    }

    await memory.flushVectors();
    if (!stopping) store.setRunStatus("completed", null, null);
    await writeAndNotifyMorningReport(cfg, store, memory);
  } catch (err) {
    store.appendEvent("system", "run.error", { detail: { error: String(err).slice(0, 800) } });
    store.setRunStatus("stopped", null, null);
    try {
      if (!plan) await writeAndNotifyMorningReport(cfg, store, memory);
    } catch {
      // never mask the original error
    }
    throw err;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    options.signal?.removeEventListener("abort", onAbort);
    await memory.close();
  }

  return store;
}
