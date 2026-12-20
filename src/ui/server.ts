import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NightshiftConfig } from "../config.js";
import { runNightshiftCrew } from "../crew.js";
import { buildCodeGraph } from "../memory/codegraph.js";
import { openNightshiftMemory } from "../memory/store.js";
import { StateStore } from "../state/store.js";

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

function loadBestRunState(config: NightshiftConfig): {
  state: StateStore["state"];
  events: ReturnType<StateStore["readEvents"]>;
  report: string;
} {
  const liveStore = new StateStore(config.runsDir);
  const dryRunsDir = path.join(config.rootDir, ".work", "dry-run", "runs");
  if (liveStore.state.queueOrder.length > 0 || !fs.existsSync(path.join(dryRunsDir, "state.json"))) {
    const report = fs.existsSync(config.reportPath) ? fs.readFileSync(config.reportPath, "utf8") : "";
    return { state: liveStore.state, events: liveStore.readEvents(160), report };
  }
  const dryStore = new StateStore(dryRunsDir);
  const dryReportPath = path.join(path.dirname(dryRunsDir), "MORNING_REPORT.md");
  const report = fs.existsSync(dryReportPath)
    ? fs.readFileSync(dryReportPath, "utf8")
    : fs.existsSync(config.reportPath)
      ? fs.readFileSync(config.reportPath, "utf8")
      : "";
  return { state: dryStore.state, events: dryStore.readEvents(160), report };
}

export function startUiServer(config: NightshiftConfig): http.Server {
  const htmlPath = resolvePublicHtml();
  let crewRunning = false;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (req.method === "GET" && url.pathname === "/") {
      const html = fs.readFileSync(htmlPath, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      const { state, events, report } = loadBestRunState(config);
      const codeGraph = buildCodeGraph(config.targetRepoDir);

      let memoryCount = 0;
      const embedderEnabled = Boolean(config.geminiApiKey);
      let recentMemories: Array<{ id: string; tags: string[]; content: string; createdAt: string }> = [];
      try {
        const dbCandidates = [
          config.memoryDbPath,
          path.join(config.rootDir, ".work", "dry-run", "memory.db"),
        ];
        for (const dbPath of dbCandidates) {
          if (!fs.existsSync(dbPath)) continue;
          const mem = await openNightshiftMemory({ ...config, geminiApiKey: "", memoryDbPath: dbPath });
          const all = await mem.listAll();
          await mem.close();
          if (all.length > 0) {
            memoryCount = all.length;
            recentMemories = all
              .slice(-8)
              .reverse()
              .map((r) => ({
                id: r.id,
                tags: r.tags || [],
                content: r.content,
                createdAt: r.createdAt,
              }));
            break;
          }
        }
      } catch {
        // Non-fatal in UI poll
      }

      sendJson(res, 200, {
        mode: "local",
        crewRunning,
        projectKey: config.sonarProjectKey,
        sonarMode: config.sonarToken ? "sonarcloud" : "local-static",
        embedderEnabled,
        memoryCount,
        recentMemories,
        codeFilesCount: codeGraph.files.length,
        state,
        events,
        report,
      });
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
          limit: 6,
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

    if (req.method === "GET" && url.pathname === "/api/graph") {
      const codeGraph = buildCodeGraph(config.targetRepoDir);
      const { state } = loadBestRunState(config);
      const nodes: Array<{
        id: string;
        label: string;
        kind: "file" | "test" | "rule" | "issue";
        status?: string;
        blastRadius?: number;
      }> = [];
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

      for (const rec of Object.values(state.issues).slice(0, 16)) {
        const ruleId = rec.issue.rule;
        if (!seen.has(ruleId)) {
          seen.add(ruleId);
          nodes.push({ id: ruleId, label: ruleId, kind: "rule", status: rec.step });
        }
        if (seen.has(rec.issue.file)) {
          edges.push({ from: ruleId, to: rec.issue.file, label: rec.step });
        }
      }

      sendJson(res, 200, { nodes, edges });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/crash") {
      const store = new StateStore(config.runsDir);
      const targetKey = store.state.activeIssueKey || store.state.queueOrder[0];
      if (targetKey && store.state.issues[targetKey] && !store.isTerminal(store.state.issues[targetKey].step)) {
        store.appendEvent("system", "crash.simulated", {
          issueKey: targetKey,
          step: store.state.issues[targetKey].step,
          detail: { reason: "Pull-the-plug test triggered from Studio UI" },
        });
      } else {
        store.appendEvent("system", "crash.simulated", {
          detail: { reason: "Pull-the-plug test triggered from Studio UI" },
        });
      }
      store.setRunStatus("stopped", store.state.activeAgent, store.state.activeIssueKey);
      crewRunning = false;
      sendJson(res, 200, { ok: true, status: "stopped" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/run") {
      if (crewRunning) {
        sendJson(res, 409, { error: "Crew is already running" });
        return;
      }
      const resume = url.searchParams.get("resume") === "true";
      const dryRun = url.searchParams.get("dryRun") === "true";
      crewRunning = true;
      runNightshiftCrew(config, { resume, dryRun, openPr: !dryRun })
        .catch((err) => {
          const store = new StateStore(config.runsDir);
          store.appendEvent("system", "run.error", { detail: { error: String(err) } });
          store.setRunStatus("stopped", null, null);
        })
        .finally(() => {
          crewRunning = false;
        });
      sendJson(res, 202, { ok: true, started: true, resume, dryRun });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  server.listen(config.uiPort, () => {
    console.log(`Nightshift Gatekeeper UI -> http://localhost:${config.uiPort}`);
  });
  return server;
}
