import { beforeEach, describe, expect, test } from "bun:test";

import { captureLogs } from "../../../../../__tests__/helpers/capture-logs.js";
import {
  embeddingConfig,
  useEmbeddingRequests,
} from "../../../../../__tests__/helpers/embedding-requests.js";
import { useMemoryCollection } from "../../../../../__tests__/helpers/qdrant-requests.js";
import { setConfig } from "../../../../../__tests__/helpers/set-config.js";
import {
  AssistantConfig,
  AssistantConfigSchema,
} from "../../../../../config/schema.js";
import { initializeDb } from "../../../../../persistence/db-init.js";
import { createNode, getNode } from "../../graph/store.js";
import type { MemoryNode } from "../../graph/types.js";
import type { RecallSearchContext } from "../types.js";
import { searchMemorySource } from "./memory.js";

const embedCalls = useEmbeddingRequests({
  failure: () => (embedShouldThrow ? new Error("backend down") : null),
});

captureLogs((level, args) => {
  if (level === "warn") {
    warnCalls.push(args);
  }
});
const warnCalls: unknown[][] = [];
let embedShouldThrow = false;
let searchShouldThrow = false;
let searchHits: Array<{ nodeId: string; score: number; text: string }> = [];
const searchCalls: unknown[] = [];
function points(body: unknown) {
  searchCalls.push(body);
  if (searchShouldThrow) {
    throw new Error("qdrant unavailable");
  }
  return searchHits.map(({ nodeId, text, score }) => ({
    id: nodeId,
    score,
    payload: {
      target_type: "graph_node",
      target_id: nodeId,
      text,
      created_at: 1,
    },
  }));
}
useMemoryCollection({
  query(_name, body) {
    return { points: points(body) };
  },
  search(_name, body) {
    return points(body);
  },
});
describe("searchMemorySource", () => {
  beforeEach(async () => {
    await initializeDb();
    setConfig("memory", makeV2DisabledConfig().memory);
    warnCalls.length = 0;
    embedShouldThrow = false;
    searchShouldThrow = false;
    searchHits = [];
    searchCalls.length = 0;
  });

  test("hydrates graph hits into memory recall evidence", async () => {
    const first = makeNode({
      content: "Alice prefers concise deployment notes.",
      type: "semantic",
      created: 1_700_000_000_000,
      confidence: 0.8,
      significance: 0.7,
      lastAccessed: 111,
    });
    const second = makeNode({
      content: "Bob uses the release checklist before shipping.",
      type: "procedural",
      created: 1_700_000_100_000,
      confidence: 0.9,
      significance: 0.6,
      lastAccessed: 222,
    });
    searchHits = [
      { nodeId: second.id, score: 0.91, text: "release checklist" },
      { nodeId: first.id, score: 0.84, text: "deployment notes" },
    ];

    const result = await searchMemorySource("release notes", makeContext(), 4);

    expect(result.evidence).toEqual([
      {
        id: `memory:${second.id}`,
        source: "memory",
        title: "Procedural memory",
        locator: second.id,
        excerpt: "Bob uses the release checklist before shipping.",
        timestampMs: 1_700_000_100_000,
        score: 0.91,
        metadata: {
          confidence: 0.9,
          significance: 0.6,
          type: "procedural",
        },
      },
      {
        id: `memory:${first.id}`,
        source: "memory",
        title: "Semantic memory",
        locator: first.id,
        excerpt: "Alice prefers concise deployment notes.",
        timestampMs: 1_700_000_000_000,
        score: 0.84,
        metadata: {
          confidence: 0.8,
          significance: 0.7,
          type: "semantic",
        },
      },
    ]);
    expect(embedCalls).toEqual([["release notes"]]);
    expect(searchCalls[0]).toMatchObject({ limit: 4 });
    expect(getNode(first.id)?.lastAccessed).toBe(111);
    expect(getNode(second.id)?.lastAccessed).toBe(222);
  });

  test("an aborted query stops before graph search", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      searchMemorySource(
        "deployment checklist",
        makeContext({ signal: controller.signal }),
        3,
      ),
    ).rejects.toThrow();
    expect(searchCalls).toHaveLength(0);
  });
  test("filters gone memories after hydration", async () => {
    const live = makeNode({ content: "Live memory" });
    const gone = makeNode({ content: "Gone memory", fidelity: "gone" });
    searchHits = [
      { nodeId: live.id, score: 0.8, text: "live" },
      { nodeId: gone.id, score: 0.7, text: "gone" },
    ];

    const result = await searchMemorySource("memory", makeContext(), 10);

    expect(result.evidence.map((evidence) => evidence.locator)).toEqual([
      live.id,
    ]);
  });

  test("continues with dense search when the sparse vector is empty", async () => {
    searchHits = [
      {
        nodeId: makeNode({ content: "Dense-only match" }).id,
        score: 0.72,
        text: "",
      },
    ];

    const result = await searchMemorySource("   ", makeContext(), 5);

    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]).toHaveProperty("vector");
    expect(result.evidence.map((evidence) => evidence.excerpt)).toEqual([
      "Dense-only match",
    ]);
  });

  test("returns empty evidence and warns when embedding fails", async () => {
    embedShouldThrow = true;

    const result = await searchMemorySource("memory", makeContext(), 5);

    expect(result).toEqual({ evidence: [] });
    expect(searchCalls).toHaveLength(0);
    expect(warnCalls).toHaveLength(1);
    expect(String(warnCalls[0]?.[1])).toContain(
      "Failed to embed memory recall query",
    );
  });

  test("returns empty evidence and warns when graph search fails", async () => {
    searchShouldThrow = true;

    const result = await searchMemorySource("memory", makeContext(), 5);

    expect(result).toEqual({ evidence: [] });
    expect(warnCalls).toHaveLength(1);
    expect(String(warnCalls[0]?.[1])).toContain(
      "Failed to search memory graph for recall",
    );
  });

  test("routes to v2 source when memory.v2.enabled is on", async () => {
    await Bun.write(
      makeContext().workingDir + "/memory/concepts/alice.md",
      "---\nedges: []\nref_files: []\n---\nAlice likes chess.",
    );
    const result = await searchMemorySource(
      "alice",
      makeContext({
        config: makeV2EnabledConfig(),
      }),
      6,
    );

    expect(result.evidence.map((e) => e.locator)).toEqual([
      "memory/concepts/alice.md:5",
    ]);
  });

  test("stays on legacy path when memory.v2.enabled is off", async () => {
    searchHits = [
      { nodeId: makeNode({ content: "Legacy hit" }).id, score: 0.7, text: "" },
    ];

    await searchMemorySource(
      "alice",
      makeContext({ config: makeV2DisabledConfig() }),
      5,
    );

    expect(searchCalls).toHaveLength(1);
  });
});

function makeV2EnabledConfig(): AssistantConfig {
  return AssistantConfigSchema.parse({
    memory: { ...embeddingConfig, v3: { live: false }, v2: { enabled: true } },
  });
}

function makeV2DisabledConfig(): AssistantConfig {
  return AssistantConfigSchema.parse({
    memory: { ...embeddingConfig, v3: { live: false }, v2: { enabled: false } },
  });
}

function makeContext(
  overrides: Partial<RecallSearchContext> = {},
): RecallSearchContext {
  return {
    workingDir: process.env.CADET_WORKSPACE_DIR!,
    conversationId: "conv-123",
    config: AssistantConfigSchema.parse({
      memory: {
        ...embeddingConfig,
        v3: { live: false },
        v2: { enabled: false },
      },
    }),
    ...overrides,
  };
}

function makeNode(overrides: Partial<MemoryNode> = {}): MemoryNode {
  const now = 1_700_000_000_000;
  return createNode({
    content: "Memory content",
    type: "semantic",
    created: now,
    lastAccessed: now,
    lastConsolidated: now,
    eventDate: null,
    emotionalCharge: {
      valence: 0,
      intensity: 0,
      decayCurve: "linear",
      decayRate: 0,
      originalIntensity: 0,
    },
    fidelity: "clear",
    confidence: 0.75,
    significance: 0.5,
    stability: 1,
    reinforcementCount: 0,
    lastReinforced: now,
    sourceConversations: ["conv-123"],
    sourceType: "direct",
    narrativeRole: null,
    partOfStory: null,
    imageRefs: null,
    ...overrides,
  });
}
