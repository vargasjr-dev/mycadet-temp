import { seedConceptPage } from "../__tests__/helpers/concept-pages.js";
import {
  embeddingConfig,
  useEmbeddingRequests,
} from "../__tests__/helpers/embedding-requests.js";
import { useMemoryCollection } from "../__tests__/helpers/qdrant-requests.js";
const embeddingCalls = useEmbeddingRequests();
useMemoryCollection({
  search: () => [],
  query: () => ({
    points: [{ score: 0.97, payload: { slug: "reply-style" } }],
  }),
  scroll: () => ({ points: [], next_page_offset: null }),
});
/**
 * Unit tests for the ephemeral workflow leaf runner.
 *
 * Covers:
 * - Schema path: validates and extracts forced-tool-choice output + usage.
 * - Profile override: an unknown profile throws WorkflowUnknownProfileError;
 *   a known profile is forwarded as `overrideProfile`.
 * - Abort: a pre-aborted signal propagates out of the provider call.
 * - Tool path: executes ONLY the supplied toolset and returns usage + tool-call
 *   counts.
 * - No persistence: a leaf run creates no conversation rows and no workspace
 *   files.
 */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { RiskLevel } from "../tools/tool-types.js";
import { getWorkspacePromptPath } from "../util/layout.js";

// ---------------------------------------------------------------------------
const PERSONA_IDENTITY_PROMPT = "Leaf Test Assistant";
writeFileSync(
  getWorkspacePromptPath("IDENTITY.md"),
  "**Name:** " + PERSONA_IDENTITY_PROMPT + "\n",
);

const MEMORY_BLOCK_TEXT = "INJECTED_MEMORY_BLOCK";
seedConceptPage("reply-style", MEMORY_BLOCK_TEXT);
setBroadcastOverrideForTesting(() => {});

import {
  rejectRequest,
  useAnthropicRequests,
} from "../__tests__/helpers/anthropic-requests.js";
import { anthropicStream } from "../__tests__/helpers/anthropic-stream.js";
import { llmUsageEvents } from "../persistence/schema/infrastructure.js";
const serve = useAnthropicRequests("workflowLeaf");
const requestSchema = z.object({
  model: z.string(),
  messages: z.array(z.unknown()),
  tools: z
    .array(z.object({ name: z.string(), input_schema: z.unknown() }))
    .optional(),
  system: z.array(z.object({ text: z.string() })).optional(),
  tool_choice: z.unknown(),
});
let requests: z.infer<typeof requestSchema>[] = [];
let responseQueue: unknown[] = [];
function configureProfiles(activeProfile?: string) {
  const profile = (model: string) => ({
    model,
    source: "user",
    provider: "anthropic",
    provider_connection: "test-anthropic",
  });
  setConfig("llm", {
    activeProfile,
    profiles: {
      primary: profile("claude-sonnet-4-6"),
      economy: profile("claude-haiku-4-5"),
      persona: profile("claude-opus-4-6"),
    },
    callSites: { workflowLeaf: { profile: "primary" } },
  });
}
function usageIds() {
  return getDb()
    .select({ id: llmUsageEvents.runId })
    .from(llmUsageEvents)
    .all()
    .map((x) => x.id);
}
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { conversations } from "../persistence/schema/conversations.js";
import { setBroadcastOverrideForTesting } from "../runtime/assistant-event-hub.js";
import type { Tool, ToolContext, ToolExecutionResult } from "../tools/types.js";
import { getWorkspaceDir } from "../util/layout.js";
import { runLeaf, WorkflowUnknownProfileError } from "./leaf-runner.js";

await initializeDb();

const trustContext = {
  sourceChannel: "cadet" as const,
  trustClass: "guardian" as const,
};

function countConversations(): number {
  return getDb().select().from(conversations).all().length;
}

beforeEach(() => {
  setConfig("memory", {
    ...embeddingConfig,
    v2: { enabled: true, router: { enabled: false } },
    v3: { live: false },
  });
  requests = [];
  responseQueue = [];
  getDb().delete(llmUsageEvents).run();
  serve(({ body }) => {
    requests.push(requestSchema.parse(body));
    const next = responseQueue.shift();
    if (!next) {
      return rejectRequest("responseQueue exhausted");
    }
    const reply = z
      .object({
        content: z.array(z.record(z.string(), z.unknown())),
        usage: z.object({ inputTokens: z.number(), outputTokens: z.number() }),
        stopReason: z.string(),
      })
      .parse(next);
    return anthropicStream(reply.content, reply.usage, reply.stopReason);
  });
  configureProfiles();
});

describe("runLeaf — schema path", () => {
  test("validates and extracts forced-tool-choice output + usage", async () => {
    const schema = z.object({ answer: z.string(), score: z.number() });
    responseQueue = [
      {
        content: [
          {
            type: "tool_use",
            name: "emit_result",
            id: "tu-1",
            input: { answer: "yes", score: 7 },
          },
        ],
        model: "test",
        usage: { inputTokens: 42, outputTokens: 9 },
        stopReason: "tool_use",
      },
    ];

    const before = countConversations();
    const result = await runLeaf({
      prompt: "Answer the question.",
      schema,
      trustContext,
    });

    expect(result.output).toEqual({ answer: "yes", score: 7 });
    expect(result.inputTokens).toBe(42);
    expect(result.outputTokens).toBe(9);
    expect(result.toolCallCount).toBe(0);

    // Forced tool choice on the synthetic tool.
    expect(requests.at(-1)?.tool_choice).toEqual({
      type: "tool",
      name: "emit_result",
    });
    const tool = requests.at(-1)?.tools?.[0];
    expect(tool?.name).toBe("emit_result");
    // input_schema is derived from the Zod schema (no $schema key).
    expect(tool?.input_schema).toBeDefined();
    expect(jsonObjectSchema.parse(tool?.input_schema).$schema).toBeUndefined();

    // No conversation rows created.
    expect(countConversations()).toBe(before);
  });

  test("accepts a plain JSON Schema object (sandbox-marshaled) directly", async () => {
    // A workflow script can't hold a Zod object, so its `schema` reaches
    // runLeaf as a JSON-marshaled JSON Schema object. The runner duck-types it,
    // uses it directly as the forced-tool input_schema, and validates the
    // returned input via z.fromJSONSchema.
    const jsonSchema = {
      type: "object",
      properties: { answer: { type: "string" }, score: { type: "number" } },
      required: ["answer", "score"],
      additionalProperties: false,
    };
    responseQueue = [
      {
        content: [
          {
            type: "tool_use",
            name: "emit_result",
            id: "tu-json",
            input: { answer: "yes", score: 7 },
          },
        ],
        model: "test",
        usage: { inputTokens: 5, outputTokens: 2 },
        stopReason: "tool_use",
      },
    ];

    const result = await runLeaf({
      prompt: "Answer the question.",
      schema: jsonSchema,
      trustContext,
    });

    expect(result.output).toEqual({ answer: "yes", score: 7 });
    // The JSON Schema is used verbatim as the synthetic tool's input_schema.
    const tool = requests.at(-1)?.tools?.[0];
    expect(tool?.name).toBe("emit_result");
    expect(tool?.input_schema).toMatchObject({
      type: "object",
      properties: { answer: { type: "string" }, score: { type: "number" } },
    });
  });

  test("throws when JSON-Schema-path output fails validation", async () => {
    const jsonSchema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };
    responseQueue = [
      {
        content: [
          {
            type: "tool_use",
            name: "emit_result",
            id: "tu-json-bad",
            input: { answer: 5 },
          },
        ],
        model: "test",
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "tool_use",
      },
    ];

    await expect(
      runLeaf({ prompt: "x", schema: jsonSchema, trustContext }),
    ).rejects.toThrow(/schema validation/i);
  });

  test("throws when provider output fails schema validation", async () => {
    const schema = z.object({ answer: z.string() });
    responseQueue = [
      {
        content: [
          {
            type: "tool_use",
            name: "emit_result",
            id: "tu",
            input: { answer: 5 },
          },
        ],
        model: "test",
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "tool_use",
      },
    ];

    await expect(
      runLeaf({ prompt: "x", schema, trustContext }),
    ).rejects.toThrow(/schema validation/i);
  });
});

describe("runLeaf — profile override", () => {
  test("unknown profile throws WorkflowUnknownProfileError", async () => {
    const schema = z.object({ a: z.string() });
    await expect(
      runLeaf({ prompt: "x", schema, profile: "nope", trustContext }),
    ).rejects.toBeInstanceOf(WorkflowUnknownProfileError);
    // No provider request — failed before the call.
    expect(requests).toHaveLength(0);
  });

  test("known profile is forwarded as overrideProfile", async () => {
    const schema = z.object({ a: z.string() });
    responseQueue = [
      {
        content: [
          {
            type: "tool_use",
            name: "emit_result",
            id: "t",
            input: { a: "ok" },
          },
        ],
        model: "test",
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "tool_use",
      },
    ];

    await runLeaf({
      prompt: "x",
      schema,
      profile: "economy",
      trustContext,
    });
    expect(requests.at(-1)?.model).toBe("claude-haiku-4-5");
  });

  test("no profile sends config without an overrideProfile", async () => {
    const schema = z.object({ a: z.string() });
    responseQueue = [
      {
        content: [
          {
            type: "tool_use",
            name: "emit_result",
            id: "t",
            input: { a: "ok" },
          },
        ],
        model: "test",
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "tool_use",
      },
    ];

    await runLeaf({ prompt: "x", schema, trustContext });
    expect(requests.at(-1)?.model).toBe("claude-sonnet-4-6");
  });
});

describe("runLeaf — abort", () => {
  test("a pre-aborted signal propagates", async () => {
    const schema = z.object({ a: z.string() });
    const controller = new AbortController();
    controller.abort();

    await expect(
      runLeaf({
        prompt: "x",
        schema,
        signal: controller.signal,
        trustContext,
      }),
    ).rejects.toThrow();
  });
});

describe("runLeaf — tool path", () => {
  test("executes only the supplied toolset and returns usage + tool-call counts", async () => {
    const calls: Array<{ name: string; input: unknown }> = [];
    let toolWorkingDir: string | undefined;

    const makeTool = (name: string): Tool => ({
      name,
      description: `Tool ${name}`,
      category: "test",
      defaultRiskLevel: RiskLevel.Low,
      executionTarget: "sandbox",
      input_schema: { type: "object", properties: {}, required: [] },
      async execute(
        input: Record<string, unknown>,
        ctx: ToolContext,
      ): Promise<ToolExecutionResult> {
        calls.push({ name, input });
        toolWorkingDir = ctx.workingDir;
        return { content: `${name} ran`, isError: false };
      },
    });

    const allowed = makeTool("allowed_tool");

    // Turn 1: model calls the allowed tool. Turn 2: model emits final text.
    responseQueue = [
      {
        content: [
          {
            type: "tool_use",
            name: "allowed_tool",
            id: "tu-1",
            input: { q: "hi" },
          },
        ],
        model: "test",
        usage: { inputTokens: 10, outputTokens: 4 },
        stopReason: "tool_use",
      },
      {
        content: [{ type: "text", text: "All done." }],
        model: "test",
        usage: { inputTokens: 6, outputTokens: 3 },
        stopReason: "end_turn",
      },
    ];

    const before = countConversations();
    const result = await runLeaf({
      prompt: "Use the tool.",
      tools: [allowed],
      trustContext,
    });

    // Only the supplied tool ran.
    expect(calls).toEqual([{ name: "allowed_tool", input: { q: "hi" } }]);
    expect(result.output).toBe("All done.");
    expect(result.toolCallCount).toBe(1);
    // Usage summed across both provider calls.
    expect(result.inputTokens).toBe(16);
    expect(result.outputTokens).toBe(7);

    // The loop restricts execution to exactly the supplied tools.
    expect(requests.at(-1)?.tools?.map((t) => t.name)).toEqual([
      "allowed_tool",
    ]);

    // Leaf file tools must be bound to the WORKSPACE, not the daemon's cwd
    // (which is the install/binary dir) — otherwise sandbox-policy'd file tools
    // resolve/reject workspace paths incorrectly.
    expect(toolWorkingDir).toBe(getWorkspaceDir());
    expect(toolWorkingDir).not.toBe(process.cwd());

    // No conversation rows created.
    expect(countConversations()).toBe(before);
  });

  test("rejects out-of-workspace paths for sandbox file tools", async () => {
    // Leaf tool calls bypass the ToolExecutor permission lane, so the file
    // tools' out-of-workspace host fallback must be unreachable from a leaf.
    const calls: Array<Record<string, unknown>> = [];
    const fileRead: Tool = {
      name: "file_read",
      description: "Tool file_read",
      category: "filesystem",
      defaultRiskLevel: RiskLevel.Low,
      executionTarget: "sandbox",
      input_schema: { type: "object", properties: {}, required: [] },
      async execute(
        input: Record<string, unknown>,
      ): Promise<ToolExecutionResult> {
        calls.push(input);
        return { content: "read ok", isError: false };
      },
    };

    responseQueue = [
      {
        content: [
          {
            type: "tool_use",
            name: "file_read",
            id: "tu-1",
            input: { path: "/etc/hosts" },
          },
        ],
        model: "test",
        usage: { inputTokens: 5, outputTokens: 2 },
        stopReason: "tool_use",
      },
      {
        content: [{ type: "text", text: "done" }],
        model: "test",
        usage: { inputTokens: 2, outputTokens: 1 },
        stopReason: "end_turn",
      },
    ];

    const result = await runLeaf({
      prompt: "read the file",
      tools: [fileRead],
      trustContext,
    });
    expect(result.output).toBe("done");
    // The workspace-bound guard fired before execute — the tool never ran.
    expect(calls).toEqual([]);
  });

  test("in-workspace file tool paths still execute from a leaf", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fileRead: Tool = {
      name: "file_read",
      description: "Tool file_read",
      category: "filesystem",
      defaultRiskLevel: RiskLevel.Low,
      executionTarget: "sandbox",
      input_schema: { type: "object", properties: {}, required: [] },
      async execute(
        input: Record<string, unknown>,
      ): Promise<ToolExecutionResult> {
        calls.push(input);
        return { content: "read ok", isError: false };
      },
    };

    responseQueue = [
      {
        content: [
          {
            type: "tool_use",
            name: "file_read",
            id: "tu-1",
            input: { path: "notes.txt" },
          },
        ],
        model: "test",
        usage: { inputTokens: 5, outputTokens: 2 },
        stopReason: "tool_use",
      },
      {
        content: [{ type: "text", text: "done" }],
        model: "test",
        usage: { inputTokens: 2, outputTokens: 1 },
        stopReason: "end_turn",
      },
    ];

    const result = await runLeaf({
      prompt: "read the file",
      tools: [fileRead],
      trustContext,
    });
    expect(result.output).toBe("done");
    expect(calls).toEqual([{ path: "notes.txt" }]);
  });

  test("a leaf with no schema and an empty tool set runs the tool path (no throw)", async () => {
    responseQueue = [
      {
        content: [{ type: "text", text: "plain text leaf" }],
        model: "test",
        usage: { inputTokens: 3, outputTokens: 2 },
        stopReason: "end_turn",
      },
    ];

    const result = await runLeaf({
      prompt: "no tools",
      tools: [],
      trustContext,
    });
    expect(result.output).toBe("plain text leaf");
    expect(result.toolCallCount).toBe(0);
    // The send went out with an empty tool list (the agent-loop path), not a
    // forced-tool-choice schema call.
    expect(requests.at(-1)?.tools ?? []).toEqual([]);
    expect(requests.at(-1)?.tool_choice).toBeUndefined();
  });
});

describe("runLeaf — spend attribution", () => {
  test("a schema leaf bills its calls to the workflow run", async () => {
    responseQueue = [
      {
        content: [
          {
            type: "tool_use",
            name: "emit_result",
            id: "t",
            input: { a: "ok" },
          },
        ],
        model: "test",
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "tool_use",
      },
    ];

    await runLeaf({
      prompt: "x",
      schema: z.object({ a: z.string() }),
      runId: "wf-run-7",
      trustContext,
    });

    expect(usageIds()).toContain("wf-run-7");
  });

  test("a tool leaf bills its calls to the workflow run", async () => {
    responseQueue = [
      {
        content: [{ type: "text", text: "done" }],
        model: "test",
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "end_turn",
      },
    ];

    await runLeaf({
      prompt: "x",
      tools: [],
      runId: "wf-run-8",
      trustContext,
    });

    expect(usageIds()).toContain("wf-run-8");
  });

  test("a leaf outside a run bills to no run", async () => {
    responseQueue = [
      {
        content: [{ type: "text", text: "done" }],
        model: "test",
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "end_turn",
      },
    ];

    await runLeaf({ prompt: "x", tools: [], trustContext });

    expect(usageIds()).toEqual([null]);
  });
});

describe("runLeaf — tool path fails loud on empty output", () => {
  test("rethrows a swallowed provider rejection instead of returning empty", async () => {
    // The agent loop does not throw out of run() on a provider rejection — it
    // emits an `error` event and returns with no assistant text. An empty
    // responseQueue makes the provider fixture reject on the first call, which
    // the real AgentLoop swallows. Before the fix runToolLeaf returned
    // `{ output: "" }` (a phantom success the engine scored as completed); now
    // the leaf rethrows the captured error so the engine journals it failed.
    responseQueue = [];

    await expect(
      runLeaf({ prompt: "do work", tools: [], trustContext }),
    ).rejects.toThrow(/responseQueue exhausted/);
  });

  test("throws when the model produces no output text", async () => {
    // A clean end_turn with empty text is still a failure for a leaf whose
    // contract is to return a result — surfacing it lets `map`/`parallel`
    // yield null rather than a silent empty success.
    responseQueue = [
      {
        content: [{ type: "text", text: "   " }],
        model: "test",
        usage: { inputTokens: 4, outputTokens: 0 },
        stopReason: "end_turn",
      },
    ];

    await expect(
      runLeaf({
        prompt: "do work",
        tools: [],
        label: "empty-leaf",
        trustContext,
      }),
    ).rejects.toThrow(/produced no output text/);
  });
});

describe("runLeaf — no persistence", () => {
  test("creates no conversation rows and no workspace files", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "leaf-runner-test-"));
    try {
      const before = countConversations();
      const schema = z.object({ a: z.string() });
      responseQueue = [
        {
          content: [
            {
              type: "tool_use",
              name: "emit_result",
              id: "t",
              input: { a: "ok" },
            },
          ],
          model: "test",
          usage: { inputTokens: 1, outputTokens: 1 },
          stopReason: "tool_use",
        },
      ];

      await runLeaf({ prompt: "x", schema, trustContext });

      expect(countConversations()).toBe(before);
      // The leaf must not have written anything into the temp dir.
      expect(existsSync(tmp)).toBe(true);
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("runLeaf — persona path", () => {
  const personaResponse = {
    content: [
      { type: "tool_use", name: "emit_result", id: "p", input: { a: "ok" } },
    ],
    model: "test",
    usage: { inputTokens: 3, outputTokens: 2 },
    stopReason: "tool_use",
  };

  test("injects identity system prompt and runs the memory pipeline", async () => {
    configureProfiles("persona");
    const schema = z.object({ a: z.string() });
    responseQueue = [personaResponse];

    const before = countConversations();
    await runLeaf({
      prompt: "Draft a reply.",
      schema,
      persona: true,
      trustContext,
    });

    // Identity system prompt assembled and handed to the provider.
    expect(
      requests
        .at(-1)
        ?.system?.map((x) => x.text)
        .join(" "),
    ).toContain(PERSONA_IDENTITY_PROMPT);

    expect(embeddingCalls.length).toBeGreaterThan(0);
    const messages = z
      .array(
        z.looseObject({
          content: z.array(
            z.looseObject({ type: z.string(), text: z.string().optional() }),
          ),
        }),
      )
      .parse(requests.at(-1)?.messages);
    expect(messages[0]?.content[0]?.text).toContain(MEMORY_BLOCK_TEXT);

    // No conversation row — persona keeps the no-persistence guarantee.
    expect(countConversations()).toBe(before);
  });

  test("resolves the workspace active profile by default", async () => {
    configureProfiles("persona");
    const schema = z.object({ a: z.string() });
    responseQueue = [personaResponse];

    await runLeaf({ prompt: "x", schema, persona: true, trustContext });

    expect(requests.at(-1)?.model).toBe("claude-opus-4-6");
  });

  test("explicit profile beats the persona active-profile default", async () => {
    configureProfiles("persona");
    const schema = z.object({ a: z.string() });
    responseQueue = [personaResponse];

    await runLeaf({
      prompt: "x",
      schema,
      persona: true,
      profile: "economy",
      trustContext,
    });

    expect(requests.at(-1)?.model).toBe("claude-haiku-4-5");
  });

  test("missing active profile falls through (no override)", async () => {
    // No `activeProfile` set (beforeEach resets it) → persona resolves no
    // overrideProfile, deferring to the shipped call-site default.
    const schema = z.object({ a: z.string() });
    responseQueue = [personaResponse];

    await runLeaf({ prompt: "x", schema, persona: true, trustContext });

    expect(requests.at(-1)?.model).toBe("claude-sonnet-4-6");
  });

  test("anonymous leaf carries no identity and skips the memory pipeline", async () => {
    configureProfiles("persona");
    const schema = z.object({ a: z.string() });
    responseQueue = [personaResponse];

    await runLeaf({ prompt: "x", schema, trustContext });

    // Anonymous path is unchanged: minimal task prompt, no identity assembly,
    // no memory pipeline, no active-profile override.
    expect(embeddingCalls).toHaveLength(0);
    expect(
      requests
        .at(-1)
        ?.system?.map((x) => x.text)
        .join(" "),
    ).not.toContain(PERSONA_IDENTITY_PROMPT);
    expect(requests.at(-1)?.model).toBe("claude-sonnet-4-6");
  });

  test("persona leaf skips the memory pipeline for an untrusted actor", async () => {
    // The personal-memory trust gate (isPersonalMemoryAllowed) blocks a remote
    // untrusted (non-guardian) actor: the persona leaf still gets the identity
    // system prompt, but NO private memory is retrieved — mirroring the main
    // turn's `resolveTrustClass(...) === "guardian"` gate before prepareMemory.
    try {
      configureProfiles("persona");
      const schema = z.object({ a: z.string() });
      responseQueue = [personaResponse];

      await runLeaf({
        prompt: "Draft a reply.",
        schema,
        persona: true,
        // Remote, non-guardian actor → gate blocks personal memory.
        trustContext: { sourceChannel: "slack", trustClass: "unknown" },
      });

      // Identity is still assembled (the assistant's stable identity is not
      // private user content)…
      expect(
        requests
          .at(-1)
          ?.system?.map((x) => x.text)
          .join(" "),
      ).toContain(PERSONA_IDENTITY_PROMPT);
      // …but the memory pipeline never ran, so no private memory was injected.
      expect(embeddingCalls).toHaveLength(0);
      const messages = z
        .array(
          z.looseObject({
            content: z.array(
              z.looseObject({ type: z.string(), text: z.string().optional() }),
            ),
          }),
        )
        .parse(requests.at(-1)?.messages);
      expect(messages[0]?.content[0]?.text).not.toContain(MEMORY_BLOCK_TEXT);
    } finally {
    }
  });
});
