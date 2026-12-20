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
      const store = new StateStore(config.runsDir);
      const events = store.readEvents(120);
      const report = fs.existsSync(config.reportPath)
        ? fs.readFileSync(config.reportPath, "utf8")
        : "";
      const codeGraph = buildCodeGraph(config.targetRepoDir);

      let memoryCount = 0;
      let embedderEnabled = Boolean(config.geminiApiKey);
      try {
        const mem = await openNightshiftMemory(config);
        memoryCount = (await mem.listAll()).length;
        embedderEnabled = mem.embedderEnabled;
        await mem.close();
      } catch {
        // Non-fatal in UI poll
      }

      sendJson(res, 200, {
        crewRunning,
        projectKey: config.sonarProjectKey,
        sonarMode: config.sonarToken ? "sonarcloud" : "local-static",
        embedderEnabled,
        memoryCount,
        codeFilesCount: codeGraph.files.length,
        state: store.state,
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
      const store = new StateStore(config.runsDir);
      const nodes: Array<{ id: string; label: string; kind: "file" | "test" | "rule" | "issue"; status?: string }> = [];
      const edges: Array<{ from: string; to: string; label: string }> = [];
      const seen = new Set<string>();

      for (const f of codeGraph.files.slice(0, 24)) {
        const isTest = /(^|\/)(test|tests)\/|\.(test|spec)\./.test(f);
        if (!seen.has(f)) {
          seen.add(f);
          nodes.push({ id: f, label: path.posix.basename(f), kind: isTest ? "test" : "file" });
        }
        for (const imp of codeGraph.imports[f] || []) {
          if (!seen.has(imp)) {
            seen.add(imp);
            nodes.push({ id: imp, label: path.posix.basename(imp), kind: "file" });
          }
          edges.push({ from: f, to: imp, label: "imports" });
        }
      }

      for (const rec of Object.values(store.state.issues).slice(0, 12)) {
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
