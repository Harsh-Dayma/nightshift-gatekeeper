export type IssueStep =
  | "discovered"
  | "triaged"
  | "branch_created"
  | "fix_attempted"
  | "tests_passed"
  | "scan_passed"
  | "pr_opened"
  | "done"
  | "fix_failed"
  | "needs_human"
  | "skipped";

export type AgentName = "scout" | "fixer" | "verifier" | "chronicler";

export interface SonarIssue {
  key: string;
  rule: string;
  severity: "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO";
  type: "BUG" | "VULNERABILITY" | "CODE_SMELL" | "SECURITY_HOTSPOT";
  component: string;
  file: string;
  line: number;
  message: string;
  effort?: string;
}

export interface IssueRecord {
  issue: SonarIssue;
  step: IssueStep;
  retries: number;
  branch?: string;
  prNumber?: number;
  prUrl?: string;
  tirionSessionId?: string;
  lastError?: string;
  skipReason?: string;
  blastRadius?: number;
  relatedTests?: string[];
  recalledHints?: string[];
  tokensUsed?: number;
  updatedAt: string;
}

export interface RunStats {
  startedAt: string;
  lastResumedAt?: string;
  resumedCount: number;
  tirionRuns: number;
  tirionResumedSessions: number;
  providerDrops: number;
  totalTokens: number;
  gateBefore: "OK" | "ERROR" | "NONE" | "UNKNOWN";
  gateAfter: "OK" | "ERROR" | "NONE" | "UNKNOWN";
  memoriesRecalled: number;
  embeddingDegradedCount: number;
}

export interface GatekeeperState {
  version: 1;
  runId: string;
  status: "idle" | "running" | "completed" | "stopped";
  activeAgent: AgentName | null;
  activeIssueKey: string | null;
  stats: RunStats;
  issues: Record<string, IssueRecord>;
  queueOrder: string[];
}

export interface RunEvent {
  ts: string;
  runId: string;
  agent: AgentName | "system";
  event: string;
  issueKey?: string;
  step?: IssueStep;
  detail?: Record<string, unknown>;
}

export interface FixCardInput {
  issueKey: string;
  rule: string;
  file: string;
  line: number;
  message: string;
  outcome: "fixed" | "failed" | "skipped";
  summary: string;
  testsSummary?: string;
  gateStatus?: string;
  prNumber?: number;
  error?: string;
}
