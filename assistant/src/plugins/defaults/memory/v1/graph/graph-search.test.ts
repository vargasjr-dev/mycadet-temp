import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../../../../../__tests__/helpers/json-object-schema.js";
import { useMemoryCollection } from "../../../../../__tests__/helpers/qdrant-requests.js";
import { setConfig } from "../../../../../__tests__/helpers/set-config.js";
import { _resetQdrantBreaker } from "../../../../../persistence/embeddings/qdrant-circuit-breaker.js";

// This test exercises the v1 graph search path. `config.memory.v2.enabled`
// (default `true`) makes graph-search short-circuit to keep traffic off
// the legacy collection — force it off so the v1 path stays under test.
setConfig("memory", { v2: { enabled: false } });

const hybridSearchCalls: Array<{
  filter?: unknown;
  prefetch?: Array<{ limit: number }>;
}> = [];
const searchCalls: Array<{ filter?: unknown }> = [];
useMemoryCollection({
  query(_name, body) {
    hybridSearchCalls.push(
      z
        .object({
          filter: z.unknown(),
          prefetch: z.array(z.object({ limit: z.number() })),
        })
        .parse(body),
    );
    return { points: [] };
  },
  search(_name, body) {
    searchCalls.push(z.object({ filter: z.unknown() }).parse(body));
    return [];
  },
});

const { searchGraphNodes } = await import("./graph-search.js");

describe("searchGraphNodes — _meta filter parity", () => {
  beforeEach(() => {
    _resetQdrantBreaker();
    hybridSearchCalls.length = 0;
    searchCalls.length = 0;
  });

  test("hybrid path excludes _meta sentinel points", async () => {
    await searchGraphNodes([0.1], 5, {
      indices: [1],
      values: [1],
    });

    expect(hybridSearchCalls).toHaveLength(1);
    const filter = z
      .looseObject({ must_not: z.array(jsonObjectSchema) })
      .parse(hybridSearchCalls[0]?.filter);
    const metaClause = z
      .looseObject({ match: z.looseObject({ value: z.boolean() }) })
      .optional()
      .parse(filter.must_not.find((c) => c.key === "_meta"));
    expect(metaClause?.match.value).toBe(true);
  });

  test("dense-only path also excludes _meta sentinel points", async () => {
    await searchGraphNodes([0.1], 5);

    expect(searchCalls).toHaveLength(1);
    const filter = z
      .looseObject({ must_not: z.array(jsonObjectSchema) })
      .parse(searchCalls[0]?.filter);
    const metaClause = z
      .looseObject({ match: z.looseObject({ value: z.boolean() }) })
      .optional()
      .parse(filter.must_not.find((c) => c.key === "_meta"));
    expect(metaClause?.match.value).toBe(true);
  });
});

describe("searchGraphNodes — prefetch floor", () => {
  beforeEach(() => {
    _resetQdrantBreaker();
    hybridSearchCalls.length = 0;
    searchCalls.length = 0;
  });

  test("hybrid prefetchLimit floors at 200 for small limits", async () => {
    await searchGraphNodes([0.1], 10, {
      indices: [1],
      values: [1],
    });

    expect(hybridSearchCalls).toHaveLength(1);
    expect(hybridSearchCalls[0]?.prefetch?.[0]?.limit).toBe(200);
  });

  test("hybrid prefetchLimit scales with limit when limit*10 exceeds floor", async () => {
    await searchGraphNodes([0.1], 50, {
      indices: [1],
      values: [1],
    });

    expect(hybridSearchCalls).toHaveLength(1);
    expect(hybridSearchCalls[0]?.prefetch?.[0]?.limit).toBe(500);
  });
});
