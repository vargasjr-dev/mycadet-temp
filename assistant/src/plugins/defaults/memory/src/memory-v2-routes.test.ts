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

import type {
  Message,
  Provider,
  SendMessageOptions,
} from "@mycadet/plugin-api";
import * as pluginApi from "@mycadet/plugin-api";
import { z } from "zod";

import * as jobsStore from "../../../../persistence/jobs-store.js";
import type { RouteDefinition } from "../../../../runtime/routes/types.js";
import type { ToolDefinition } from "../llm-helpers.js";
import { invalidatePageIndex } from "../substrate/page-index.js";
import { writePage } from "../substrate/page-store.js";
import * as skills from "../substrate/skill-store.js";
import type { ConceptPage } from "../substrate/types.js";
import * as events from "../v2/injection-events.js";
import * as now from "../v2/now-text.js";
import { handleSimulateRouter, ROUTES } from "./memory-v2-routes.js";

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

const recordCalls: Array<{ slugs: readonly string[]; at: number }> = [];
let providerStub: Provider | null = null;
interface ProviderCall {
  messages: Message[];
  tools: ToolDefinition[] | undefined;
  systemPrompt: string | undefined;
  options: SendMessageOptions | undefined;
}
const providerCalls: ProviderCall[] = [];
function makeProvider(pageIds: number[]): Provider {
  return {
    name: "stub",
    sendMessage: async (messages, options) => {
      providerCalls.push({
        messages,
        tools: options?.tools,
        systemPrompt: options?.systemPrompt,
        options,
      });
      return {
        model: "stub-model",
        stopReason: "tool_use",
        usage: { inputTokens: 0, outputTokens: 0 },
        content: [
          {
            type: "tool_use",
            id: "tu-1",
            name: "select_pages_to_inject",
            input: { page_ids: pageIds },
          },
        ],
      };
    },
  };
}

function makePage(slug: string, summary: string) {
  return {
    slug,
    frontmatter: {
      edges: [],
      ref_files: [],
      ref_urls: [],
      summary,
    },
    body: "",
  };
}

// ---------------------------------------------------------------------------
// Per-test setup / teardown
// ---------------------------------------------------------------------------

describe("handleSimulateRouter", () => {
  beforeEach(() => {
    spyOn(skills, "listSkillEntries").mockReturnValue([]);
    spyOn(now, "loadNowText").mockResolvedValue("2026-05-22 14:00 PT");
    spyOn(events, "recordInjectionEvents").mockImplementation((slugs, at) => {
      recordCalls.push({ slugs, at });
    });
    spyOn(events, "computeInjectionScores").mockImplementation(
      (slugs) => new Map(slugs.map((s) => [s, 0])),
    );
    spyOn(pluginApi, "getConfiguredProvider").mockImplementation(
      async () => providerStub,
    );
    recordCalls.length = 0;
    providerCalls.length = 0;
    providerStub = null;
    invalidatePageIndex();
  });
  afterEach(() => {
    mock.restore();
    invalidatePageIndex();
  });

  test("returns selectedSlugs + sourceBySlug populated for each pick", async () => {
    await writePage(workspaceDir, makePage("alice", "A"));
    await writePage(workspaceDir, makePage("bob", "B"));
    await writePage(workspaceDir, makePage("carol", "C"));
    providerStub = makeProvider([3, 1]);

    const result = await handleSimulateRouter({
      body: {
        recentTurnPairs: [
          { assistantMessage: "", userMessage: "what's relevant?" },
        ],
      },
    });

    expect(result.failureReason).toBeNull();
    expect(result.selectedSlugs).toEqual(["carol", "alice"]);
    expect(result.sourceBySlug["carol"]).toBe("tier3:0");
    expect(result.sourceBySlug["alice"]).toBe("tier3:0");
    expect(result.scores["carol"]).toBe(0);
    expect(result.scores["alice"]).toBe(0);
    expect(result.totalCandidatePages).toBe(3);
  });

  test("propagates overrides into effectiveConfig and reports them in overrides", async () => {
    await writePage(workspaceDir, makePage("alice", "A"));
    providerStub = makeProvider([1]);

    const result = await handleSimulateRouter({
      body: {
        recentTurnPairs: [{ assistantMessage: "", userMessage: "test" }],
        configOverrides: {
          tier1_size: 50,
          batch_size: 25,
        },
      },
    });

    expect(result.effectiveConfig.tier1_size).toBe(50);
    expect(result.effectiveConfig.tier2_size).toBeNull(); // not overridden, inherits live
    expect(result.effectiveConfig.batch_size).toBe(25);
    expect(result.effectiveConfig.max_page_ids).toBe(25);
    expect(result.overrides).toEqual({ tier1_size: 50, batch_size: 25 });
  });

  test("never writes to the EMA event log (recordInjectionEvents not called)", async () => {
    await writePage(workspaceDir, makePage("alice", "A"));
    await writePage(workspaceDir, makePage("bob", "B"));
    providerStub = makeProvider([1, 2]);

    await handleSimulateRouter({
      body: {
        recentTurnPairs: [
          { assistantMessage: "", userMessage: "should not record" },
        ],
      },
    });

    expect(recordCalls).toEqual([]);
  });

  test("rejects an empty last-pair userMessage at the schema layer", async () => {
    await expect(
      handleSimulateRouter({
        body: { recentTurnPairs: [{ assistantMessage: "", userMessage: "" }] },
      }),
    ).rejects.toThrow();
  });

  test("rejects an empty recentTurnPairs array at the schema layer", async () => {
    await expect(
      handleSimulateRouter({ body: { recentTurnPairs: [] } }),
    ).rejects.toThrow();
  });

  test("rejects negative tier size at the schema layer", async () => {
    await expect(
      handleSimulateRouter({
        body: {
          recentTurnPairs: [{ assistantMessage: "", userMessage: "test" }],
          configOverrides: { tier1_size: -5 },
        },
      }),
    ).rejects.toThrow();
  });
});
