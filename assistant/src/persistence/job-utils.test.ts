import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { useMemoryCollection } from "../__tests__/helpers/qdrant-requests.js";

/** Identity the stubbed embedding backend reports for every lookup. */
const TEST_PROVIDER = "local";
const TEST_MODEL = "test-model";

// ── Embedding backend stub ─────────────────────────────────────────
// `embedAndUpsert` embeds through this module, so it is stubbed to run the
// tests without a backend; the remaining exports stay real so unrelated
// importers keep working.
const realEmbeddingBackend = await import("./embeddings/embedding-backend.js");
mock.module("./embeddings/embedding-backend.js", () => ({
  ...realEmbeddingBackend,
  getMemoryBackendStatus: async () => ({
    enabled: true,
    degraded: false,
    provider: TEST_PROVIDER,
    model: TEST_MODEL,
    reason: null,
  }),
  embedWithBackend: async (_config: unknown, inputs: unknown[]) => ({
    provider: TEST_PROVIDER,
    model: TEST_MODEL,
    vectors: inputs.map(() => [0.1, 0.2, 0.3, 0.4]),
  }),
  generateSparseEmbedding: () => ({ indices: [1], values: [1] }),
  selectedBackendSupportsMultimodal: async () => false,
}));

// ── Qdrant client stub ─────────────────────────────────────────────
// `upsertShouldFail` drives the failed-upsert case; upserted target ids are
// recorded so a success can be told apart from a no-op.
let upsertShouldFail = false;
const upsertedTargetIds: string[] = [];
useMemoryCollection({
  upsert(_name, body) {
    if (upsertShouldFail) {
      throw new Error("qdrant upsert failed");
    }
    const { points } = z
      .object({
        points: z.array(
          z.object({ payload: z.object({ target_id: z.string() }) }),
        ),
      })
      .parse(body);
    upsertedTargetIds.push(...points.map((p) => p.payload.target_id));
  },
});

const { getConfig } = await import("../config/loader.js");
const { getMemoryDb } = await import("./db-connection.js");
const { initializeDb } = await import("./db-init.js");
const { _resetQdrantBreaker: resetQdrantBreaker } =
  await import("./embeddings/qdrant-circuit-breaker.js");
const { embedAndUpsert } = await import("./job-utils.js");
const { memoryEmbeddings } = (await import("./schema/index.js")).schema;
function countEmbeddingRows(targetId: string): number {
  return getMemoryDb()!
    .select()
    .from(memoryEmbeddings)
    .where(
      and(
        eq(memoryEmbeddings.targetType, "graph_node"),
        eq(memoryEmbeddings.targetId, targetId),
      ),
    )
    .all().length;
}

beforeAll(async () => {
  await initializeDb();
}, 30_000);

describe("embedAndUpsert embedding-cache row", () => {
  beforeEach(() => {
    upsertShouldFail = false;
    upsertedTargetIds.length = 0;
    getMemoryDb()!.delete(memoryEmbeddings).run();
    resetQdrantBreaker();
  });

  test("a failed Qdrant upsert leaves no cache row", async () => {
    upsertShouldFail = true;

    await expect(
      embedAndUpsert(getConfig(), "graph_node", "node-upsert-fails", "text"),
    ).rejects.toThrow("qdrant upsert failed");

    expect(countEmbeddingRows("node-upsert-fails")).toBe(0);
  });

  test("a successful Qdrant upsert writes the cache row", async () => {
    await embedAndUpsert(
      getConfig(),
      "graph_node",
      "node-upsert-succeeds",
      "text",
    );

    expect(upsertedTargetIds).toEqual(["node-upsert-succeeds"]);
    expect(countEmbeddingRows("node-upsert-succeeds")).toBe(1);
  });
});
