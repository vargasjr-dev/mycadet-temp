import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { setConfig } from "../../__tests__/helpers/set-config.js";
import { AssistantConfigSchema } from "../../config/schema.js";
import type { SparseEmbedding } from "./embedding-types.js";
import { _resetQdrantBreaker } from "./qdrant-circuit-breaker.js";

// ---------------------------------------------------------------------------
// Boundary mocks. This file runs in its own Bun process (see scripts/test.ts),
// so mock.module here cannot leak into other test files. The fake Qdrant
// honors the same (target_type, target_id, plugin) scoping the real client
// enforces, so cross-plugin isolation is actually exercised.
// ---------------------------------------------------------------------------

interface StoredPoint {
  target_type: string;
  target_id: string;
  plugin?: string;
  [k: string]: unknown;
}
interface UpsertCall {
  targetType: string;
  targetId: string;
  payload: Record<string, unknown>;
  sparse?: SparseEmbedding;
}

const calls: {
  upserts: UpsertCall[];
  hybrid: Array<{ filter?: unknown }>;
  search: Array<{ limit: number; filter: unknown }>;
  get: Array<{ targetId: string; plugin?: string }>;
  deleteScoped: Array<{ targetId: string; plugin: string }>;
  deletePlugin: string[];
} = {
  upserts: [],
  hybrid: [],
  search: [],
  get: [],
  deleteScoped: [],
  deletePlugin: [],
};
// Keyed by the (globally unique, namespace-qualified) target_id.
const store = new Map<string, StoredPoint>();

const mustFilterSchema = z.object({
  must: z
    .array(
      z.object({
        key: z.string(),
        match: z.object({ value: z.unknown() }),
      }),
    )
    .optional(),
});

function mustValue(filter: unknown, key: string): unknown {
  return mustFilterSchema
    .parse(filter ?? {})
    .must?.find((clause) => clause.key === key)?.match.value;
}

function pointsMatchingFilter(filter: unknown): StoredPoint[] {
  const tt = mustValue(filter, "target_type");
  const plugin = mustValue(filter, "plugin");
  return [...store.values()].filter(
    (p) =>
      (tt === undefined || p.target_type === tt) &&
      (plugin === undefined || p.plugin === plugin),
  );
}

const fakeQdrant = {
  async upsert(
    targetType: string,
    targetId: string,
    _vector: number[],
    payload: Record<string, unknown>,
    sparse?: SparseEmbedding,
  ) {
    calls.upserts.push({ targetType, targetId, payload, sparse });
    store.set(targetId, {
      target_type: targetType,
      target_id: targetId,
      ...payload,
    });
    return targetId;
  },
  async hybridSearch(params: { filter?: unknown }) {
    calls.hybrid.push({ filter: params.filter });
    return pointsMatchingFilter(params.filter).map((p) => ({
      id: p.target_id,
      score: 0.9,
      payload: p,
    }));
  },
  async search(_vector: number[], limit: number, filter: unknown) {
    calls.search.push({ limit, filter });
    return pointsMatchingFilter(filter).map((p) => ({
      id: p.target_id,
      score: 0.5,
      payload: p,
    }));
  },
  async getByTarget(
    targetType: string,
    targetId: string,
    opts?: { plugin?: string },
  ) {
    calls.get.push({ targetId, plugin: opts?.plugin });
    const p = store.get(targetId);
    if (!p || p.target_type !== targetType) {
      return null;
    }
    if (opts?.plugin !== undefined && p.plugin !== opts.plugin) {
      return null;
    }
    return { id: targetId, payload: p };
  },
  async deleteByTargetAndPlugin(
    targetType: string,
    targetId: string,
    plugin: string,
  ) {
    calls.deleteScoped.push({ targetId, plugin });
    const p = store.get(targetId);
    if (p && p.target_type === targetType && p.plugin === plugin) {
      store.delete(targetId);
    }
  },
  async deleteByPlugin(plugin: string) {
    calls.deletePlugin.push(plugin);
    for (const [k, p] of [...store.entries()]) {
      if (p.plugin === plugin) {
        store.delete(k);
      }
    }
  },
};

interface InitCall {
  url: string;
  collection: string;
  vectorSize: number;
  onDisk: boolean;
  quantization: string;
  embeddingModel?: string;
}

/** Stands in for the module singleton in `qdrant-client.ts`: null until set. */
let instance: typeof fakeQdrant | null = null;

mock.module("./qdrant-client.js", () => ({
  getQdrantClient: () => {
    if (!instance) {
      throw new Error("Qdrant client not initialized. Call initQdrantClient()");
    }
    return instance;
  },
  initQdrantClient: (cfg: InitCall) => {
    initCalls.push(cfg);
    instance = fakeQdrant;
    return instance;
  },
  resolveQdrantUrl: () => "http://127.0.0.1:7777",
}));
/** The workspace config `getConfig()` returns; mutated to simulate a reload. */
const baseConfig = AssistantConfigSchema.parse({
  memory: {
    qdrant: {
      collection: "cadet_memory",
      vectorSize: 768,
      onDisk: true,
      quantization: "scalar",
    },
    embeddings: { provider: "gemini", geminiModel: "test-embed-model" },
  },
});

let liveConfig = baseConfig;
const initCalls: InitCall[] = [];
mock.module("./embed.js", () => ({
  embedWithRetry: async () => ({
    provider: "gemini",
    model: liveConfig.memory.embeddings.geminiModel,
    vectors: [[0.1, 0.2, 0.3]],
  }),
}));
mock.module("./embedding-backend.js", () => ({
  selectEmbeddingBackend: async () => ({
    backend: {
      provider: "gemini",
      model: liveConfig.memory.embeddings.geminiModel,
    },
    reason: null,
  }),
  getMemoryBackendStatus: async () => ({
    enabled: true,
    degraded: false,
    provider: "gemini",
    model: liveConfig.memory.embeddings.geminiModel,
    reason: null,
  }),
  // Mirror the real encoder: text with word chars yields a non-empty sparse
  // vector; a whitespace/punctuation-only string yields an empty one (which
  // drives the dense-only query fallback).
  generateSparseEmbedding: (text: string): SparseEmbedding =>
    /[\p{L}\p{N}]/u.test(text)
      ? { indices: [1, 2], values: [0.5, 0.5] }
      : { indices: [], values: [] },
}));

const {
  computeEmbedding,
  indexDocument,
  queryIndex,
  getDocument,
  removeDocument,
  purgeEmbeddingsForPlugin,
} = await import("./plugin-index.js");

// A stand-in config; every host boundary that reads it is mocked above.
const CONFIG = AssistantConfigSchema.parse({});

beforeEach(() => {
  _resetQdrantBreaker();
  store.clear();
  instance = null;
  initCalls.length = 0;
  liveConfig = baseConfig;
  setConfig("memory", liveConfig.memory);
  calls.upserts.length = 0;
  calls.hybrid.length = 0;
  calls.search.length = 0;
  calls.get.length = 0;
  calls.deleteScoped.length = 0;
  calls.deletePlugin.length = 0;
});

afterAll(() => {
  mock.restore();
});

describe("compute-only", () => {
  test("computeEmbedding returns the dense vector with provenance", async () => {
    const result = await computeEmbedding(CONFIG, "hello world");
    expect(result.vector).toEqual([0.1, 0.2, 0.3]);
    expect(result.provider).toBe("gemini");
    expect(result.model).toBe("test-embed-model");
    expect(result.dimensions).toBe(3);
    // Compute-only: nothing is persisted.
    expect(calls.upserts).toHaveLength(0);
  });

  test("indexDocument reuses a caller-supplied documentId (update path)", async () => {
    const first = await indexDocument(CONFIG, "ledger", "v1", {
      documentId: "fixed-id",
    });
    const second = await indexDocument(CONFIG, "ledger", "v2", {
      documentId: "fixed-id",
    });
    expect(first.documentId).toBe("fixed-id");
    expect(second.documentId).toBe("fixed-id");
    expect(calls.upserts.map((u) => u.targetId)).toEqual([
      "ledger:fixed-id",
      "ledger:fixed-id",
    ]);
  });

  test("two plugins can share a documentId without colliding", async () => {
    await indexDocument(CONFIG, "ledger", "ledger note", {
      documentId: "shared",
    });
    await indexDocument(CONFIG, "drive", "drive note", {
      documentId: "shared",
    });
    // Distinct namespace-qualified points, not one overwritten point.
    expect(store.size).toBe(2);
    const ledgerDoc = await getDocument("ledger", "shared");
    const driveDoc = await getDocument("drive", "shared");
    expect(ledgerDoc?.text).toBe("ledger note");
    expect(driveDoc?.text).toBe("drive note");
  });

  test("queryIndex hybrid-searches scoped to the calling plugin", async () => {
    await indexDocument(CONFIG, "ledger", "budget call", {
      metadata: { rowId: "row-1" },
    });
    const hits = await queryIndex(CONFIG, "ledger", "budget");
    expect(calls.hybrid).toHaveLength(1);
    const filter = mustFilterSchema.parse(calls.hybrid[0].filter);
    expect(filter.must).toEqual(
      expect.arrayContaining([
        { key: "target_type", match: { value: "plugin_index" } },
        { key: "plugin", match: { value: "ledger" } },
      ]),
    );
    expect(hits[0]).toMatchObject({
      documentId: expect.any(String),
      text: "budget call",
      metadata: { rowId: "row-1" },
    });
  });

  test("queryIndex only returns the calling plugin's documents", async () => {
    await indexDocument(CONFIG, "ledger", "budget call", { documentId: "a" });
    await indexDocument(CONFIG, "drive", "budget report", { documentId: "b" });
    const hits = await queryIndex(CONFIG, "ledger", "budget");
    expect(hits.map((h) => h.documentId)).toEqual(["a"]);
  });

  test("queryIndex falls back to dense-only when the query has no tokens", async () => {
    await indexDocument(CONFIG, "ledger", "budget call");
    await queryIndex(CONFIG, "ledger", "   ");
    expect(calls.hybrid).toHaveLength(0);
    expect(calls.search).toHaveLength(1);
  });

  test("getDocument is scoped: one plugin cannot read another's document", async () => {
    const { documentId } = await indexDocument(CONFIG, "ledger", "secret note");
    // Owner can read it back.
    const own = await getDocument("ledger", documentId);
    expect(own?.text).toBe("secret note");
    // A different plugin guessing the id gets nothing (plugin-scoped filter).
    const other = await getDocument("evil", documentId);
    expect(other).toBeNull();
    expect(calls.get.at(-1)).toEqual({
      targetId: `evil:${documentId}`,
      plugin: "evil",
    });
  });

  test("removeDocument deletes scoped to the calling plugin", async () => {
    const { documentId } = await indexDocument(CONFIG, "ledger", "note");
    await removeDocument("ledger", documentId);
    expect(calls.deleteScoped).toEqual([
      { targetId: `ledger:${documentId}`, plugin: "ledger" },
    ]);
    expect(await getDocument("ledger", documentId)).toBeNull();
  });

  test("purgeEmbeddingsForPlugin drops the whole plugin namespace", async () => {
    await indexDocument(CONFIG, "ledger", "a");
    await indexDocument(CONFIG, "ledger", "b");
    await indexDocument(CONFIG, "other", "c");
    await purgeEmbeddingsForPlugin("ledger");
    expect(calls.deletePlugin).toEqual(["ledger"]);
    // The other plugin's document survives.
    expect([...store.values()].map((p) => p.plugin)).toEqual(["other"]);
  });
});

describe("plugin index without a pre-initialized Qdrant client", () => {
  test("indexDocument initializes the client from config instead of throwing", async () => {
    const res = await indexDocument(liveConfig, "ledger", "Morning coffee");

    expect(res.documentId).toBeTruthy();
    expect(calls.upserts).toMatchObject([
      { targetType: "plugin_index", targetId: `ledger:${res.documentId}` },
    ]);
    // Same shared collection, same dimension, and the dense model identity so
    // the collection keeps its create/migrate semantics.
    expect(initCalls).toEqual([
      {
        url: "http://127.0.0.1:7777",
        collection: "cadet_memory",
        vectorSize: 768,
        onDisk: true,
        quantization: "scalar",
        embeddingModel: "gemini:test-embed-model",
      },
    ]);
  });

  test("query/get/remove also work without a pre-initialized client", async () => {
    await expect(queryIndex(liveConfig, "ledger", "coffee")).resolves.toEqual(
      [],
    );
    await expect(getDocument("ledger", "doc-1")).resolves.toBeNull();
    await expect(removeDocument("ledger", "doc-1")).resolves.toBeUndefined();

    expect(calls.get).toMatchObject([{ targetId: "ledger:doc-1" }]);
    expect(calls.deleteScoped).toMatchObject([{ targetId: "ledger:doc-1" }]);
  });

  test("an unchanged config reuses the client instead of rebuilding it", async () => {
    await indexDocument(liveConfig, "ledger", "one");
    await indexDocument(liveConfig, "ledger", "two");
    await getDocument("ledger", "doc-1");

    expect(calls.upserts).toHaveLength(2);
    expect(initCalls).toHaveLength(1);
  });

  test("a live embedding-config change rebuilds the client", async () => {
    await indexDocument(liveConfig, "ledger", "before");
    expect(initCalls).toHaveLength(1);
    initCalls.length = 0;

    // A model swap at the same dimension: the client's captured model identity
    // is now wrong, so reusing it would mix two models' vectors in one
    // collection without tripping the sentinel migration.
    liveConfig = {
      ...liveConfig,
      memory: {
        ...liveConfig.memory,
        embeddings: {
          ...liveConfig.memory.embeddings,
          geminiModel: "swapped-embed-model",
        },
      },
    };
    setConfig("memory", liveConfig.memory);
    await indexDocument(liveConfig, "ledger", "after");

    expect(initCalls).toEqual([
      {
        url: "http://127.0.0.1:7777",
        collection: "cadet_memory",
        vectorSize: 768,
        onDisk: true,
        quantization: "scalar",
        embeddingModel: "gemini:swapped-embed-model",
      },
    ]);
  });

  test("a dimension change rebuilds the client", async () => {
    await indexDocument(liveConfig, "ledger", "before");
    initCalls.length = 0;
    liveConfig = {
      ...liveConfig,
      memory: {
        ...liveConfig.memory,
        qdrant: { ...liveConfig.memory.qdrant, vectorSize: 1536 },
      },
    };
    setConfig("memory", liveConfig.memory);
    await indexDocument(liveConfig, "ledger", "resized");

    expect(initCalls).toHaveLength(1);
    expect(initCalls[0].vectorSize).toBe(1536);
  });
});
