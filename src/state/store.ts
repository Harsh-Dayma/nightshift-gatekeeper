import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  AgentName,
  GatekeeperState,
  IssueRecord,
  IssueStep,
  RunEvent,
  SonarIssue,
} from "../types.js";

const TERMINAL_STEPS = new Set<IssueStep>(["done", "needs_human", "skipped"]);

export interface StateStoreOptions {
  /** Explicit run id for a brand new state. */
  runId?: string;
  /** Archive any previous state.json and start a new run. */
  fresh?: boolean;
  /** "night" (timed shift) or "once" (drain the queue and exit). */
  mode?: GatekeeperState["mode"];
}

export class StateStore {
  readonly runsDir: string;
  readonly statePath: string;
  readonly logPath: string;
  readonly archiveDir: string;
  state: GatekeeperState;

  constructor(runsDir: string, opts: StateStoreOptions = {}) {
    this.runsDir = runsDir;
    this.statePath = path.join(runsDir, "state.json");
    this.logPath = path.join(runsDir, "nightshift.jsonl");
    this.archiveDir = path.join(runsDir, "archive");

    if (opts.fresh) {
      fs.mkdirSync(runsDir, { recursive: true });
      this.archivePreviousState();
      this.state = this.createFresh(opts.runId, opts.mode ?? "once");
      this.saveState();
    } else if (fs.existsSync(this.statePath)) {
      this.state = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as GatekeeperState;
    } else {
      // Read-only viewers (UI, `status`) must not create a run file just by looking.
      this.state = this.createFresh(opts.runId, opts.mode ?? "once");
    }
  }

  private createFresh(runId?: string, mode: GatekeeperState["mode"] = "once"): GatekeeperState {
    const now = new Date().toISOString();
    return {
      version: 1,
      runId: runId || `run-${now.replace(/[:.]/g, "-")}-${randomUUID().slice(0, 4)}`,
      mode,
      status: "idle",
      activeAgent: null,
      activeIssueKey: null,
      shiftEndsAt: null,
      stats: {
        startedAt: now,
        pollsCompleted: 0,
        resumedCount: 0,
        tirionRuns: 0,
        tirionResumedSessions: 0,
        providerDrops: 0,
        totalTokens: 0,
        gateBefore: "UNKNOWN",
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

  private archivePreviousState(): void {
    if (!fs.existsSync(this.statePath)) return;
    fs.mkdirSync(this.archiveDir, { recursive: true });
    let safeId = `corrupt-${Date.now()}`;
    try {
      const prev = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as { runId?: string };
      safeId = (prev.runId || "unknown").replace(/[^a-zA-Z0-9._-]/g, "-");
      fs.copyFileSync(this.statePath, path.join(this.archiveDir, `${safeId}.state.json`));
    } catch {
      // A corrupt previous state must never block a fresh run.
      fs.copyFileSync(this.statePath, path.join(this.archiveDir, `${safeId}.state.json`));
    }
    // Keep the previous morning report alongside its state for an honest history.
    const prevReport = path.join(this.runsDir, "MORNING_REPORT.md");
    if (fs.existsSync(prevReport)) {
      try {
        fs.copyFileSync(prevReport, path.join(this.archiveDir, `${safeId}.MORNING_REPORT.md`));
      } catch {
        // best-effort
      }
    }
  }

  private saveState(next: GatekeeperState = this.state): void {
    fs.mkdirSync(this.runsDir, { recursive: true });
    const tmp = `${this.statePath}.tmp`;
    const payload = JSON.stringify(next, null, 2);
    fs.writeFileSync(tmp, payload, "utf8");
    try {
      fs.renameSync(tmp, this.statePath);
    } catch (err: unknown) {
      const code = (err as { code?: string }).code;
      // Windows / OneDrive / AV scanners can briefly hold state.json during atomic rename.
      if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
        fs.copyFileSync(tmp, this.statePath);
        try {
          fs.unlinkSync(tmp);
        } catch {
          // best-effort cleanup
        }
        return;
      }
      throw err;
    }
  }

  appendEvent(
    agent: AgentName | "system",
    event: string,
    extra: { issueKey?: string; step?: IssueStep; detail?: Record<string, unknown> } = {}
  ): RunEvent {
    const entry: RunEvent = {
      ts: new Date().toISOString(),
      runId: this.state.runId,
      agent,
      event,
      ...extra,
    };
    fs.mkdirSync(this.runsDir, { recursive: true });
    fs.appendFileSync(this.logPath, JSON.stringify(entry) + "\n", "utf8");
    return entry;
  }

  setRunStatus(
    status: GatekeeperState["status"],
    activeAgent: AgentName | null = null,
    activeIssueKey: string | null = null
  ): void {
    this.state.status = status;
    this.state.activeAgent = activeAgent;
    this.state.activeIssueKey = activeIssueKey;
    if (status === "completed" || status === "stopped") {
      this.state.stats.endedAt = new Date().toISOString();
      this.state.stats.nextPollAt = undefined;
    } else if (status === "running") {
      this.state.stats.endedAt = undefined;
    }
    this.saveState();
  }

  setShift(shiftEndsAt: string | null, mode: GatekeeperState["mode"]): void {
    this.state.mode = mode;
    this.state.shiftEndsAt = shiftEndsAt;
    this.saveState();
  }

  /** Marks the run as resumable after a restart and returns non-terminal issues. */
  recordResume(): IssueRecord[] {
    const resumable: IssueRecord[] = [];
    this.state.stats.resumedCount += 1;
    this.state.stats.lastResumedAt = new Date().toISOString();
    this.state.status = "running";
    for (const key of this.state.queueOrder) {
      const rec = this.state.issues[key];
      if (!rec) continue;
      if (TERMINAL_STEPS.has(rec.step)) continue;
      resumable.push(rec);
      this.appendEvent("system", "resumed", {
        issueKey: key,
        step: rec.step,
        detail: {
          retries: rec.retries,
          branch: rec.branch,
          tirionSessionId: rec.tirionSessionId,
        },
      });
    }
    this.saveState();
    return resumable;
  }

  upsertIssue(issue: SonarIssue, initialStep: IssueStep = "discovered"): IssueRecord {
    const existing = this.state.issues[issue.key];
    if (existing) return existing;
    const rec: IssueRecord = {
      issue,
      step: initialStep,
      retries: 0,
      updatedAt: new Date().toISOString(),
    };
    this.state.issues[issue.key] = rec;
    if (!this.state.queueOrder.includes(issue.key)) {
      this.state.queueOrder.push(issue.key);
    }
    this.saveState();
    this.appendEvent("scout", "issue.discovered", {
      issueKey: issue.key,
      step: initialStep,
      detail: { rule: issue.rule, file: issue.file, line: issue.line, type: issue.type },
    });
    return rec;
  }

  transition(
    issueKey: string,
    agent: AgentName,
    nextStep: IssueStep,
    patch: Partial<Omit<IssueRecord, "issue" | "step">> = {}
  ): IssueRecord {
    const rec = this.state.issues[issueKey];
    if (!rec) {
      throw new Error(`Unknown issue key in state: ${issueKey}`);
    }
    const prevStep = rec.step;
    Object.assign(rec, patch, {
      step: nextStep,
      updatedAt: new Date().toISOString(),
    });
    this.state.activeAgent = agent;
    this.state.activeIssueKey = issueKey;
    if (nextStep === "done") {
      this.state.stats.lastSuccessAt = new Date().toISOString();
    } else if ((nextStep === "fix_failed" || nextStep === "needs_human") && patch.lastError) {
      this.state.stats.lastError = patch.lastError;
      this.state.stats.lastErrorAt = new Date().toISOString();
    }
    this.saveState();
    this.appendEvent(agent, `step.${nextStep}`, {
      issueKey,
      step: nextStep,
      detail: { prevStep, ...patch },
    });
    return rec;
  }

  updateStats(patch: Partial<GatekeeperState["stats"]>): void {
    Object.assign(this.state.stats, patch);
    this.saveState();
  }

  readEvents(limit = 200, runId?: string): RunEvent[] {
    if (!fs.existsSync(this.logPath)) return [];
    const lines = fs
      .readFileSync(this.logPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean);
    const events: RunEvent[] = [];
    for (const line of lines) {
      try {
        const ev = JSON.parse(line) as RunEvent;
        if (runId && ev.runId !== runId) continue;
        events.push(ev);
      } catch {
        // Skip a torn last line from a hard kill.
      }
    }
    return events.slice(-limit);
  }

  isTerminal(step: IssueStep): boolean {
    return TERMINAL_STEPS.has(step);
  }
}
