import { agent, createOmega, tool } from "@future-agi/omega-sdk";
import type { NightshiftConfig } from "./config.js";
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

export interface CrewRunOptions {
  resume?: boolean;
  dryRun?: boolean;
  openPr?: boolean;
  maxDurationMs?: number;
  pollIntervalMs?: number;
}

/**
 * Registers the 4-agent Gatekeeper crew on Omega (`createOmega` + `agent` + `tool`)
 * with shared workspace memory enabled.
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
    execute: async () => {
      return JSON.parse(
        JSON.stringify({
          runId: store.state.runId,
          status: store.state.status,
          queueCount: store.state.queueOrder.length,
          stats: store.state.stats,
        })
      );
    },
  });

  const chronicler = agent({
    name: "chronicler",
    instructions:
      "Open verified PRs via gh, write runs/nightshift.jsonl, and produce an honest MORNING_REPORT.md.",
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
      "Create an isolated branch, recall similar fixes from memory, and invoke headless Tirion with minimal diff.",
    tools: [recallMemoryTool, statusTool],
    handoffs: ["verifier"],
    memory: { enabled: true, scopes: ["workspace"] },
  });

  const scout = agent({
    name: "scout",
    instructions:
      "Pull SonarQube issues, filter out security hotspots/auth/crypto paths, rank by blast radius, and hand off to fixer.",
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
  const store = new StateStore(config.runsDir);
  const memory = await openNightshiftMemory(config, (reason) => {
    store.updateStats({
      embeddingDegradedCount: store.state.stats.embeddingDegradedCount + 1,
    });
    store.appendEvent("system", "memory.embedding.degraded", { detail: { reason } });
  });

  // Register crew on Omega SDK
  buildOmegaCrewApp(config, store, memory);

  const sonar = createSonarClient(config);
  const startTime = Date.now();
  let stopping = false;

  const onSignal = () => {
    stopping = true;
    store.appendEvent("system", "signal.received", {
      detail: { activeIssueKey: store.state.activeIssueKey },
    });
    store.setRunStatus("stopped", store.state.activeAgent, store.state.activeIssueKey);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    let queue = options.resume
      ? store.recordResume()
      : await runScout(config, sonar, store, memory);

    if (options.resume && queue.length === 0) {
      queue = await runScout(config, sonar, store, memory);
    }

    const processIssue = async (key: string) => {
      let rec = store.state.issues[key];
      if (!rec || store.isTerminal(rec.step) || stopping) return;

      while (!stopping && !store.isTerminal(rec.step)) {
        if (rec.step === "triaged" || rec.step === "branch_created" || rec.step === "fix_failed") {
          store.setRunStatus("running", "fixer", key);
          const fixRes = await runFixer(rec, config, store, memory, {
            dryRun: options.dryRun,
          });
          rec = store.state.issues[key];
          if (!fixRes.ok) {
            if (!fixRes.shouldRetry) break;
            continue;
          }
        }

        if (rec.step === "fix_attempted" || rec.step === "tests_passed") {
          store.setRunStatus("running", "verifier", key);
          const verifyRes = await runVerifier(
            rec,
            config,
            sonar,
            store,
            memory,
            "Minimal diff applied by Tirion"
          );
          rec = store.state.issues[key];
          if (!verifyRes.passed) {
            if (rec.step === "needs_human") break;
            continue;
          }
        }

        if (rec.step === "scan_passed" || rec.step === "pr_opened") {
          store.setRunStatus("running", "chronicler", key);
          await runChroniclerForIssue(
            rec,
            config,
            store,
            memory,
            {
              testsSummary: "PASSED",
              gateStatus: store.state.stats.gateAfter,
              summary: `Resolved ${rec.issue.rule} in ${rec.issue.file}:${rec.issue.line}`,
            },
            { openPr: options.openPr }
          );
          rec = store.state.issues[key];
        }
      }
    };

    for (const rec of queue) {
      if (stopping) break;
      await processIssue(rec.issue.key);
    }

    // Optional long-run watch loop (e.g. 6-hour unattended shift)
    if (options.maxDurationMs && options.maxDurationMs > 0 && !stopping) {
      const pollMs = options.pollIntervalMs ?? 60_000;
      while (!stopping && Date.now() - startTime < options.maxDurationMs) {
        await new Promise((r) => setTimeout(r, Math.min(pollMs, 30_000)));
        if (stopping) break;
        const fresh = await runScout(config, sonar, store, memory);
        for (const rec of fresh) {
          if (stopping) break;
          await processIssue(rec.issue.key);
        }
      }
    }

    if (!stopping) {
      store.setRunStatus("completed", null, null);
    }
    await writeAndNotifyMorningReport(config, store, memory);
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await memory.close();
  }

  return store;
}
