import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import {
  embeddingConfig,
  useEmbeddingRequests,
} from "../../__tests__/helpers/embedding-requests.js";
import {
  qdrantFilterValues,
  useQdrantRequests,
} from "../../__tests__/helpers/qdrant-requests.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { AssistantConfigSchema } from "../../config/schema.js";
import { runInPluginContext } from "../../plugins/plugin-execution-context.js";
import * as facade from "./plugin-facade.js";
import { _resetQdrantBreaker } from "./qdrant-circuit-breaker.js";

useEmbeddingRequests({
  vectors: (inputs) =>
    inputs.map(() =>
      liveConfig.memory.qdrant.vectorSize === 4
        ? [0.1, 0.2, 0.3, 0.4]
        : [0.1, 0.2, 0.3],
    ),
});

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

const collections: unknown[] = [];
const models: string[] = [];
const request = z.object({ filter: z.unknown(), limit: z.number() });
const batch = z.object({
  points: z.array(
    z.object({
      payload: z.looseObject({
        target_type: z.string(),
        target_id: z.string(),
        plugin: z.string().optional(),
      }),
    }),
  ),
});
function results(filter: unknown) {
  return pointsMatchingFilter(filter).map((payload) => ({
    payload,
    score: 0.9,
    id: payload.target_id,
  }));
}
useQdrantRequests({
  collectionExists: () => ({ exists: false }),
  createCollection(name, body) {
    collections.push({ name, body });
  },
  createPayloadIndex: () => true,
  updateCollection: () => true,
  retrieve: () => [],
  upsert(_name, body) {
    const sentinel = z
      .object({
        points: z.array(
          z.object({ payload: z.object({ embedding_model: z.string() }) }),
        ),
      })
      .safeParse(body);
    if (sentinel.success) {
      models.push(sentinel.data.points[0].payload.embedding_model);
      return;
    }
    for (const { payload } of batch.parse(body).points) {
      store.set(payload.target_id, payload);
      calls.upserts.push({
        targetType: payload.target_type,
        targetId: payload.target_id,
        payload,
      });
    }
  },
  query(_name, body) {
    const { filter } = request.parse(body);
    calls.hybrid.push({ filter });
    return { points: results(filter) };
  },
  search(_name, body) {
    const { limit, filter } = request.parse(body);
    calls.search.push({ limit, filter });
    return results(filter);
  },
  scroll(_name, body) {
    const {
      target_id: targetId,
      plugin,
      target_type,
    } = qdrantFilterValues(body);
    calls.get.push({ targetId, plugin });
    const payload = store.get(targetId);
    return {
      points:
        payload?.plugin === plugin && payload?.target_type === target_type
          ? [{ id: targetId, payload }]
          : [],
    };
  },
  delete(_name, body) {
    const {
      target_id: targetId,
      plugin,
      target_type,
    } = qdrantFilterValues(body);
    if (targetId) {
      calls.deleteScoped.push({ targetId, plugin });
    } else {
      calls.deletePlugin.push(plugin);
    }
    for (const [key, p] of store) {
      if (
        p.plugin === plugin &&
        (!targetId || (key === targetId && p.target_type === target_type))
      ) {
        store.delete(key);
      }
    }
  },
});
/** The workspace config `getConfig()` returns; mutated to simulate a reload. */
const baseConfig = AssistantConfigSchema.parse({
  memory: {
    qdrant: {
      collection: "cadet_memory",
      vectorSize: 3,
      onDisk: true,
      quantization: "scalar",
    },
    embeddings: {
      ...embeddingConfig.embeddings,
      customModel: "test-embed-model",
    },
  },
});

let liveConfig = baseConfig;

const {
  computeEmbedding,
  indexDocument,
  queryIndex,
  getDocument,
  removeDocument,
  purgeEmbeddingsForPlugin,
} = await import("./plugin-index.js");

const CONFIG = baseConfig;
let collectionNumber = 0;

beforeEach(() => {
  _resetQdrantBreaker();
  store.clear();

  collections.length = 0;
  models.length = 0;
  liveConfig = AssistantConfigSchema.parse({
    memory: {
      ...baseConfig.memory,
      qdrant: {
        ...baseConfig.memory.qdrant,
        collection: "cadet_memory_" + ++collectionNumber,
      },
    },
  });
  setConfig("memory", liveConfig.memory);
  calls.upserts.length = 0;
  calls.hybrid.length = 0;
  calls.search.length = 0;
  calls.get.length = 0;
  calls.deleteScoped.length = 0;
  calls.deletePlugin.length = 0;
});

describe("compute-only", () => {
  test("computeEmbedding returns the dense vector with provenance", async () => {
    const result = await computeEmbedding(CONFIG, "hello world");
    expect(result.vector).toEqual([0.1, 0.2, 0.3]);
    expect(result.provider).toBe("custom");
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
    expect(models).toEqual(["custom:test-embed-model"]);
    expect(collections).toMatchObject([
      {
        name: liveConfig.memory.qdrant.collection,
        body: { vectors: { dense: { size: 3 } } },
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
    expect(collections).toHaveLength(1);
  });

  test("a live embedding-config change rebuilds the client", async () => {
    await indexDocument(liveConfig, "ledger", "before");
    expect(collections).toHaveLength(1);
    collections.length = 0;
    models.length = 0;

    // A model swap at the same dimension: the client's captured model identity
    // is now wrong, so reusing it would mix two models' vectors in one
    // collection without tripping the sentinel migration.
    liveConfig = {
      ...liveConfig,
      memory: {
        ...liveConfig.memory,
        embeddings: {
          ...liveConfig.memory.embeddings,
          customModel: "swapped-embed-model",
        },
      },
    };
    setConfig("memory", liveConfig.memory);
    await indexDocument(liveConfig, "ledger", "after");

    expect(models).toEqual(["custom:swapped-embed-model"]);
    expect(collections).toMatchObject([
      {
        name: liveConfig.memory.qdrant.collection,
        body: { vectors: { dense: { size: 3 } } },
      },
    ]);
  });

  test("a dimension change rebuilds the client", async () => {
    await indexDocument(liveConfig, "ledger", "before");
    collections.length = 0;
    models.length = 0;
    liveConfig = {
      ...liveConfig,
      memory: {
        ...liveConfig.memory,
        qdrant: { ...liveConfig.memory.qdrant, vectorSize: 4 },
      },
    };
    setConfig("memory", liveConfig.memory);
    await indexDocument(liveConfig, "ledger", "resized");

    expect(collections).toHaveLength(1);
    expect(collections[0]).toMatchObject({
      body: { vectors: { dense: { size: 4 } } },
    });
  });
});
test("the facade scopes documents to the active plugin", async () => {
  const { documentId } = await runInPluginContext("alice", () =>
    facade.indexDocument("note"),
  );
  expect(
    await runInPluginContext("bob", () => facade.getDocument(documentId)),
  ).toBeNull();
  expect(
    await runInPluginContext("alice", () => facade.getDocument(documentId)),
  ).toMatchObject({ text: "note" });
});
