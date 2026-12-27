import { writeFileSync } from "node:fs";

import {
  rejectRequest,
  useAnthropicRequests,
} from "../../../__tests__/helpers/anthropic-requests.js";
import { useWorkspaceDatabase } from "../../../__tests__/helpers/workspace-database.js";
useWorkspaceDatabase();
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../../../__tests__/helpers/json-object-schema.js";
import {
  queuedJobs,
  useMemoryJobQueue,
} from "../../../__tests__/helpers/memory-job-queue.js";
import { setConfig } from "../../../__tests__/helpers/set-config.js";
import type { ToolContext } from "../../../tools/types.js";
import { pageExists, writePage } from "./substrate/page-store.js";

let tmpWorkspace: string;
let previousWorkspaceEnv: string | undefined;

const { openQueue } = useMemoryJobQueue();

const recallCalls: string[] = [];
const serve = useAnthropicRequests("recall");
beforeAll(() => {
  tmpWorkspace = mkdtempSync(join(tmpdir(), "remember-tool-test-"));
  previousWorkspaceEnv = process.env.CADET_WORKSPACE_DIR;
  process.env.CADET_WORKSPACE_DIR = tmpWorkspace;
  // Remember writes the memory/ buffer regardless of the injection engine;
  // seed with the v2 flag off to prove the write path does not depend on it.
  setConfig("memory", { v2: { enabled: false } });
});

afterAll(() => {
  if (previousWorkspaceEnv === undefined) {
    delete process.env.CADET_WORKSPACE_DIR;
  } else {
    process.env.CADET_WORKSPACE_DIR = previousWorkspaceEnv;
  }
  rmSync(tmpWorkspace, { recursive: true, force: true });
});

// Import after the env var is set so getWorkspaceDir() resolves to the tmpdir.
const { deleteMemoryPageTool, recallTool, rememberTool } =
  await import("./tools.js");

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workingDir: tmpWorkspace,
    conversationId: "test-conversation",
    trustClass: "guardian",
    ...overrides,
  };
}

describe("recallTool definition", () => {
  test("exposes the agentic local search schema", () => {
    const definition = recallTool;

    expect(definition.name).toBe("recall");
    expect(definition.description).toContain("Search local information");
    expect(definition.description).toContain("workspace files");

    const inputSchema = z
      .looseObject({
        required: z.array(z.string()).optional(),
        properties: jsonObjectSchema,
      })
      .parse(definition.input_schema);
    expect(inputSchema.required).toEqual(["query"]);

    const properties = inputSchema.properties;
    expect(Object.keys(properties).sort()).toEqual([
      "depth",
      "max_results",
      "query",
      "sources",
    ]);
    expect(properties).not.toHaveProperty("mode");
    expect(properties).not.toHaveProperty("num_results");
    expect(properties).not.toHaveProperty("filters");
    expect(properties.sources).toMatchObject({
      type: "array",
      items: {
        type: "string",
        enum: ["memory", "conversations", "workspace"],
      },
    });
    expect(properties.max_results).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 20,
    });
    expect(properties.depth).toMatchObject({
      type: "string",
      enum: ["fast", "standard", "deep"],
    });
  });
});

describe("recallTool.execute", () => {
  beforeEach(() => {
    recallCalls.length = 0;
    writeFileSync(
      join(tmpWorkspace, "notes.md"),
      "guardian recall release notes launch notes",
    );
    serve(({ body }) => {
      const prompt = z
        .looseObject({
          messages: z.array(
            z.looseObject({
              content: z.array(z.looseObject({ text: z.string() })),
            }),
          ),
        })
        .parse(body).messages[0]!.content[0]!.text;
      recallCalls.push(prompt);
      const citation = prompt.match(/Allowed citation_ids: ([^,\n]+)/)?.[1];
      return [
        {
          type: "tool_use",
          id: "finish-1",
          name: "finish_recall",
          input: {
            answer: "agentic recall answer",
            confidence: "low",
            citation_ids: citation ? [citation] : [],
          },
        },
      ];
    });
  });

  test("allows guardian recall to invoke the agentic runner", async () => {
    const result = await recallTool.execute(
      { query: "guardian recall" },
      makeContext({ trustClass: "guardian" }),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("agentic recall answer");
    expect(recallCalls).toHaveLength(1);
    expect(result.activityMetadata?.recall).toMatchObject({
      query: "guardian recall",
      depth: "standard",
    });
    expect(recallCalls[0]).toContain("User query: guardian recall");
  });

  test.each(["trusted_contact", "unknown"] as const)(
    "blocks %s recall before invoking the agentic runner",
    async (trustClass) => {
      const result = await recallTool.execute(
        { query: "sensitive local search", sources: ["workspace"] },
        makeContext({ trustClass }),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("only available to the guardian");
      expect(recallCalls).toHaveLength(0);
    },
  );

  test("passes source filtering input through to agentic recall", async () => {
    const result = await recallTool.execute(
      {
        query: "release notes",
        sources: ["memory", "workspace"],
        max_results: 4,
        depth: "deep",
      },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("agentic recall answer");
    expect(recallCalls).toHaveLength(1);
    expect(result.activityMetadata?.recall).toMatchObject({
      query: "release notes",
      depth: "deep",
      sources: ["memory", "workspace"],
    });
    expect(recallCalls[0]).not.toContain("- conversations:");
  });

  test("refuses an unknown source before searching", async () => {
    const result = await recallTool.execute(
      { query: "launch notes", sources: ["calendar"] },
      makeContext(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input for tool "recall"');
    expect(result.content).toContain("sources.0");
    expect(recallCalls).toHaveLength(0);
  });

  test("uses default sources and depth for null optionals with an oversized result limit", async () => {
    const result = await recallTool.execute(
      {
        query: "launch notes",
        sources: null,
        depth: null,
        max_results: 50,
        activity: "Looking up launch notes",
      },
      makeContext(),
    );

    expect(result.activityMetadata?.recall).toMatchObject({
      query: "launch notes",
      depth: "standard",
      sources: ["memory", "conversations", "workspace"],
    });
  });

  test("returns deterministic fallback content directly", async () => {
    writeFileSync(join(tmpWorkspace, "fallback.md"), "fallback search note");
    serve(() => rejectRequest());

    const result = await recallTool.execute(
      { query: "fallback search", sources: ["workspace"], depth: "fast" },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toStartWith("Found evidence:");
    expect(result.content).toContain("fallback search note");
    expect(result.activityMetadata?.recall).toMatchObject({
      query: "fallback search",
      depth: "fast",
      sources: ["workspace"],
    });
  });

  test("searches the working directory supplied by the caller", async () => {
    const workingDir = mkdtempSync(join(tmpWorkspace, "project-"));
    writeFileSync(join(workingDir, "context.md"), "context propagation");
    await recallTool.execute(
      { query: "context propagation", sources: ["workspace"] },
      makeContext({ workingDir, conversationId: "conv-context" }),
    );
    expect(recallCalls[0]).toContain("context.md");
    expect(recallCalls[0]).not.toContain("project-");
  });
});

describe("rememberTool.execute — finish_turn", () => {
  test("omits yieldToUser when finish_turn is not provided", async () => {
    const result = await rememberTool.execute(
      { content: "no finish_turn provided" },
      makeContext(),
    );
    expect(result.isError).toBe(false);
    expect(result.yieldToUser).toBeUndefined();
  });

  test("omits yieldToUser when finish_turn is false", async () => {
    const result = await rememberTool.execute(
      { content: "finish_turn=false", finish_turn: false },
      makeContext(),
    );
    expect(result.isError).toBe(false);
    expect(result.yieldToUser).toBeUndefined();
  });

  test("sets yieldToUser=true when finish_turn is true", async () => {
    const result = await rememberTool.execute(
      { content: "finish_turn=true", finish_turn: true },
      makeContext(),
    );
    expect(result.isError).toBe(false);
    expect(result.yieldToUser).toBe(true);
  });

  test("sets yieldToUser=true even when the write fails (empty content)", async () => {
    const result = await rememberTool.execute(
      { content: "", finish_turn: true },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.yieldToUser).toBe(true);
  });
});

describe("rememberTool.execute — buffer writes", () => {
  beforeEach(() => {
    openQueue();
  });

  test("writes memory/buffer.md + daily archive without any PKB re-index enqueue", async () => {
    const result = await rememberTool.execute(
      { content: "index me please" },
      makeContext(),
    );
    expect(result.isError).toBe(false);

    const memoryRoot = join(tmpWorkspace, "memory");
    const bufferContents = readFileSync(join(memoryRoot, "buffer.md"), "utf-8");
    expect(bufferContents).toContain("index me please");

    // Archive path is dated; derive from today's date the same way
    // handleRemember does.
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const archiveContents = readFileSync(
      join(memoryRoot, "archive", `${yyyy}-${mm}-${dd}.md`),
      "utf-8",
    );
    expect(archiveContents).toContain("index me please");

    expect(
      queuedJobs().filter((job) => job.type === "embed_pkb_file"),
    ).toHaveLength(0);
  });

  test("does not write when content is empty", async () => {
    const result = await rememberTool.execute(
      { content: "   " },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(
      queuedJobs().filter((job) => job.type === "embed_pkb_file"),
    ).toHaveLength(0);
  });
});

describe("rememberTool.execute — memory access", () => {
  test.each(["trusted_contact", "unverified_contact", "unknown"] as const)(
    "refuses a %s write without touching the memory buffer",
    async (trustClass) => {
      const fact = `a claim made on a ${trustClass} turn`;
      const result = await rememberTool.execute(
        { content: fact, finish_turn: true },
        makeContext({ trustClass }),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("Not saved");
      expect(result.activityMetadata).toBeUndefined();
      // The turn continues so the model can relay the refusal.
      expect(result.yieldToUser).toBeUndefined();
      const bufferPath = join(tmpWorkspace, "memory", "buffer.md");
      const buffer = existsSync(bufferPath)
        ? readFileSync(bufferPath, "utf-8")
        : "";
      expect(buffer).not.toContain(fact);
    },
  );
});

describe("rememberTool.execute — batch (array) content", () => {
  beforeEach(() => {
    openQueue();
  });

  test("records every fact from an array in the memory buffer", async () => {
    const result = await rememberTool.execute(
      { content: [" batch fact A ", "batch fact B", "  "] },
      makeContext(),
    );
    expect(result.isError).toBe(false);
    expect(result.activityMetadata).toEqual({
      remember: { facts: ["batch fact A", "batch fact B"] },
    });

    const bufferContents = readFileSync(
      join(tmpWorkspace, "memory", "buffer.md"),
      "utf-8",
    );
    expect(bufferContents).toContain("batch fact A");
    expect(bufferContents).toContain("batch fact B");

    expect(
      queuedJobs().filter((job) => job.type === "embed_pkb_file"),
    ).toHaveLength(0);
  });

  test("refuses a non-string fact without writing any of the batch", async () => {
    const result = await rememberTool.execute(
      { content: ["a fact beside a number", 42] },
      makeContext(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input for tool "remember"');
    const bufferPath = join(tmpWorkspace, "memory", "buffer.md");
    const buffer = existsSync(bufferPath)
      ? readFileSync(bufferPath, "utf-8")
      : "";
    expect(buffer).not.toContain("a fact beside a number");
  });

  test("rejects an all-blank array without writing or enqueueing", async () => {
    const result = await rememberTool.execute(
      { content: ["  ", ""] },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.activityMetadata).toBeUndefined();
    expect(
      queuedJobs().filter((job) => job.type === "embed_pkb_file"),
    ).toHaveLength(0);
  });
});

/** The advertised `content` description, read as the provider serializes it. */
function contentDescription(schema: Record<string, unknown>): string {
  return z
    .object({
      properties: z.object({ content: z.object({ description: z.string() }) }),
    })
    .parse(schema).properties.content.description;
}

describe("rememberTool definition", () => {
  test("advertises the schema it parses with", () => {
    const schema = rememberTool.input_schema;

    expect(schema.required).toEqual(["content"]);
    expect(schema.properties).toMatchObject({
      content: {
        anyOf: [
          { type: "string" },
          { type: "array", items: { type: "string" }, minItems: 1 },
        ],
      },
      finish_turn: { type: "boolean" },
    });
  });

  test("says later capture is conditional and never covers scheduled work", () => {
    const description = rememberTool.description;
    expect(description).toContain("not guaranteed");
    expect(description).toContain("never runs over scheduled work");
    expect(description).toContain("save it now");
    // A pass that reviews every conversation on a cadence is not what runs:
    // the enqueue gate skips scheduled conversations.
    expect(description).not.toContain("after each message-count");
    expect(description).not.toContain("saves what you didn't capture");
    // The provider reads the definition after JSON serialization, so the
    // contract has to survive that round trip unchanged.
    const serialized = z
      .object({ description: z.string() })
      .parse(JSON.parse(JSON.stringify(rememberTool)));
    expect(serialized.description).toBe(description);
  });
});

describe("rememberTool definition — page-hint guidance gating", () => {
  // The rest of this file seeds the v2 flag off; restore that seed.
  afterAll(() => {
    setConfig("memory", { v2: { enabled: false } });
  });

  test("omits the [[slug]] hint guidance in v1/PKB mode", () => {
    setConfig("memory", { v2: { enabled: false } });
    expect(contentDescription(rememberTool.input_schema)).not.toContain(
      "[[slug]]",
    );
  });

  test("includes the [[slug]] hint guidance under concept-page memory (v2)", () => {
    setConfig("memory", { v2: { enabled: true } });
    expect(contentDescription(rememberTool.input_schema)).toContain(
      "[[slug]] wikilinks",
    );
    // The gate must survive JSON serialization — that's how the schema
    // reaches the provider wire format.
    expect(JSON.stringify(rememberTool.input_schema)).toContain(
      "[[slug]] wikilinks",
    );
  });

  test("includes the [[slug]] hint guidance when v3 is live with the v2 flag off", () => {
    setConfig("memory", { v2: { enabled: false }, v3: { live: true } });
    expect(contentDescription(rememberTool.input_schema)).toContain(
      "[[slug]] wikilinks",
    );
  });

  test("re-resolves against config on each read, without re-registration", () => {
    const schema = rememberTool.input_schema;
    setConfig("memory", { v2: { enabled: true } });
    expect(contentDescription(schema)).toContain("[[slug]]");
    setConfig("memory", { v2: { enabled: false } });
    expect(contentDescription(schema)).not.toContain("[[slug]]");
  });
});

function ctx(trustClass: ToolContext["trustClass"]): ToolContext {
  return { conversationId: "conv-test", workingDir: tmpWorkspace, trustClass };
}

async function seedPage(slug: string): Promise<void> {
  await writePage(tmpWorkspace, {
    slug,
    frontmatter: { edges: [], ref_files: [], ref_urls: [] },
    body: "seed body\n",
  });
}

describe("delete_memory_page tool", () => {
  test("removes the concept page for a guardian turn", async () => {
    await seedPage("people/alice");
    expect(await pageExists(tmpWorkspace, "people/alice")).toBe(true);

    const result = await deleteMemoryPageTool.execute(
      { slug: "people/alice", activity: "retire merged page" },
      ctx("guardian"),
    );

    expect(result.isError).toBeFalsy();
    expect(await pageExists(tmpWorkspace, "people/alice")).toBe(false);
  });

  test("refuses outside guardian trust and leaves the page intact", async () => {
    await seedPage("alice");

    const result = await deleteMemoryPageTool.execute(
      { slug: "alice", activity: "attempt delete" },
      ctx("trusted_contact"),
    );

    expect(result.isError).toBe(true);
    expect(await pageExists(tmpWorkspace, "alice")).toBe(true);
  });

  test("rejects an empty/whitespace slug", async () => {
    const result = await deleteMemoryPageTool.execute(
      { slug: "   ", activity: "x" },
      ctx("guardian"),
    );

    expect(result.isError).toBe(true);
  });

  test("is idempotent on a page that does not exist", async () => {
    const result = await deleteMemoryPageTool.execute(
      { slug: "never-existed", activity: "x" },
      ctx("guardian"),
    );

    expect(result.isError).toBeFalsy();
  });

  test("surfaces an error for a traversal-shaped slug rather than escaping the tree", async () => {
    const result = await deleteMemoryPageTool.execute(
      { slug: "../escape", activity: "x" },
      ctx("guardian"),
    );

    expect(result.isError).toBe(true);
  });
});
