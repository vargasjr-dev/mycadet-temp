/**
 * Tests for `memory/v2/reranker.ts` — public `rerankCandidates` function.
 *
 * The local reranking backend receives passages from real workspace files.
 * Verifies the public
 * contract: scores keyed by slug, fail-open on backend failure, page-read
 * failures drop slugs silently, LRU cache hits skip the backend.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import {
  type AssistantConfig,
  AssistantConfigSchema,
} from "../../../../config/schema.js";
import { getWorkspaceDir } from "../../../../util/layout.js";
import { getConceptsDir } from "../substrate/page-store.js";
import { getOrCreateRerankBackend } from "./rerank-local.js";

const backendState: {
  scores: number[];
  shouldThrow: boolean;
  calls: Array<{ queries: string[]; passages: string[] }>;
} = {
  scores: [],
  shouldThrow: false,
  calls: [],
};
let restoreWorker: (() => void) | undefined;
function stubWorker(dtype: "q8" | "fp32") {
  restoreWorker?.();
  const worker = spyOn(
    getOrCreateRerankBackend("test-model", dtype),
    "score",
  ).mockImplementation(async (queries, passages) => {
    backendState.calls.push({ queries, passages });
    if (backendState.shouldThrow) {
      throw new Error("worker down");
    }
    return backendState.scores.slice(0, passages.length);
  });
  restoreWorker = () => worker.mockRestore();
  return worker;
}

const root = getConceptsDir(getWorkspaceDir());
function seedPage(slug: string, body: string) {
  writeFileSync(join(root, slug + ".md"), body);
}
function unreadablePage(slug: string) {
  mkdirSync(join(root, slug + ".md"));
}
const { rerankCandidates, _resetRerankCacheForTests } =
  await import("./reranker.js");

function configWithModel(model = "test-model"): AssistantConfig {
  return AssistantConfigSchema.parse({
    memory: {
      v2: {
        rerank: {
          model,
          enabled: true,
          top_k: 50,
          alpha: 0.3,
          dtype: "q8",
        },
      },
    },
  });
}

function resetState() {
  backendState.scores = [];
  backendState.shouldThrow = false;
  backendState.calls.length = 0;
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });

  _resetRerankCacheForTests();
}

beforeEach(() => {
  resetState();
  stubWorker("q8");
});
afterEach(() => {
  restoreWorker?.();
  restoreWorker = undefined;
  resetState();
});

/**
 * Convenience: run `rerankCandidates` with a single query and unwrap the
 * returned array. Most tests below assert the contract for the
 * legacy-equivalent single-query path.
 */
async function rerankSingle(
  query: string,
  candidates: readonly string[],
  config: AssistantConfig,
): Promise<Map<string, number>> {
  const out = await rerankCandidates([query], candidates, config);
  return out[0] ?? new Map();
}

describe("rerankCandidates", () => {
  test("returns empty maps for empty candidates", async () => {
    const out = await rerankCandidates(["query"], [], configWithModel());
    expect(out).toHaveLength(1);
    expect(out[0].size).toBe(0);
    expect(backendState.calls).toHaveLength(0);
  });

  test("returns empty array when no queries are passed", async () => {
    const out = await rerankCandidates([], ["a"], configWithModel());
    expect(out).toHaveLength(0);
    expect(backendState.calls).toHaveLength(0);
  });

  test("returns empty map for whitespace-only query", async () => {
    seedPage("a", "content");
    const out = await rerankSingle("   ", ["a"], configWithModel());
    expect(out.size).toBe(0);
    expect(backendState.calls).toHaveLength(0);
  });

  test("scores returned keyed by slug, in [0, 1]", async () => {
    seedPage("a", "first paragraph of a");
    seedPage("b", "first paragraph of b");
    backendState.scores = [0.9, 0.1];

    const out = await rerankSingle("query", ["a", "b"], configWithModel());

    expect(out.get("a")).toBe(0.9);
    expect(out.get("b")).toBe(0.1);
  });

  test("clamps scores to [0, 1]", async () => {
    seedPage("a", "x");
    seedPage("b", "x");
    backendState.scores = [1.5, -0.2];

    const out = await rerankSingle("query", ["a", "b"], configWithModel());

    expect(out.get("a")).toBe(1);
    expect(out.get("b")).toBe(0);
  });

  test("drops slugs whose page failed to read; others present", async () => {
    seedPage("a", "x");
    unreadablePage("b");
    seedPage("c", "y");
    backendState.scores = [0.5, 0.7];

    const out = await rerankSingle("query", ["a", "b", "c"], configWithModel());

    expect(out.has("b")).toBe(false);
    expect(out.get("a")).toBe(0.5);
    expect(out.get("c")).toBe(0.7);
  });

  test("drops slugs whose page is null (missing on disk)", async () => {
    seedPage("a", "x");
    backendState.scores = [0.5];

    const out = await rerankSingle(
      "query",
      ["a", "missing"],
      configWithModel(),
    );

    expect(out.size).toBe(1);
    expect(out.get("a")).toBe(0.5);
    expect(out.has("missing")).toBe(false);
  });

  test("returns empty map when backend throws (fail-open)", async () => {
    seedPage("a", "x");
    backendState.shouldThrow = true;

    const out = await rerankSingle("query", ["a"], configWithModel());

    expect(out.size).toBe(0);
  });

  test("returns empty map when no pages load (no backend call)", async () => {
    unreadablePage("a");

    const out = await rerankSingle("query", ["a"], configWithModel());

    expect(out.size).toBe(0);
    expect(backendState.calls).toHaveLength(0);
  });

  test("LRU cache hit skips the backend on identical inputs", async () => {
    seedPage("a", "x");
    backendState.scores = [0.7];

    const first = await rerankSingle("query", ["a"], configWithModel());
    const second = await rerankSingle("query", ["a"], configWithModel());

    expect(first.get("a")).toBe(0.7);
    expect(second.get("a")).toBe(0.7);
    // Backend called only once — second call hit the cache.
    expect(backendState.calls).toHaveLength(1);
  });

  test("cache key insensitive to candidate order", async () => {
    seedPage("a", "x");
    seedPage("b", "y");
    backendState.scores = [0.5, 0.6];

    await rerankSingle("query", ["a", "b"], configWithModel());
    await rerankSingle("query", ["b", "a"], configWithModel());

    // Same query, same set of candidates — second call hits cache.
    expect(backendState.calls).toHaveLength(1);
  });

  test("passage construction caps at 1500 chars after slug newline", async () => {
    const longBody = "a".repeat(2000);
    seedPage("slug", longBody);
    backendState.scores = [0.5];

    await rerankSingle("q", ["slug"], configWithModel());

    expect(backendState.calls).toHaveLength(1);
    const passage = backendState.calls[0].passages[0];
    // "slug\n" prefix + 1500 chars of body
    expect(passage.startsWith("slug\n")).toBe(true);
    expect(passage.length).toBeLessThanOrEqual(5 + 1500);
  });

  test("first paragraph is taken (body truncated at blank line)", async () => {
    seedPage("slug", "first para line\n\nsecond para should not appear");
    backendState.scores = [0.5];

    await rerankSingle("q", ["slug"], configWithModel());

    const passage = backendState.calls[0].passages[0];
    expect(passage).toContain("first para line");
    expect(passage).not.toContain("second para");
  });

  test("multiple queries are batched into one backend call", async () => {
    seedPage("a", "x");
    seedPage("b", "y");
    // Two queries × two passages = four scores, query-major:
    //   q1×a, q1×b, q2×a, q2×b
    backendState.scores = [0.9, 0.1, 0.2, 0.8];

    const out = await rerankCandidates(
      ["user-text", "assistant-text"],
      ["a", "b"],
      configWithModel(),
    );

    expect(out).toHaveLength(2);
    // Backend invoked exactly once with both queries' pairs.
    expect(backendState.calls).toHaveLength(1);
    expect(backendState.calls[0].queries).toEqual([
      "user-text",
      "user-text",
      "assistant-text",
      "assistant-text",
    ]);
    expect(backendState.calls[0].passages).toHaveLength(4);

    expect(out[0].get("a")).toBe(0.9);
    expect(out[0].get("b")).toBeCloseTo(0.1, 6);
    expect(out[1].get("a")).toBe(0.2);
    expect(out[1].get("b")).toBe(0.8);
  });

  test("partial cache hit skips the backend for the cached query", async () => {
    seedPage("a", "x");
    // Prime the cache with q1.
    backendState.scores = [0.7];
    await rerankCandidates(["q1"], ["a"], configWithModel());
    expect(backendState.calls).toHaveLength(1);

    // Now request both q1 (cached) and q2 (fresh). The backend should see
    // only q2's pair, not q1's.
    backendState.scores = [0.4];
    const out = await rerankCandidates(["q1", "q2"], ["a"], configWithModel());

    expect(backendState.calls).toHaveLength(2);
    expect(backendState.calls[1].queries).toEqual(["q2"]);
    expect(out[0].get("a")).toBe(0.7);
    expect(out[1].get("a")).toBe(0.4);
  });

  test("forwards configured dtype to the backend factory", async () => {
    seedPage("a", "x");
    backendState.scores = [0.5];

    const config = AssistantConfigSchema.parse({
      memory: {
        v2: {
          rerank: {
            model: "test-model",
            enabled: true,
            top_k: 50,
            alpha: 0.3,
            dtype: "fp32",
          },
        },
      },
    });

    const score = stubWorker("fp32");
    await rerankCandidates(["q"], ["a"], config);

    expect(score).toHaveBeenCalled();
  });
});
