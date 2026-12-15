import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";
import { z } from "zod";

import { jsonObjectSchema } from "../../../__tests__/helpers/json-object-schema.js";
import * as dbConnection from "../../../persistence/db-connection.js";
import {
  clearStoredDb,
  setStoredDb,
} from "../../../persistence/db-singleton.js";
import { ensureRecallLogsSchema } from "../../../persistence/migrations/337-move-memory-recall-logs-to-memory-db.js";
import { schema } from "../../../persistence/schema/index.js";
import {
  sampleConcepts,
  sampleConfig,
} from "./__tests__/fixtures/memory-v2-activation-fixtures.js";
import {
  backfillMemoryRecallLogMessageId,
  getMemoryRecallLogByMessageIds,
  normalizeTopCandidates,
  recordMemoryRecallLog,
} from "./memory-recall-log-store.js";
import {
  backfillMemoryV2ActivationMessageId,
  getMemoryV2ActivationLogByMessageIds,
  recordMemoryV2ActivationLog,
} from "./v2/activation-log-store.js";
import { getConceptFrequencySummary } from "./v2/concept-frequency.js";
import { extractOracleTurns } from "./v2/harness/oracle.js";
import { recordInjected } from "./v3/ever-injected-store.js";
import { planPrune } from "./v3/prune.js";

/**
 * Degraded-mode coverage for the relocated per-turn memory log tables: with
 * the dedicated memory database unavailable, writes are best-effort no-ops
 * and reads return empty/zero results — nothing throws mid-turn.
 *
 */

// listPages returns [] for a workspace with no concepts directory.
const WORKSPACE = "/tmp/memory-log-stores-degraded-nonexistent-workspace";

let memorySqliteSpy: ReturnType<typeof mockUnavailableMemory>;

function mockUnavailableMemory() {
  return spyOn(dbConnection, "getMemorySqlite").mockReturnValue(null);
}

describe("memory log stores without a memory database", () => {
  beforeEach(() => {
    memorySqliteSpy = mockUnavailableMemory();
  });

  afterEach(() => {
    memorySqliteSpy.mockRestore();
  });

  test("activation-log writes no-op and reads return null", () => {
    expect(() =>
      recordMemoryV2ActivationLog({
        conversationId: "conv-1",
        turn: 1,
        mode: "per-turn",
        concepts: sampleConcepts,
        config: sampleConfig,
      }),
    ).not.toThrow();
    expect(() =>
      backfillMemoryV2ActivationMessageId("conv-1", "msg-1"),
    ).not.toThrow();
    expect(getMemoryV2ActivationLogByMessageIds(["msg-1"])).toBeNull();
  });

  test("recall-log writes no-op and reads return null", () => {
    expect(() =>
      recordMemoryRecallLog({
        conversationId: "conv-1",
        enabled: true,
        degraded: false,
        semanticHits: 1,
        mergedCount: 1,
        selectedCount: 1,
        tier1Count: 1,
        tier2Count: 0,
        hybridSearchLatencyMs: 50,
        sparseVectorUsed: false,
        injectedTokens: 100,
        latencyMs: 80,
        topCandidatesJson: [],
      }),
    ).not.toThrow();
    expect(() =>
      backfillMemoryRecallLogMessageId("conv-1", "msg-1"),
    ).not.toThrow();
    expect(getMemoryRecallLogByMessageIds(["msg-1"])).toBeNull();
  });

  test("concept-frequency degrades to zero counts", async () => {
    const result = await getConceptFrequencySummary(WORKSPACE);
    expect(result.totals).toEqual({ logCount: 0, conceptOccurrences: 0 });
    expect(result.concepts).toEqual([]);
    expect(result.neverEvaluatedSlugs).toEqual([]);
  });

  test("oracle extraction returns no turns", () => {
    expect(extractOracleTurns(dbConnection.getDb())).toEqual([]);
  });
});

describe("memory-v3 prune valve without a memory database", () => {
  beforeEach(() => {
    memorySqliteSpy = mockUnavailableMemory();
  });

  afterEach(() => {
    memorySqliteSpy.mockRestore();
  });

  // The valve's candidate accounting (`memory_v3_injected_sections`) lives on
  // the memory connection too, degraded by the outer beforeEach. With no
  // resident candidates the valve cannot plan a prune, so it no-ops rather than
  // throwing.
  test("planPrune no-ops (returns null) when candidate accounting is unavailable", () => {
    // The record write is a no-op (memory DB down), so the valve reads no
    // resident entries.
    recordInjected(
      "conv-degraded-prune",
      [{ slug: "domain-a/page-old", key: "", bytes: 600 }],
      1_000,
    );

    let plan: ReturnType<typeof planPrune> | undefined;
    expect(() => {
      plan = planPrune(
        { maxResidentBytes: 1_000, targetResidentBytes: 500 },
        "conv-degraded-prune",
      );
    }).not.toThrow();
    expect(plan).toBeNull();
  });
});

/**
 * Tests for the memory recall-log store. The store reads and writes
 * `memory_recall_logs` over the dedicated memory connection, so each test
 * installs a fresh in-memory database into the `memory` singleton slot with
 * the relocated table's schema.
 */

let memorySqlite: Database;

describe("memory-recall-log-store", () => {
  beforeEach(() => {
    memorySqlite = new Database(":memory:");
    ensureRecallLogsSchema(memorySqlite);
    setStoredDb("memory", drizzle(memorySqlite, { schema }), () =>
      memorySqlite.close(),
    );
  });

  afterEach(() => {
    clearStoredDb("memory");
  });

  test("round-trip: record → backfill messageId → query by messageId", () => {
    const conversationId = "conv-1";
    const messageId = "msg-1";

    recordMemoryRecallLog({
      conversationId,
      enabled: true,
      degraded: false,
      provider: "anthropic",
      model: "claude-sonnet",
      degradationJson: { reason: "none" },
      semanticHits: 5,
      mergedCount: 3,
      selectedCount: 2,
      tier1Count: 1,
      tier2Count: 1,
      hybridSearchLatencyMs: 150,
      sparseVectorUsed: true,
      injectedTokens: 500,
      latencyMs: 200,
      topCandidatesJson: [{ id: "c1", score: 0.9 }],
      injectedText: "some memory context",
      reason: "user query matched memories",
      queryContext: "what is the weather like",
    });

    backfillMemoryRecallLogMessageId(conversationId, messageId);

    const result = getMemoryRecallLogByMessageIds([messageId]);
    expect(result).not.toBeNull();
    expect(result!.enabled).toBe(true);
    expect(result!.degraded).toBe(false);
    expect(result!.provider).toBe("anthropic");
    expect(result!.model).toBe("claude-sonnet");
    expect(result!.degradation).toEqual({ reason: "none" });
    expect(result!.semanticHits).toBe(5);
    expect(result!.mergedCount).toBe(3);
    expect(result!.selectedCount).toBe(2);
    expect(result!.tier1Count).toBe(1);
    expect(result!.tier2Count).toBe(1);
    expect(result!.hybridSearchLatencyMs).toBe(150);
    expect(result!.sparseVectorUsed).toBe(true);
    expect(result!.injectedTokens).toBe(500);
    expect(result!.latencyMs).toBe(200);
    expect(result!.topCandidates).toEqual([{ id: "c1", score: 0.9 }]);
    expect(result!.injectedText).toBe("some memory context");
    expect(result!.reason).toBe("user query matched memories");
    expect(result!.queryContext).toBe("what is the weather like");
  });

  test("queryContext defaults to null when omitted", () => {
    const conversationId = "conv-no-query-ctx";
    const messageId = "msg-no-query-ctx";

    recordMemoryRecallLog({
      conversationId,
      enabled: true,
      degraded: false,
      semanticHits: 1,
      mergedCount: 1,
      selectedCount: 1,
      tier1Count: 1,
      tier2Count: 0,
      hybridSearchLatencyMs: 50,
      sparseVectorUsed: false,
      injectedTokens: 100,
      latencyMs: 80,
      topCandidatesJson: [],
    });

    backfillMemoryRecallLogMessageId(conversationId, messageId);

    const result = getMemoryRecallLogByMessageIds([messageId]);
    expect(result).not.toBeNull();
    expect(result!.queryContext).toBeNull();
  });

  test("writes land in the memory connection", () => {
    recordMemoryRecallLog({
      conversationId: "conv-mem",
      enabled: true,
      degraded: false,
      semanticHits: 1,
      mergedCount: 1,
      selectedCount: 1,
      tier1Count: 1,
      tier2Count: 0,
      hybridSearchLatencyMs: 50,
      sparseVectorUsed: false,
      injectedTokens: 100,
      latencyMs: 80,
      topCandidatesJson: [],
    });
    const { n } = memorySqlite
      .query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM memory_recall_logs`)
      .get()!;
    expect(n).toBe(1);
  });

  test("returns null when no log exists for a messageId", () => {
    const result = getMemoryRecallLogByMessageIds(["nonexistent-msg"]);
    expect(result).toBeNull();
  });

  test("returns null for empty messageIds array", () => {
    const result = getMemoryRecallLogByMessageIds([]);
    expect(result).toBeNull();
  });

  test("backfill only updates rows with NULL messageId", () => {
    const conversationId = "conv-2";

    // Record first log and backfill with msg-a
    recordMemoryRecallLog({
      conversationId,
      enabled: true,
      degraded: false,
      semanticHits: 3,
      mergedCount: 2,
      selectedCount: 1,
      tier1Count: 1,
      tier2Count: 0,
      hybridSearchLatencyMs: 100,
      sparseVectorUsed: false,
      injectedTokens: 300,
      latencyMs: 150,
      topCandidatesJson: [],
    });
    backfillMemoryRecallLogMessageId(conversationId, "msg-a");

    // Record second log (messageId is still NULL)
    recordMemoryRecallLog({
      conversationId,
      enabled: true,
      degraded: true,
      degradationJson: { reason: "timeout" },
      semanticHits: 1,
      mergedCount: 1,
      selectedCount: 0,
      tier1Count: 0,
      tier2Count: 0,
      hybridSearchLatencyMs: 50,
      sparseVectorUsed: false,
      injectedTokens: 0,
      latencyMs: 80,
      topCandidatesJson: [],
    });

    // Backfill second log with msg-b
    backfillMemoryRecallLogMessageId(conversationId, "msg-b");

    // Verify first log still has msg-a
    const firstLog = getMemoryRecallLogByMessageIds(["msg-a"]);
    expect(firstLog).not.toBeNull();
    expect(firstLog!.degraded).toBe(false);

    // Verify second log has msg-b
    const secondLog = getMemoryRecallLogByMessageIds(["msg-b"]);
    expect(secondLog).not.toBeNull();
    expect(secondLog!.degraded).toBe(true);
  });

  test("normalizes SSE-event format candidates to inspector format on read", () => {
    const conversationId = "conv-normalize-sse";
    const messageId = "msg-normalize-sse";

    // Store candidates in SSE-event format (key/finalScore/semantic/recency/kind)
    recordMemoryRecallLog({
      conversationId,
      enabled: true,
      degraded: false,
      semanticHits: 2,
      mergedCount: 1,
      selectedCount: 1,
      tier1Count: 1,
      tier2Count: 0,
      hybridSearchLatencyMs: 100,
      sparseVectorUsed: false,
      injectedTokens: 200,
      latencyMs: 120,
      topCandidatesJson: [
        {
          key: "node-abc",
          finalScore: 0.85,
          semantic: 0.9,
          recency: 0.1,
          kind: "episode",
          type: "episodic",
        },
      ],
    });

    backfillMemoryRecallLogMessageId(conversationId, messageId);

    const result = getMemoryRecallLogByMessageIds([messageId]);
    expect(result).not.toBeNull();
    const candidates = z.array(jsonObjectSchema).parse(result!.topCandidates);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toEqual({
      nodeId: "node-abc",
      score: 0.85,
      semanticSimilarity: 0.9,
      recencyBoost: 0.1,
      type: "episodic",
    });
    // kind should be stripped
    expect(candidates[0]).not.toHaveProperty("kind");
    // Old field names should not be present
    expect(candidates[0]).not.toHaveProperty("key");
    expect(candidates[0]).not.toHaveProperty("finalScore");
    expect(candidates[0]).not.toHaveProperty("semantic");
    expect(candidates[0]).not.toHaveProperty("recency");
  });

  test("passes through candidates already in inspector format unchanged", () => {
    const conversationId = "conv-normalize-inspector";
    const messageId = "msg-normalize-inspector";

    // Store candidates already in inspector format (nodeId/score/semanticSimilarity/recencyBoost)
    recordMemoryRecallLog({
      conversationId,
      enabled: true,
      degraded: false,
      semanticHits: 1,
      mergedCount: 1,
      selectedCount: 1,
      tier1Count: 1,
      tier2Count: 0,
      hybridSearchLatencyMs: 80,
      sparseVectorUsed: false,
      injectedTokens: 100,
      latencyMs: 90,
      topCandidatesJson: [
        {
          nodeId: "node-xyz",
          score: 0.92,
          semanticSimilarity: 0.88,
          recencyBoost: 0.05,
          type: "semantic",
        },
      ],
    });

    backfillMemoryRecallLogMessageId(conversationId, messageId);

    const result = getMemoryRecallLogByMessageIds([messageId]);
    expect(result).not.toBeNull();
    const candidates = z.array(jsonObjectSchema).parse(result!.topCandidates);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toEqual({
      nodeId: "node-xyz",
      score: 0.92,
      semanticSimilarity: 0.88,
      recencyBoost: 0.05,
      type: "semantic",
    });
  });

  test("normalizeTopCandidates handles non-array input", () => {
    expect(normalizeTopCandidates(null)).toBeNull();
    expect(normalizeTopCandidates("not-an-array")).toBe("not-an-array");
    expect(normalizeTopCandidates(42)).toBe(42);
  });
});
