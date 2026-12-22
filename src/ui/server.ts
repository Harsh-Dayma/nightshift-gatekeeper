import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getConfig, type NightshiftConfig } from "../config.js";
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

function deriveRepoSlug(config: NightshiftConfig): string {
  const url = (config.targetRepoUrl || "").trim();
  const match = url.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i);
  if (match?.[1]) return match[1];
  return config.sonarProjectKey || "target-repo";
}

function stateMatchesProject(state: StateStore["state"], projectKey: string): boolean {
  const firstKey = state.queueOrder[0];
  if (!firstKey) return true;
  const comp = state.issues[firstKey]?.issue?.component || "";
  if (!comp || !comp.includes(":")) return true;
  const compProject = comp.split(":")[0];
  return compProject === projectKey;
}

function makeEmptyUiState(gateBefore: string): StateStore["state"] {
  return {
    version: 1,
    runId: "ready",
    mode: "once",
    status: "idle",
    activeAgent: null,
    activeIssueKey: null,
    shiftEndsAt: null,
    stats: {
      startedAt: new Date().toISOString(),
      pollsCompleted: 0,
      resumedCount: 0,
      tirionRuns: 0,
      tirionResumedSessions: 0,
      providerDrops: 0,
      totalTokens: 0,
      gateBefore: gateBefore as StateStore["state"]["stats"]["gateBefore"],
      gateAfter: "UNKNOWN",
      branchesGateOk: 0,
      memoriesRecalled: 0,
      priorFailureSkips: 0,
      embeddingDegradedCount: 0,
    },
    issues: {},
    queueOrder: [],
  };
}

function upsertEnvFile(rootDir: string, updates: Record<string, string>): void {
  const envPath = path.join(rootDir, ".env");
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8").split(/\r?\n/) : [];
  const seen = new Set<string>();
  const nextLines = existing.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    const eq = line.indexOf("=");
    if (eq <= 0) return line;
    const key = line.slice(0, eq).trim();
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      seen.add(key);
      return `${key}=${updates[key]}`;
    }
    return line;
  });
  for (const [k, v] of Object.entries(updates)) {
    if (!seen.has(k)) {
      nextLines.push(`${k}=${v}`);
    }
  }
  while (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") {
    nextLines.pop();
  }
  fs.writeFileSync(envPath, nextLines.join("\n") + "\n", "utf8");
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function cleanupStaleDryRun(rootDir: string): void {
  for (const stalePath of [
    path.join(rootDir, ".work", "dry-run", "runs", "state.json"),
    path.join(rootDir, ".work", "dry-run", "MORNING_REPORT.md"),
  ]) {
    if (!fs.existsSync(stalePath)) continue;
    try {
      fs.unlinkSync(stalePath);
    } catch {
      // best-effort cleanup
    }
  }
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
      const matchesProject = stateMatchesProject(liveStore.state, config.sonarProjectKey);
      const effectiveState = matchesProject
        ? liveStore.state
        : makeEmptyUiState(health.liveBacklog.gate);
      const events = matchesProject
        ? liveStore.readEvents(250, stateFileExists ? liveStore.state.runId : undefined)
        : [];
      const report =
        matchesProject && fs.existsSync(config.reportPath)
          ? fs.readFileSync(config.reportPath, "utf8")
          : "";

      // Optional separate dry-run plan preview (never mixed into live run state)
      const dryRunsDir = path.join(config.rootDir, ".work", "dry-run", "runs");
      let dryRunPlan: StateStore["state"] | null = null;
      if (fs.existsSync(path.join(dryRunsDir, "state.json"))) {
        try {
          const candidate = new StateStore(dryRunsDir).state;
          if (stateMatchesProject(candidate, config.sonarProjectKey)) {
            dryRunPlan = candidate;
          }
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

      const liveRunning = crewRunning || effectiveState.status === "running";
      sendJson(res, 200, {
        backendMode: "real-local",
        crewRunning: liveRunning,
        hasLiveRun:
          matchesProject &&
          stateFileExists &&
          (effectiveState.queueOrder.length > 0 || effectiveState.status === "running"),
        projectKey: config.sonarProjectKey,
        targetRepoSlug: deriveRepoSlug(config),
        targetRepoUrl: config.targetRepoUrl,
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
        state: effectiveState,
        events,
        report,
        dryRunPlan,
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/graph") {
      const health = await getHealth(false);
      const liveStore = new StateStore(config.runsDir);
      const effectiveState = stateMatchesProject(liveStore.state, config.sonarProjectKey)
        ? liveStore.state
        : makeEmptyUiState(health.liveBacklog.gate);
      const graphPayload = await buildUnifiedKnowledgeGraph(
        config,
        effectiveState,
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

    if (req.method === "GET" && url.pathname === "/api/config") {
      sendJson(res, 200, {
        sonarHostUrl: config.sonarHostUrl,
        sonarProjectKey: config.sonarProjectKey,
        sonarOrg: config.sonarOrg,
        targetRepoUrl: config.targetRepoUrl,
        targetRepoDir: config.targetRepoDir,
        targetBaseBranch: config.targetBaseBranch,
        targetTestCmd: config.targetTestCmd,
        maxIssuesPerNight: config.maxIssuesPerNight,
        minRunHours: config.minRunHours,
        tirionBin: config.tirionBin,
        sonarScannerBin: config.sonarScannerBin,
        hasSonarToken: Boolean(config.sonarToken),
        hasGeminiApiKey: Boolean(config.geminiApiKey),
        hasDiscordWebhook: Boolean(config.discordWebhookUrl),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/config") {
      try {
        const body = await readJsonBody(req);
        const updates: Record<string, string> = {};
        const mapStr = (field: string, envKey: string, allowEmpty = true) => {
          if (typeof body[field] === "string") {
            const val = (body[field] as string).trim();
            if (val || allowEmpty) updates[envKey] = val;
          }
        };
        mapStr("sonarHostUrl", "SONAR_HOST_URL", false);
        if (updates.SONAR_HOST_URL && !/^https?:\/\//i.test(updates.SONAR_HOST_URL)) {
          sendJson(res, 400, { error: "SonarQube Host URL must start with http:// or https://" });
          return;
        }
        mapStr("sonarProjectKey", "SONAR_PROJECT_KEY", false);
        mapStr("sonarOrg", "SONAR_ORGANIZATION", true);
        mapStr("targetRepoUrl", "TARGET_REPO_URL", true);
        mapStr("targetRepoDir", "TARGET_REPO_DIR", false);
        mapStr("targetBaseBranch", "TARGET_BASE_BRANCH", false);
        mapStr("targetTestCmd", "TARGET_TEST_CMD", true);
        mapStr("tirionBin", "TIRION_BIN", false);
        mapStr("sonarScannerBin", "SONAR_SCANNER_BIN", false);
        // Secrets: preserve existing values unless replaced or explicitly cleared.
        if (body.clearSonarToken === true) updates.SONAR_TOKEN = "";
        else mapStr("sonarToken", "SONAR_TOKEN", false);
        if (body.clearGeminiApiKey === true) updates.GEMINI_API_KEY = "";
        else mapStr("geminiApiKey", "GEMINI_API_KEY", false);
        if (body.clearDiscordWebhook === true) updates.DISCORD_WEBHOOK_URL = "";
        else mapStr("discordWebhookUrl", "DISCORD_WEBHOOK_URL", false);
        if (body.maxIssuesPerNight !== undefined && Number.isFinite(Number(body.maxIssuesPerNight))) {
          updates.MAX_ISSUES_PER_NIGHT = String(Math.max(1, Number(body.maxIssuesPerNight)));
        }
        if (body.minRunHours !== undefined && Number.isFinite(Number(body.minRunHours))) {
          updates.MIN_RUN_HOURS = String(Math.max(0.01, Number(body.minRunHours)));
        }

        const prevProjectKey = config.sonarProjectKey;
        const prevTargetDir = config.targetRepoDir;
        upsertEnvFile(config.rootDir, updates);
        for (const [k, v] of Object.entries(updates)) {
          process.env[k] = v;
        }
        Object.assign(config, getConfig(config.rootDir));
        if (
          !crewRunning &&
          (prevProjectKey !== config.sonarProjectKey || prevTargetDir !== config.targetRepoDir)
        ) {
          const prevStore = new StateStore(config.runsDir);
          if (fs.existsSync(config.reportPath)) {
            const archiveDir = path.join(config.runsDir, "archive");
            fs.mkdirSync(archiveDir, { recursive: true });
            const safeId = prevStore.state.runId.replace(/[^a-zA-Z0-9._-]/g, "-");
            try {
              fs.copyFileSync(config.reportPath, path.join(archiveDir, `${safeId}.MORNING_REPORT.md`));
              fs.unlinkSync(config.reportPath);
            } catch {
              // best-effort archive
            }
          }
          if (fs.existsSync(prevStore.statePath)) {
            new StateStore(config.runsDir, { fresh: true, mode: "once" });
          }
          cleanupStaleDryRun(config.rootDir);
        }
        cachedHealth = null;
        const health = await getHealth(true);
        sendJson(res, 200, { ok: true, projectKey: config.sonarProjectKey, targetRepoSlug: deriveRepoSlug(config), health });
      } catch (err) {
        sendJson(res, 400, { error: String(err) });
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
