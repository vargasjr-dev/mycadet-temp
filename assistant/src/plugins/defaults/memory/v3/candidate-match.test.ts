import { useMemorySecureKeys } from "../../../../__tests__/helpers/secure-keys.js";
useMemorySecureKeys();
/**
 * Tests for `candidate-match.ts` — `nearestExistingSkills`, the skill-catalog
 * ANN shortlist.
 *
 * The matcher's ANN/embedding seam and its catalog read are dependency-injected
 * via `NearestExistingSkillsOptions`, so these tests exercise the pure ranking
 * with a fake scorer + fake catalog — no Qdrant, no embedding backend. Coverage:
 *   - Ranking: hits come back descending by score, each resolved from its
 *     capability-page slug to its skill id.
 *   - Top-K: the shortlist is bounded by `limit` (default 5).
 *   - Floor: hits below `SHORTLIST_THRESHOLD` are excluded; the floor is
 *     inclusive at the boundary.
 *   - Empty catalog → `[]` (the scorer is never called).
 *   - Default-scorer retry: a transient embedding failure is retried; a
 *     persistent transient error degrades to `[]` after the budget; a
 *     non-transient error degrades immediately without retry.
 *
 */
import { describe, expect, test } from "bun:test";

import { z } from "zod";

import { embeddingConfig } from "../../../../__tests__/helpers/embedding-requests.js";
import { useQdrantRequests } from "../../../../__tests__/helpers/qdrant-requests.js";
import { mockHttp } from "../../../../__tests__/requests-mock.js";
import { AssistantConfigSchema } from "../../../../config/schema.js";
import type { ScoredSlug } from "./candidate-match.js";

const {
  nearestExistingSkills,
  EXISTING_SKILL_THRESHOLD,
  SHORTLIST_THRESHOLD,
  DEFAULT_SHORTLIST_LIMIT,
} = await import("./candidate-match.js");

// ---------------------------------------------------------------------------
// Test helpers — a fake scorer driven by a slug→score table, plus a fake
// catalog source. The scorer only returns hits for the slugs it was restricted
// to, mirroring `simBatch`'s server-side slug filter.
// ---------------------------------------------------------------------------

function fakeScorer(scores: Record<string, number>) {
  const calls: string[][] = [];
  const fn = async (
    _goal: string,
    restrictToSlugs: readonly string[],
  ): Promise<ScoredSlug[]> => {
    calls.push([...restrictToSlugs]);
    return restrictToSlugs
      .filter((slug) => slug in scores)
      .map((slug) => ({ slug, score: scores[slug]! }));
  };
  return { fn, calls };
}

const catalog =
  (...ids: string[]) =>
  () =>
    ids.map((id) => ({ id }));

describe("nearestExistingSkills — ranking", () => {
  test("returns hits descending by score, each resolved to its skill id", async () => {
    const { fn } = fakeScorer({
      "skills/deploy-web": 0.91,
      "skills/rotate-secrets": 0.7,
      "skills/clean-disk": 0.83,
    });

    const result = await nearestExistingSkills("ship the web app to prod", {
      scoreSlugs: fn,
      loadCatalog: catalog("deploy-web", "rotate-secrets", "clean-disk"),
    });

    expect(result).toEqual([
      { skillId: "deploy-web", score: 0.91 },
      { skillId: "clean-disk", score: 0.83 },
      { skillId: "rotate-secrets", score: 0.7 },
    ]);
  });

  test("scores the capability-page slugs for the whole catalog", async () => {
    const { fn, calls } = fakeScorer({ "skills/a": 0.9 });

    await nearestExistingSkills("goal", {
      scoreSlugs: fn,
      loadCatalog: catalog("a", "b"),
    });

    expect(calls).toEqual([["skills/a", "skills/b"]]);
  });
});

describe("nearestExistingSkills — top-K bound", () => {
  test("caps the shortlist at the default limit", async () => {
    const scores: Record<string, number> = {};
    const ids: string[] = [];
    // Seven above-floor hits, strictly descending so order is deterministic.
    for (let i = 0; i < 7; i++) {
      const id = `skill-${i}`;
      ids.push(id);
      scores[`skills/${id}`] = 0.95 - i * 0.01;
    }
    const { fn } = fakeScorer(scores);

    const result = await nearestExistingSkills("goal", {
      scoreSlugs: fn,
      loadCatalog: catalog(...ids),
    });

    expect(result).toHaveLength(DEFAULT_SHORTLIST_LIMIT);
    // The highest-scoring five survive the cap.
    expect(result.map((h) => h.skillId)).toEqual([
      "skill-0",
      "skill-1",
      "skill-2",
      "skill-3",
      "skill-4",
    ]);
  });

  test("respects an explicit limit", async () => {
    const { fn } = fakeScorer({
      "skills/a": 0.9,
      "skills/b": 0.85,
      "skills/c": 0.8,
    });

    const result = await nearestExistingSkills("goal", {
      scoreSlugs: fn,
      loadCatalog: catalog("a", "b", "c"),
      limit: 2,
    });

    expect(result).toEqual([
      { skillId: "a", score: 0.9 },
      { skillId: "b", score: 0.85 },
    ]);
  });
});

describe("nearestExistingSkills — shortlist floor", () => {
  test("excludes hits below the floor", async () => {
    const { fn } = fakeScorer({
      "skills/keep": SHORTLIST_THRESHOLD + 0.05,
      "skills/drop": SHORTLIST_THRESHOLD - 0.01,
    });

    const result = await nearestExistingSkills("goal", {
      scoreSlugs: fn,
      loadCatalog: catalog("keep", "drop"),
    });

    expect(result).toEqual([
      { skillId: "keep", score: SHORTLIST_THRESHOLD + 0.05 },
    ]);
  });

  test("includes a hit exactly at the floor (inclusive)", async () => {
    const { fn } = fakeScorer({ "skills/edge": SHORTLIST_THRESHOLD });

    const result = await nearestExistingSkills("goal", {
      scoreSlugs: fn,
      loadCatalog: catalog("edge"),
    });

    expect(result).toEqual([{ skillId: "edge", score: SHORTLIST_THRESHOLD }]);
  });

  test("everything below the floor → empty shortlist", async () => {
    const { fn } = fakeScorer({
      "skills/a": SHORTLIST_THRESHOLD - 0.2,
      "skills/b": SHORTLIST_THRESHOLD - 0.01,
    });

    const result = await nearestExistingSkills("goal", {
      scoreSlugs: fn,
      loadCatalog: catalog("a", "b"),
    });

    expect(result).toEqual([]);
  });
});

describe("nearestExistingSkills — empty catalog", () => {
  test("empty catalog → [] without calling the scorer", async () => {
    const { fn, calls } = fakeScorer({});

    const result = await nearestExistingSkills("anything", {
      scoreSlugs: fn,
      loadCatalog: catalog(),
    });

    expect(result).toEqual([]);
    // No slugs to restrict to → scorer is never called (empty-set short-circuit).
    expect(calls).toEqual([]);
  });
});

describe("nearestExistingSkills — threshold sanity", () => {
  test("the shortlist floor sits below the confident same-skill mark", () => {
    expect(SHORTLIST_THRESHOLD).toBeLessThan(EXISTING_SKILL_THRESHOLD);
  });
});

// ---------------------------------------------------------------------------
// Exercise the default scorer through the embedding client and Qdrant.
describe("nearestExistingSkills — default scorer retries transient failures", () => {
  const config = AssistantConfigSchema.parse({ memory: embeddingConfig });

  useQdrantRequests({
    collectionExists: () => ({ exists: true }),
    query: () => ({
      points: [{ score: 1, payload: { slug: "skills/deploy-web" } }],
    }),
  });
  function score(failures: number, status: number) {
    const goal = "ship the web app " + status;
    let calls = 0;
    mockHttp().on("embedding.test/v1/embeddings", ({ body }) => {
      const { input } = z.object({ input: z.array(z.string()) }).parse(body);
      if (input[0] === goal && ++calls <= failures) {
        return Response.json(
          { error: { message: "embedding rejected" } },
          { status, headers: { "retry-after-ms": "1" } },
        );
      }
      return {
        data: [{ index: 0, embedding: [1, 0, 0], object: "embedding" }],
      };
    });
    return nearestExistingSkills(goal, {
      config,
      loadCatalog: catalog("deploy-web"),
    }).then((hits) => ({ calls, hits }));
  }
  // The embedding client makes three HTTP attempts for each invocation of the scorer.
  test("a transient failure succeeds on retry", async () => {
    const { calls, hits } = await score(3, 429);
    expect(calls).toBe(4);
    expect(hits).toMatchObject([{ skillId: "deploy-web" }]);
  });
  test("stops after three retries", async () => {
    expect(await score(Infinity, 503)).toEqual({ calls: 12, hits: [] });
  }, 15000);
  test("does not retry a bad request", async () => {
    expect(await score(10, 400)).toEqual({ calls: 1, hits: [] });
  });
});
