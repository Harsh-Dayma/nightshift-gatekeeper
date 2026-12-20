import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NightshiftConfig } from "../config.js";
import { runNightshiftCrew } from "../crew.js";
import { openNightshiftMemory } from "../memory/store.js";
import { StateStore } from "../state/store.js";
import { buildUnifiedKnowledgeGraph } from "./graphBuilder.js";
import { checkSystemHealth, type SystemHealthReport } from "./health.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolvePublicHtml(): string {
  const candidates = [
    path.join(__dirname, "public", "index.html"),
    path.resolve(__dirname, "../../src/ui/public/index.html"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("Could not locate UI public/index.html");
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

export function startUiServer(config: NightshiftConfig): http.Server {
  const htmlPath = resolvePublicHtml();
  let crewRunning = false;
  let activeAbort: AbortController | null = null;
  let cachedHealth: { at: number; report: SystemHealthReport } | null = null;

  async function getHealth(force = false): Promise<SystemHealthReport> {
    if (!force && cachedHealth && Date.now() - cachedHealth.at < 20_000) {
      return cachedHealth.report;
    }
    const report = await checkSystemHealth(config);
    cachedHealth = { at: Date.now(), report };
    return report;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (req.method === "GET" && url.pathname === "/") {
      const html = fs.readFileSync(htmlPath, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && url.pathname === "/vendor/cytoscape.min.js") {
      const cytoPath = path.resolve(config.rootDir, "node_modules", "cytoscape", "dist", "cytoscape.min.js");
      if (!fs.existsSync(cytoPath)) {
        res.writeHead(404);
        res.end("cytoscape.min.js not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=3600" });
      res.end(fs.readFileSync(cytoPath));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/health") {
      const health = await getHealth(true);
      sendJson(res, 200, health);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      const force = url.searchParams.get("refresh") === "true";
      const health = await getHealth(force);
      const liveStore = new StateStore(config.runsDir);
      const stateFileExists = fs.existsSync(liveStore.statePath);
      const logFileExists = fs.existsSync(liveStore.logPath);
      const events = liveStore.readEvents(250, stateFileExists ? liveStore.state.runId : undefined);
      const report = fs.existsSync(config.reportPath)
        ? fs.readFileSync(config.reportPath, "utf8")
        : "";

      // Optional separate dry-run plan preview (never mixed into live run state)
      const dryRunsDir = path.join(config.rootDir, ".work", "dry-run", "runs");
      let dryRunPlan: StateStore["state"] | null = null;
      if (fs.existsSync(path.join(dryRunsDir, "state.json"))) {
        try {
          dryRunPlan = new StateStore(dryRunsDir).state;
        } catch {
          dryRunPlan = null;
        }
      }

      let memoryCount = 0;
      let recentMemories: Array<{ id: string; tags: string[]; content: string; createdAt: string; metadata?: Record<string, unknown> }> = [];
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
              metadata: r.metadata as Record<string, unknown> | undefined,
            }));
          await mem.close();
        } catch {
          // Non-fatal in state poll
        }
      }

      sendJson(res, 200, {
        backendMode: "real-local",
        crewRunning,
        hasLiveRun: stateFileExists && liveStore.state.queueOrder.length > 0,
        projectKey: config.sonarProjectKey,
        sonarMode: health.sonarqube.mode,
        embedderEnabled: Boolean(config.geminiApiKey),
        memoryCount,
        recentMemories,
        persistence: {
          stateFileExists,
          logFileExists,
          memoryDbExists: fs.existsSync(config.memoryDbPath),
          statePath: liveStore.statePath,
          memoryDbPath: config.memoryDbPath,
        },
        health,
        state: liveStore.state,
        events,
        report,
        dryRunPlan,
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/graph") {
      const health = await getHealth(false);
      const liveStore = new StateStore(config.runsDir);
      const graphPayload = await buildUnifiedKnowledgeGraph(
        config,
        liveStore.state,
        health.liveBacklog.issues
      );
      sendJson(res, 200, graphPayload);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/graph/expand") {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) {
        sendJson(res, 400, { error: "Missing ?q= query parameter" });
        return;
      }
      if (!fs.existsSync(config.memoryDbPath)) {
        sendJson(res, 200, { query: q, entities: [], hits: [], note: "Memory DB not initialized yet." });
        return;
      }
      const mem = await openNightshiftMemory({ ...config, geminiApiKey: "" });
      try {
        const expansion = await mem.expandGraph(q);
        sendJson(res, 200, { query: q, ...expansion });
      } finally {
        await mem.close();
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/memory/ask") {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) {
        sendJson(res, 400, { error: "Missing ?q= query parameter" });
        return;
      }
      const mem = await openNightshiftMemory(config);
      try {
        const searchHits = await mem.store.search({
          text: q,
          scopes: ["workspace"],
          workspaceId: mem.workspaceId,
          limit: 8,
        });
        const expansion = await mem.expandGraph(q);
        sendJson(res, 200, {
          query: q,
          embedderEnabled: mem.embedderEnabled,
          ontologyId: mem.ontologyId,
          hits: searchHits.map((h) => ({
            id: h.record.id,
            score: Number(h.score.toFixed(4)),
            tags: h.record.tags || [],
            content: h.record.content,
            createdAt: h.record.createdAt,
          })),
          graph: expansion,
        });
      } finally {
        await mem.close();
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/stop") {
      if (!crewRunning || !activeAbort) {
        const store = new StateStore(config.runsDir);
        if (store.state.status === "running") {
          store.setRunStatus("stopped", store.state.activeAgent, store.state.activeIssueKey);
        }
        sendJson(res, 200, { ok: true, stopped: true, wasRunning: false });
        return;
      }
      activeAbort.abort();
      sendJson(res, 200, { ok: true, stopping: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/crash") {
      if (activeAbort) activeAbort.abort();
      const store = new StateStore(config.runsDir);
      const targetKey = store.state.activeIssueKey || store.state.queueOrder[0];
      store.appendEvent("system", "crash.simulated", {
        issueKey: targetKey,
        step: targetKey ? store.state.issues[targetKey]?.step : undefined,
        detail: { reason: "Pull-the-plug test triggered by operator" },
      });
      store.updateStats({
        lastError: "Operator triggered pull-the-plug interrupt",
        lastErrorAt: new Date().toISOString(),
      });
      store.setRunStatus("stopped", store.state.activeAgent, store.state.activeIssueKey);
      crewRunning = false;
      activeAbort = null;
      sendJson(res, 200, { ok: true, status: "stopped", issueKey: targetKey });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/run") {
      if (crewRunning) {
        sendJson(res, 409, { error: "A Gatekeeper run is already active in the backend." });
        return;
      }
      const resume = url.searchParams.get("resume") === "true";
      const dryRun = url.searchParams.get("dryRun") === "true";
      const mode = url.searchParams.get("mode") === "night" ? "night" : "once";
      const hoursParam = Number(url.searchParams.get("hours") || 0);
      const durationMs =
        mode === "night"
          ? Math.max(0.01, hoursParam || config.minRunHours || 6) * 3600 * 1000
          : undefined;
      const openPr = !dryRun && url.searchParams.get("noPr") !== "true";

      activeAbort = new AbortController();
      crewRunning = true;
      runNightshiftCrew(config, {
        resume,
        dryRun,
        openPr,
        mode,
        minDurationMs: durationMs,
        maxDurationMs: durationMs,
        pollIntervalMs: config.watchPollSec * 1000,
        signal: activeAbort.signal,
      })
        .catch((err) => {
          const store = new StateStore(config.runsDir);
          const msg = String(err).slice(0, 500);
          store.updateStats({ lastError: msg, lastErrorAt: new Date().toISOString() });
          store.appendEvent("system", "run.error", { detail: { error: msg } });
          store.setRunStatus("stopped", null, null);
        })
        .finally(() => {
          crewRunning = false;
          activeAbort = null;
          cachedHealth = null;
        });

      sendJson(res, 202, {
        ok: true,
        started: true,
        mode,
        hours: durationMs ? durationMs / 3600 / 1000 : 0,
        resume,
        dryRun,
      });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  server.listen(config.uiPort, () => {
    console.log(`Nightshift Gatekeeper UI -> http://localhost:${config.uiPort}`);
  });
  return server;
}
