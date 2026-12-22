import fs from "node:fs";
import path from "node:path";
import type { MemoryRecord } from "@future-agi/omega-memory";
import type { NightshiftConfig } from "../config.js";
import { buildCodeGraph, getBlastRadius, getTestsForFile } from "../memory/codegraph.js";
import { openNightshiftMemory } from "../memory/store.js";
import type { GatekeeperState, SonarIssue } from "../types.js";

export type GraphEntityKind = "sonar_rule" | "source_file" | "test_file" | "memory_card";

export interface UnifiedGraphNode {
  id: string;
  label: string;
  kind: GraphEntityKind;
  subtitle?: string;
  description?: string;
  source?: string;
  firstObservedAt?: string;
  lastObservedAt?: string;
  status?: string;
  blastRadius?: number;
  metrics: {
    issueCount?: number;
    dependentCount?: number;
    importCount?: number;
    testCount?: number;
    memoryCount?: number;
  };
  details: Record<string, unknown>;
}

export interface UnifiedGraphEdge {
  id: string;
  from: string;
  to: string;
  relation: "VIOLATES" | "IMPORTS" | "TESTS" | "RECORDED_FOR" | "ABOUT_RULE";
  label: string;
  status?: string;
}

export interface UnifiedGraphPayload {
  ontologyId: string;
  generatedAt: string;
  nodes: UnifiedGraphNode[];
  edges: UnifiedGraphEdge[];
  counts: {
    files: number;
    tests: number;
    rules: number;
    memories: number;
    edges: number;
  };
  memorySummary: {
    entityCount: number;
    relationCount: number;
    eventCount: number;
  };
  dataSources: string[];
  emptyReasons: string[];
}

function isTestFilePath(filePath: string): boolean {
  return (
    filePath.startsWith("test/") ||
    filePath.startsWith("tests/") ||
    filePath.includes("/test/") ||
    filePath.includes("/tests/") ||
    /\.(test|spec)\.(ts|js|mjs|cjs)$/.test(filePath)
  );
}

export async function buildUnifiedKnowledgeGraph(
  config: NightshiftConfig,
  liveState: GatekeeperState,
  backlogIssues: SonarIssue[] = []
): Promise<UnifiedGraphPayload> {
  const nodes = new Map<string, UnifiedGraphNode>();
  const edges = new Map<string, UnifiedGraphEdge>();
  const dataSources: string[] = [];
  const emptyReasons: string[] = [];

  const addEdge = (edge: Omit<UnifiedGraphEdge, "id">) => {
    const id = `${edge.from}|${edge.relation}|${edge.to}`;
    if (!edges.has(id)) edges.set(id, { id, ...edge });
  };

  // 1. Real AST/Import Code Graph from target repository
  const codeGraph = buildCodeGraph(config.targetRepoDir);
  if (codeGraph.files.length > 0) {
    dataSources.push(`Target Repo (${codeGraph.files.length} files)`);
  } else {
    emptyReasons.push(`No TypeScript/JavaScript files found in ${config.targetRepoDir}`);
  }

  for (const f of codeGraph.files) {
    const isTest = isTestFilePath(f);
    const kind: GraphEntityKind = isTest ? "test_file" : "source_file";
    const blast = getBlastRadius(codeGraph, f);
    const tests = getTestsForFile(codeGraph, f);
    const imps = codeGraph.imports[f] || [];
    const deps = codeGraph.dependents[f] || [];
    let fileMtime: string | undefined;
    let fileCtime: string | undefined;
    try {
      const st = fs.statSync(path.join(config.targetRepoDir, f));
      fileMtime = st.mtime.toISOString();
      fileCtime = (st.birthtime && st.birthtimeMs > 0 ? st.birthtime : st.ctime).toISOString();
    } catch {
      // ignore if virtual/missing
    }

    nodes.set(f, {
      id: f,
      label: path.posix.basename(f),
      kind,
      subtitle: f,
      source: "Target Repo AST (src/memory/codegraph.ts)",
      description: isTest
        ? `Test suite importing ${imps.length} module(s).`
        : `Source module with ${deps.length} dependent(s) and ${tests.length} linked test suite(s).`,
      firstObservedAt: fileCtime,
      lastObservedAt: fileMtime,
      blastRadius: blast,
      metrics: {
        blastRadius: blast,
        dependentCount: deps.length,
        importCount: imps.length,
        testCount: tests.length,
        issueCount: 0,
        memoryCount: 0,
      } as UnifiedGraphNode["metrics"] & { blastRadius: number },
      details: {
        path: f,
        imports: imps,
        dependents: deps,
        relatedTests: tests,
        blastRadius: blast,
      },
    });
  }

  for (const f of codeGraph.files) {
    const isTest = isTestFilePath(f);
    for (const imp of codeGraph.imports[f] || []) {
      if (!nodes.has(imp)) continue;
      addEdge({
        from: f,
        to: imp,
        relation: isTest ? "TESTS" : "IMPORTS",
        label: isTest ? "tests" : "imports",
      });
    }
  }

  // 2. Real SonarQube Issues (prefer active state issues, merge live backlog if idle/empty)
  const stateRecords = Object.values(liveState.issues);
  const issueItems: Array<{ issue: SonarIssue; step: string }> =
    stateRecords.length > 0
      ? stateRecords.map((r) => ({ issue: r.issue, step: r.step }))
      : backlogIssues.map((issue) => ({ issue, step: "backlog" }));

  if (issueItems.length > 0) {
    dataSources.push(
      stateRecords.length > 0
        ? `Active Run Queue (${stateRecords.length} issues)`
        : `SonarQube Cloud Backlog (${backlogIssues.length} issues)`
    );
  } else {
    emptyReasons.push("No unresolved SonarQube issues loaded yet.");
  }

  for (const { issue, step } of issueItems) {
    const ruleId = `rule:${issue.rule}`;
    if (!nodes.has(ruleId)) {
      nodes.set(ruleId, {
        id: ruleId,
        label: issue.rule,
        kind: "sonar_rule",
        subtitle: `${issue.type} · ${issue.severity}`,
        source: backlogIssues.length > 0 ? "SonarQube Cloud API" : "Gatekeeper Run Queue",
        description: issue.message,
        firstObservedAt: issue.creationDate || issue.updateDate,
        lastObservedAt: issue.updateDate || issue.creationDate,
        status: step,
        metrics: { issueCount: 0, memoryCount: 0 },
        details: {
          rule: issue.rule,
          type: issue.type,
          severity: issue.severity,
          issues: [],
        },
      });
    }
    const rNode = nodes.get(ruleId)!;
    rNode.metrics.issueCount = (rNode.metrics.issueCount || 0) + 1;
    const rIssues = (rNode.details.issues as Array<Record<string, unknown>>) || [];
    rIssues.push({
      key: issue.key,
      file: issue.file,
      line: issue.line,
      message: issue.message,
      severity: issue.severity,
      step,
    });

    if (!nodes.has(issue.file)) {
      nodes.set(issue.file, {
        id: issue.file,
        label: path.posix.basename(issue.file),
        kind: "source_file",
        subtitle: issue.file,
        blastRadius: 0,
        metrics: { issueCount: 0, dependentCount: 0, importCount: 0, testCount: 0, memoryCount: 0 },
        details: { path: issue.file, imports: [], dependents: [], relatedTests: [], blastRadius: 0 },
      });
    }
    const fNode = nodes.get(issue.file)!;
    fNode.metrics.issueCount = (fNode.metrics.issueCount || 0) + 1;
    if (!fNode.status || step !== "skipped") fNode.status = step;

    addEdge({
      from: issue.file,
      to: ruleId,
      relation: "VIOLATES",
      label: `violates (${step})`,
      status: step,
    });
  }

  // 3. Real Omega Memory Store + Knowledge Graph Index
  let memoryRecords: MemoryRecord[] = [];
  let memorySummary = { entityCount: 0, relationCount: 0, eventCount: 0 };
  let ontologyId = "nightshift-gatekeeper";

  if (fs.existsSync(config.memoryDbPath)) {
    try {
      const mem = await openNightshiftMemory({ ...config, geminiApiKey: "" });
      memoryRecords = await mem.listAll();
      ontologyId = mem.ontologyId;
      const sum = mem.graph.summary();
      memorySummary = {
        entityCount: sum.entityCount,
        relationCount: sum.relationCount,
        eventCount: sum.eventCount,
      };
      await mem.close();
    } catch (err) {
      emptyReasons.push(`Memory DB read warning: ${String(err)}`);
    }
  }

  if (memoryRecords.length > 0) {
    dataSources.push(`Omega Memory SQLite (${memoryRecords.length} cards)`);
  } else {
    emptyReasons.push("No Omega memory fix cards recorded in .memory/nightshift.db yet.");
  }

  for (const rec of memoryRecords.slice(-24)) {
    const meta = (rec.metadata || {}) as Record<string, unknown>;
    const outcome = String(meta.outcome || "unknown").toUpperCase();
    const rule = meta.rule ? String(meta.rule) : undefined;
    const file = meta.file ? String(meta.file) : undefined;
    const memId = `mem:${rec.id}`;

    nodes.set(memId, {
      id: memId,
      label: `${outcome} · ${rule || "card"}`,
      kind: "memory_card",
      subtitle: file || rec.createdAt.slice(0, 10),
      source: "Omega Memory SQLite (.memory/nightshift.db)",
      description: String(rec.content || "").split("\n")[0],
      firstObservedAt: rec.createdAt,
      lastObservedAt: rec.createdAt,
      status: outcome.toLowerCase(),
      metrics: {},
      details: {
        id: rec.id,
        outcome,
        rule,
        file,
        line: meta.line,
        issueKey: meta.issueKey,
        prNumber: meta.prNumber,
        createdAt: rec.createdAt,
        tags: rec.tags || [],
        content: rec.content,
      },
    });

    if (file && nodes.has(file)) {
      const fNode = nodes.get(file)!;
      fNode.metrics.memoryCount = (fNode.metrics.memoryCount || 0) + 1;
      addEdge({
        from: memId,
        to: file,
        relation: "RECORDED_FOR",
        label: outcome.toLowerCase(),
        status: outcome.toLowerCase(),
      });
    }
    if (rule) {
      const ruleId = `rule:${rule}`;
      if (nodes.has(ruleId)) {
        const rNode = nodes.get(ruleId)!;
        rNode.metrics.memoryCount = (rNode.metrics.memoryCount || 0) + 1;
        addEdge({
          from: memId,
          to: ruleId,
          relation: "ABOUT_RULE",
          label: `memory (${outcome.toLowerCase()})`,
          status: outcome.toLowerCase(),
        });
      }
    }
  }

  const allNodes = Array.from(nodes.values());
  const allEdges = Array.from(edges.values());

  return {
    ontologyId,
    generatedAt: new Date().toISOString(),
    nodes: allNodes,
    edges: allEdges,
    counts: {
      files: allNodes.filter((n) => n.kind === "source_file").length,
      tests: allNodes.filter((n) => n.kind === "test_file").length,
      rules: allNodes.filter((n) => n.kind === "sonar_rule").length,
      memories: allNodes.filter((n) => n.kind === "memory_card").length,
      edges: allEdges.length,
    },
    memorySummary,
    dataSources,
    emptyReasons,
  };
}
