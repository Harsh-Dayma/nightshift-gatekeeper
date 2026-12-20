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

export class StateStore {
  readonly statePath: string;
  readonly logPath: string;
  state: GatekeeperState;

  constructor(readonly runsDir: string, runId?: string) {
    fs.mkdirSync(runsDir, { recursive: true });
    this.statePath = path.join(runsDir, "state.json");
    this.logPath = path.join(runsDir, "nightshift.jsonl");
    this.state = this.loadOrCreate(runId);
  }

  private loadOrCreate(runId?: string): GatekeeperState {
    if (fs.existsSync(this.statePath)) {
      const raw = fs.readFileSync(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as GatekeeperState;
      return parsed;
    }
    const fresh: GatekeeperState = {
      version: 1,
      runId: runId || `run-${new Date().toISOString().replace(/[:.]/g, "-")}`,
      status: "idle",
      activeAgent: null,
      activeIssueKey: null,
      stats: {
        startedAt: new Date().toISOString(),
        resumedCount: 0,
        tirionRuns: 0,
        tirionResumedSessions: 0,
        providerDrops: 0,
        totalTokens: 0,
        gateBefore: "UNKNOWN",
        gateAfter: "UNKNOWN",
        memoriesRecalled: 0,
        embeddingDegradedCount: 0,
      },
      issues: {},
      queueOrder: [],
    };
    this.saveState(fresh);
    return fresh;
  }

  private saveState(next: GatekeeperState = this.state): void {
    const tmp = `${this.statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
    fs.renameSync(tmp, this.statePath);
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
    fs.appendFileSync(this.logPath, JSON.stringify(entry) + "\n", "utf8");
    return entry;
  }

  setRunStatus(status: GatekeeperState["status"], activeAgent: AgentName | null = null, activeIssueKey: string | null = null): void {
    this.state.status = status;
    this.state.activeAgent = activeAgent;
    this.state.activeIssueKey = activeIssueKey;
    this.saveState();
  }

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
      detail: { rule: issue.rule, file: issue.file, line: issue.line },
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

  readEvents(limit = 200): RunEvent[] {
    if (!fs.existsSync(this.logPath)) return [];
    const lines = fs
      .readFileSync(this.logPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean);
    return lines
      .slice(-limit)
      .map((l) => {
        try {
          return JSON.parse(l) as RunEvent;
        } catch {
          return null;
        }
      })
      .filter((x): x is RunEvent => x !== null);
  }

  isTerminal(step: IssueStep): boolean {
    return TERMINAL_STEPS.has(step);
  }

  reset(): void {
    if (fs.existsSync(this.statePath)) fs.unlinkSync(this.statePath);
    if (fs.existsSync(this.logPath)) fs.unlinkSync(this.logPath);
    this.state = this.loadOrCreate();
  }
}
