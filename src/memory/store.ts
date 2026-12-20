import fs from "node:fs";
import path from "node:path";
import { createGeminiEmbedder } from "@future-agi/omega-core";
import { SqliteVectorMemoryStore } from "@future-agi/omega-memory";
import {
  createMemoryGraphIndex,
  MEMORY_GRAPH_UNGATED,
  memoryRecordGraphSources,
  type MemoryGraphIndex,
} from "@future-agi/omega-memory/graph";
import type { MemoryRecord, MemorySearchResult } from "@future-agi/omega-memory";
import type { NightshiftConfig } from "../config.js";
import type { FixCardInput } from "../types.js";
import { buildNightshiftOntology } from "./ontology.js";

export interface NightshiftMemory {
  store: SqliteVectorMemoryStore;
  graph: MemoryGraphIndex;
  workspaceId: string;
  embedderEnabled: boolean;
  ontologyId: string;
  recordFixCard(card: FixCardInput): Promise<MemoryRecord>;
  recallSimilarFixes(query: string, limit?: number): Promise<MemorySearchResult[]>;
  countPriorFailures(rule: string, file: string): Promise<number>;
  expandGraph(query: string): Promise<{
    entities: Array<{ name: string; kind: string; score: number }>;
    hits: Array<{ sourceId: string; viaEntity: string; score: number }>;
  }>;
  listAll(): Promise<MemoryRecord[]>;
  close(): Promise<void>;
}

function formatFixCard(card: FixCardInput): string {
  const ts = new Date().toISOString();
  const outcomeLabel = card.outcome.toUpperCase();
  const lines = [
    `Fix attempt ${ts} | rule ${card.rule} | file ${card.file}:${card.line} | issue ${card.issueKey} | outcome ${outcomeLabel}`,
    `Message: ${card.message}`,
    `Change: ${card.summary}`,
  ];
  if (card.testsSummary) lines.push(`Tests: ${card.testsSummary}`);
  if (card.gateStatus) lines.push(`Quality gate: ${card.gateStatus}`);
  if (card.prNumber) lines.push(`PR: #${card.prNumber}`);
  if (card.error) lines.push(`Error: ${card.error}`);
  return lines.join("\n");
}

export async function openNightshiftMemory(
  config: NightshiftConfig,
  onDegraded?: (reason: string) => void
): Promise<NightshiftMemory> {
  fs.mkdirSync(path.dirname(config.memoryDbPath), { recursive: true });

  const ontology = buildNightshiftOntology();
  const workspaceId = config.sonarProjectKey || "nightshift-target";
  let embedderEnabled = false;
  let store: SqliteVectorMemoryStore;

  if (config.geminiApiKey) {
    try {
      const embedder = createGeminiEmbedder({
        apiKey: config.geminiApiKey,
        model: config.embedModel,
        dimensions: config.embedDimensions,
        onFallback: (reason) => {
          onDegraded?.(reason);
        },
      });
      store = await SqliteVectorMemoryStore.open(config.memoryDbPath, { embedder });
      embedderEnabled = true;
    } catch (err) {
      onDegraded?.(`Gemini embedder init failed (${String(err)}); using lexical+graph legs.`);
      store = await SqliteVectorMemoryStore.open(config.memoryDbPath);
    }
  } else {
    store = await SqliteVectorMemoryStore.open(config.memoryDbPath);
  }

  const graph = createMemoryGraphIndex();
  const existing = (await store.list("workspace")).filter((r) => r.workspaceId === workspaceId);
  if (existing.length > 0) {
    await graph.ingest(memoryRecordGraphSources(existing));
  }

  return {
    store,
    graph,
    workspaceId,
    embedderEnabled,
    ontologyId: ontology.id,

    async recordFixCard(card: FixCardInput): Promise<MemoryRecord> {
      const importance =
        card.outcome === "failed" ? 0.95 : card.outcome === "fixed" ? 0.85 : 0.6;
      const tags = [
        "fix-attempt",
        `rule:${card.rule}`,
        `file:${card.file}`,
        `issue:${card.issueKey}`,
        `outcome:${card.outcome}`,
      ];
      const rec = await store.put({
        scope: "workspace",
        workspaceId,
        content: formatFixCard(card),
        tags,
        importance,
        metadata: {
          issueKey: card.issueKey,
          rule: card.rule,
          file: card.file,
          line: card.line,
          outcome: card.outcome,
          prNumber: card.prNumber ?? null,
          ontology: ontology.id,
        },
      });
      if (embedderEnabled) {
        try {
          await store.indexVectors();
        } catch (err) {
          onDegraded?.(`indexVectors degraded: ${String(err)}`);
        }
      }
      await graph.ingest(memoryRecordGraphSources([rec]));
      return rec;
    },

    async recallSimilarFixes(query: string, limit = 3): Promise<MemorySearchResult[]> {
      const hits = await store.search({
        text: query,
        scopes: ["workspace"],
        workspaceId,
        limit: limit * 3,
      });
      return hits
        .filter((h) => h.record.tags?.includes("outcome:fixed"))
        .slice(0, limit);
    },

    async countPriorFailures(rule: string, file: string): Promise<number> {
      const all = (await store.list("workspace")).filter((r) => r.workspaceId === workspaceId);
      return all.filter(
        (r) =>
          r.tags?.includes("outcome:failed") &&
          r.tags?.includes(`rule:${rule}`) &&
          r.tags?.includes(`file:${file}`)
      ).length;
    },

    async expandGraph(query: string) {
      const expansion = await graph.expand(query, {
        depth: 2,
        hopDecay: 0.5,
        visibility: MEMORY_GRAPH_UNGATED,
      });
      return {
        entities: expansion.entities.map((e) => ({
          name: e.name,
          kind: graph.entity(e.entityId)?.kind || "entity",
          score: e.score,
        })),
        hits: expansion.events.map((ev) => ({
          sourceId: ev.eventId,
          viaEntity: ev.viaEntityId,
          score: ev.score,
        })),
      };
    },

    async listAll(): Promise<MemoryRecord[]> {
      return (await store.list("workspace")).filter((r) => r.workspaceId === workspaceId);
    },

    async close(): Promise<void> {
      await store.close();
    },
  };
}
