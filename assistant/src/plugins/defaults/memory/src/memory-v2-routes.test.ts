/**
 * Tests for the memory v2 route handlers in `memory-v2-routes.ts`.
 *
 * Currently focused on `memory_v2_list_concept_pages`:
 *   - empty workspace → returns no pages
 *   - populated workspace → surfaces slug, bodyBytes, edgeCount, updatedAtMs
 *   - corrupt page on disk → logged-and-skipped, does not poison listing
 */
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import * as jobsStore from "../../../../persistence/jobs-store.js";
import type { RouteDefinition } from "../../../../runtime/routes/types.js";
import { writePage } from "../substrate/page-store.js";
import type { ConceptPage } from "../substrate/types.js";
import { ROUTES } from "./memory-v2-routes.js";

// ─── Setup ─────────────────────────────────────────────────────────────────

let workspaceDir: string;
let origWorkspaceDir: string | undefined;

function findHandler(operationId: string): RouteDefinition["handler"] {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`Route ${operationId} not found`);
  }
  return route.handler;
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "cadet-memv2-list-"));
  origWorkspaceDir = process.env.CADET_WORKSPACE_DIR;
  process.env.CADET_WORKSPACE_DIR = workspaceDir;
});

afterEach(() => {
  if (origWorkspaceDir === undefined) {
    delete process.env.CADET_WORKSPACE_DIR;
  } else {
    process.env.CADET_WORKSPACE_DIR = origWorkspaceDir;
  }
  try {
    rmSync(workspaceDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
});

// ─── Tests ─────────────────────────────────────────────────────────────────

describe("memory_v2_list_concept_pages handler", () => {
  test("returns empty list for an empty workspace", async () => {
    const handler = findHandler("memory_v2_list_concept_pages");
    const result = z
      .looseObject({
        pages: z.array(
          z.looseObject({
            slug: z.string(),
            bodyBytes: z.number(),
            edgeCount: z.number(),
            updatedAtMs: z.number(),
          }),
        ),
      })
      .parse(
        await handler({
          body: {},
        }),
      );

    expect(result).toEqual({ pages: [] });
  });

  test("returns slugs, body bytes, edge counts, and mtimes for populated workspace", async () => {
    const before = Date.now();

    const pages: ConceptPage[] = [
      {
        slug: "alice",
        frontmatter: { edges: ["bob", "carol"], ref_files: [], ref_urls: [] },
        body: "Alice prefers VS Code.\n",
      },
      {
        slug: "bob",
        frontmatter: { edges: [], ref_files: [], ref_urls: [] },
        body: "Bob ships at end of day.\nLikes async standups.\n",
      },
      {
        slug: "people/carol",
        frontmatter: { edges: ["alice"], ref_files: [], ref_urls: [] },
        body: "Carol leads the cloud team.\n",
      },
    ];
    for (const page of pages) {
      await writePage(workspaceDir, page);
    }

    const handler = findHandler("memory_v2_list_concept_pages");
    const result = z
      .looseObject({
        pages: z.array(
          z.looseObject({
            slug: z.string(),
            bodyBytes: z.number(),
            edgeCount: z.number(),
            updatedAtMs: z.number(),
          }),
        ),
      })
      .parse(
        await handler({
          body: {},
        }),
      );

    expect(result.pages).toHaveLength(3);

    const bySlug = new Map(result.pages.map((p) => [p.slug, p]));

    const alice = bySlug.get("alice");
    expect(alice).toBeDefined();
    expect(alice!.bodyBytes).toBe(Buffer.byteLength(pages[0]!.body, "utf8"));
    expect(alice!.edgeCount).toBe(2);
    expect(alice!.updatedAtMs).toBeGreaterThanOrEqual(before);
    // updatedAtMs must be an integer on the wire — Swift clients decode it as
    // Int64 and a sub-millisecond float (which fs.Stats.mtimeMs returns by
    // default) breaks JSONDecoder strict number parsing.
    expect(Number.isInteger(alice!.updatedAtMs)).toBe(true);

    const bob = bySlug.get("bob");
    expect(bob).toBeDefined();
    expect(bob!.bodyBytes).toBe(Buffer.byteLength(pages[1]!.body, "utf8"));
    expect(bob!.edgeCount).toBe(0);
    expect(bob!.updatedAtMs).toBeGreaterThanOrEqual(before);
    expect(Number.isInteger(bob!.updatedAtMs)).toBe(true);

    const carol = bySlug.get("people/carol");
    expect(carol).toBeDefined();
    expect(carol!.bodyBytes).toBe(Buffer.byteLength(pages[2]!.body, "utf8"));
    expect(carol!.edgeCount).toBe(1);
    expect(carol!.updatedAtMs).toBeGreaterThanOrEqual(before);
    expect(Number.isInteger(carol!.updatedAtMs)).toBe(true);
  });

  test("tolerates a single corrupt page — returns valid pages and skips the broken one", async () => {
    await writePage(workspaceDir, {
      slug: "valid-page",
      frontmatter: { edges: [], ref_files: [], ref_urls: [] },
      body: "Body of the valid page.\n",
    });

    // A `.md` file with frontmatter that fails schema validation — `edges`
    // must be a list of strings, not a single number — so `readPage` throws.
    const conceptsDir = join(workspaceDir, "memory", "concepts");
    await mkdir(conceptsDir, { recursive: true });
    await writeFile(
      join(conceptsDir, "broken.md"),
      "---\nedges: 42\n---\nbroken body\n",
      "utf-8",
    );

    const handler = findHandler("memory_v2_list_concept_pages");
    const result = z
      .looseObject({
        pages: z.array(
          z.looseObject({
            slug: z.string(),
            bodyBytes: z.number(),
            edgeCount: z.number(),
            updatedAtMs: z.number(),
          }),
        ),
      })
      .parse(
        await handler({
          body: {},
        }),
      );

    expect(result.pages).toHaveLength(1);
    expect(result.pages.map((p) => p.slug)).toEqual(["valid-page"]);
  });
});

describe("memory_v2_ema_scores route registration", () => {
  test("route is registered with the expected operationId and POST endpoint", () => {
    const route = ROUTES.find((r) => r.operationId === "memory_v2_ema_scores");
    expect(route).toBeDefined();
    expect(route!.method).toBe("POST");
    expect(route!.endpoint).toBe("memory/v2/ema-scores");
    expect(route!.tags).toContain("memory");
    // Schema rejects unknown keys so accidental request-body fields fail
    // loudly during route adapter parsing rather than silently propagating.
    const requestBody = route!.requestBody;
    if (!requestBody || !("parse" in requestBody)) {
      throw new Error("expected a JSON (Zod) request-body schema");
    }
    expect(() => requestBody.parse({ extra: true })).toThrow();
    expect(() => requestBody.parse({})).not.toThrow();
  });
});

describe("memory_v2_backfill route", () => {
  const enqueueCalls: Array<{
    type: string;
    payload: Record<string, unknown>;
  }> = [];
  let nextJobId = 0;

  type BackfillResult = { jobId: string };

  const backfillRoute = ROUTES.find(
    (r) => r.operationId === "memory_v2_backfill",
  )!;

  async function runRoute(
    params: Record<string, unknown>,
  ): Promise<BackfillResult> {
    return z
      .looseObject({ jobId: z.string() })
      .parse(await backfillRoute.handler({ body: params }));
  }

  beforeEach(() => {
    enqueueCalls.length = 0;
    nextJobId = 0;
    spyOn(jobsStore, "enqueueMemoryJob").mockImplementation((type, payload) => {
      enqueueCalls.push({ type, payload });
      return `test-job-${++nextJobId}`;
    });
  });
  afterEach(() => {
    mock.restore();
  });
  test("operationId is 'memory_v2_backfill'", () => {
    expect(backfillRoute.operationId).toBe("memory_v2_backfill");
  });

  test("rejects unknown op", async () => {
    await expect(runRoute({ op: "wat" })).rejects.toThrow();
    expect(enqueueCalls).toEqual([]);
  });

  test("rejects unknown params", async () => {
    await expect(runRoute({ op: "migrate", extra: 1 })).rejects.toThrow();
    expect(enqueueCalls).toEqual([]);
  });

  test("rejects missing op", async () => {
    await expect(runRoute({})).rejects.toThrow();
    expect(enqueueCalls).toEqual([]);
  });

  test("migrate enqueues memory_v2_migrate with empty payload by default", async () => {
    const result = await runRoute({ op: "migrate" });

    expect(enqueueCalls).toEqual([{ type: "memory_v2_migrate", payload: {} }]);
    expect(result.jobId).toBe("test-job-1");
  });

  test("migrate with force: true propagates force in payload", async () => {
    await runRoute({ op: "migrate", force: true });

    expect(enqueueCalls).toEqual([
      { type: "memory_v2_migrate", payload: { force: true } },
    ]);
  });

  test("migrate with force: false omits force from payload", async () => {
    // We never write `force: false` because the migration runner already
    // defaults to false and a queued column should not carry a no-op flag.
    await runRoute({ op: "migrate", force: false });

    expect(enqueueCalls).toEqual([{ type: "memory_v2_migrate", payload: {} }]);
  });

  test("rebuild-edges op is rejected (no longer supported)", async () => {
    await expect(runRoute({ op: "rebuild-edges" })).rejects.toThrow();
    expect(enqueueCalls).toEqual([]);
  });

  test("reembed enqueues memory_v2_reembed with empty payload", async () => {
    await runRoute({ op: "reembed" });

    expect(enqueueCalls).toEqual([{ type: "memory_v2_reembed", payload: {} }]);
  });

  test("reembed ignores force flag", async () => {
    // `force` only has meaning for `migrate`. For other ops we still accept
    // the field (so a single CLI flag works across all ops without
    // branching) but never forward it to the queue.
    await runRoute({ op: "reembed", force: true });

    expect(enqueueCalls).toEqual([{ type: "memory_v2_reembed", payload: {} }]);
  });

  test("activation-recompute enqueues memory_v2_activation_recompute with empty payload", async () => {
    await runRoute({ op: "activation-recompute" });

    expect(enqueueCalls).toEqual([
      { type: "memory_v2_activation_recompute", payload: {} },
    ]);
  });

  test("returns the jobId emitted by enqueueMemoryJob", async () => {
    const first = await runRoute({ op: "reembed" });
    const second = await runRoute({ op: "activation-recompute" });

    expect(first.jobId).toBe("test-job-1");
    expect(second.jobId).toBe("test-job-2");
  });
});
