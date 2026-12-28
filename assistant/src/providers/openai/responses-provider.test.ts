import assert from "node:assert/strict";
import { beforeEach, describe, expect, test } from "bun:test";

import { PROVIDER_CATALOG } from "@mycadet/shared/providers/llm-catalog";
import { OpenAI } from "openai/client";
import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { ToolDefinition } from "../../tools/tool-types.js";
import { createAbortReason } from "../../util/abort-reasons.js";
import { ProviderError } from "../../util/errors.js";
import type { Message, ProviderEvent } from "../types.js";
import {
  mapNeutralToolChoiceForResponses,
  OpenAIResponsesProvider,
  OpenAIResponsesProvider as ReExportedResponsesProvider,
} from "./responses-provider.js";

// ---------------------------------------------------------------------------
// Mock openai module — must be before importing the provider
// ---------------------------------------------------------------------------

interface FakeStreamEvent {
  type: string;
  [key: string]: unknown;
}

let fakeStreamEvents: FakeStreamEvent[] = [];
interface CapturedStreamParams extends Record<string, unknown> {
  input: Record<string, unknown>[];
  tools?: Record<string, unknown>[];
}

let lastStreamParams: CapturedStreamParams | null = null;
const responseInputSchema = z.object({ content: z.array(jsonObjectSchema) });

let lastStreamOptions: Record<string, unknown> | null = null;
function recordRequests<T extends OpenAIResponsesProvider>(provider: T): T {
  const client = provider["client"];
  lastConstructorOptions = {
    apiKey: client.apiKey,
    baseURL: client.baseURL,
    timeout: client.timeout,
    fetch: client["fetch"],
  };
  Object.assign(client.responses, {
    create: async (
      params: CapturedStreamParams,
      options?: Record<string, unknown>,
    ) => {
      lastStreamParams = params;
      lastStreamOptions = options ?? null;
      if (shouldThrow) {
        throw shouldThrow;
      }

      return {
        [Symbol.asyncIterator]: async function* () {
          for (const event of fakeStreamEvents) {
            yield event;
          }
        },
      };
    },
  });
  return provider;
}
let lastConstructorOptions: Record<string, unknown> | null = null;
let shouldThrow: Error | null = null;
const DEFAULT_SDK_TIMEOUT_MS = 1_860_000;

// Each provider installs a `fetch` wrapper to capture raw error bodies, so the
// constructor options carry a `fetch` function; assert the meaningful options
// via objectContaining and confirm `fetch` is wired.
function expectOpenAIConstructorOptions(
  expected: Record<string, unknown>,
): void {
  expect(lastConstructorOptions).toEqual(expect.objectContaining(expected));
  expect(typeof lastConstructorOptions?.fetch).toBe("function");
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function textDeltaEvent(delta: string): FakeStreamEvent {
  return { type: "response.output_text.delta", delta };
}

function userMsg(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

function functionCallAddedEvent(
  callId: string,
  name: string,
  itemId?: string,
): FakeStreamEvent {
  return {
    type: "response.output_item.added",
    item: {
      type: "function_call",
      id: itemId ?? `item_${callId}`,
      call_id: callId,
      name,
    },
  };
}

function functionCallArgsDeltaEvent(
  delta: string,
  callId?: string,
): FakeStreamEvent {
  return {
    type: "response.function_call_arguments.delta",
    delta,
    item_id: callId ? `item_${callId}` : undefined,
  };
}

function functionCallArgsDoneEvent(
  callId: string,
  name: string,
  args: string,
): FakeStreamEvent {
  return {
    type: "response.function_call_arguments.done",
    item_id: `item_${callId}`,
    name,
    arguments: args,
  };
}

function webSearchCallAddedEvent(itemId: string): FakeStreamEvent {
  return {
    type: "response.output_item.added",
    item: {
      type: "web_search_call",
      id: itemId,
    },
  };
}

function completedEvent(
  inputTokens: number,
  outputTokens: number,
  opts?: {
    reasoningTokens?: number;
    cachedTokens?: number;
    cacheWriteTokens?: number;
    model?: string;
    status?: string;
    output?: unknown[];
  },
): FakeStreamEvent {
  // The production OpenAI SDK always includes an `output` array on the
  // response.completed event's response object. Default to an empty array so
  // the mock matches the real SDK shape (the normalizer in llm-context-
  // normalization.ts uses `output` as the signal to detect Responses API
  // payloads in stored diagnostics).
  return {
    type: "response.completed",
    response: {
      model: opts?.model ?? "gpt-5.2",
      status: opts?.status ?? "completed",
      output: opts?.output ?? [],
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        output_tokens_details: {
          reasoning_tokens: opts?.reasoningTokens ?? 0,
        },
        ...(opts?.cachedTokens || opts?.cacheWriteTokens
          ? {
              input_tokens_details: {
                ...(opts?.cachedTokens
                  ? { cached_tokens: opts.cachedTokens }
                  : {}),
                ...(opts?.cacheWriteTokens
                  ? { cache_write_tokens: opts.cacheWriteTokens }
                  : {}),
              },
            }
          : {}),
      },
    },
  };
}

function incompleteEvent(
  reason: "max_output_tokens" | "content_filter",
  inputTokens: number,
  outputTokens: number,
): FakeStreamEvent {
  return {
    type: "response.incomplete",
    response: {
      model: "gpt-5.2",
      status: "incomplete",
      incomplete_details: { reason },
      output: [],
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("OpenAIResponsesProvider", () => {
  let provider: OpenAIResponsesProvider;

  beforeEach(() => {
    fakeStreamEvents = [];
    lastStreamParams = null;
    lastStreamOptions = null;
    lastConstructorOptions = null;
    shouldThrow = null;
    provider = recordRequests(
      new OpenAIResponsesProvider("sk-test-key", "gpt-5.2"),
    );
  });

  // -----------------------------------------------------------------------
  // Re-export check
  // -----------------------------------------------------------------------
  test("is re-exported from client.ts", () => {
    expect(ReExportedResponsesProvider).toBe(OpenAIResponsesProvider);
  });

  // -----------------------------------------------------------------------
  // Constructor
  // -----------------------------------------------------------------------
  test("passes apiKey and baseURL to OpenAI client", () => {
    recordRequests(
      new OpenAIResponsesProvider("sk-custom", "gpt-5.4", {
        baseURL: "https://proxy.example.com/v1",
        providerName: "openai-managed",
        providerLabel: "Cloud OpenAI",
      }),
    );

    expectOpenAIConstructorOptions({
      apiKey: "sk-custom",
      baseURL: "https://proxy.example.com/v1",
      timeout: DEFAULT_SDK_TIMEOUT_MS,
    });
  });

  test("passes configured stream timeout plus buffer to OpenAI client", () => {
    recordRequests(
      new OpenAIResponsesProvider("sk-custom", "gpt-5.4", {
        streamTimeoutMs: 300_000,
      }),
    );

    expectOpenAIConstructorOptions({
      apiKey: "sk-custom",
      baseURL: "https://api.openai.com/v1",
      timeout: 360_000,
    });
  });

  test("defaults providerName to openai", () => {
    const p = recordRequests(new OpenAIResponsesProvider("sk-key", "gpt-5.2"));
    expect(p.name).toBe("openai");
  });

  // -----------------------------------------------------------------------
  // Basic text response
  // -----------------------------------------------------------------------
  test("returns text response from streaming events", async () => {
    fakeStreamEvents = [
      textDeltaEvent("Hello"),
      textDeltaEvent(", world!"),
      completedEvent(10, 5),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toEqual({ type: "text", text: "Hello, world!" });
    expect(result.model).toBe("gpt-5.2");
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(result.stopReason).toBe("stop");
  });

  test("maps response.incomplete max output details to stopReason", async () => {
    fakeStreamEvents = [
      textDeltaEvent("Partial"),
      incompleteEvent("max_output_tokens", 12, 8),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(result.content).toEqual([{ type: "text", text: "Partial" }]);
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 8 });
    expect(result.stopReason).toBe("max_output_tokens");
  });

  // -----------------------------------------------------------------------
  // Streaming events
  // -----------------------------------------------------------------------
  test("fires text_delta events during streaming", async () => {
    fakeStreamEvents = [
      textDeltaEvent("Hello"),
      textDeltaEvent(", world!"),
      completedEvent(10, 5),
    ];

    const events: ProviderEvent[] = [];
    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { onEvent: (e) => events.push(e) },
    );

    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ type: "text_delta", text: "Hello" });
    expect(events[1]).toEqual({ type: "text_delta", text: ", world!" });
  });

  // -----------------------------------------------------------------------
  // System prompt
  // -----------------------------------------------------------------------
  test("places system prompt in instructions param", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { systemPrompt: "You are a helpful assistant." },
    );

    expect(lastStreamParams!.instructions).toBe("You are a helpful assistant.");
    // System prompt should NOT appear in the input array
    const input = lastStreamParams!.input;
    for (const item of input) {
      const role = item.role;
      expect(role).not.toBe("system");
    }
  });

  // -----------------------------------------------------------------------
  // Tool definitions
  // -----------------------------------------------------------------------
  test("converts tool definitions to Responses function tool format", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    const tools: ToolDefinition[] = [
      {
        name: "file_read",
        description: "Read a file",
        input_schema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Read /tmp/test" }] }],
      { tools: tools },
    );

    const sentTools = lastStreamParams!.tools!;
    expect(sentTools).toHaveLength(1);
    expect(sentTools[0]).toEqual({
      type: "function",
      name: "file_read",
      description: "Read a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      strict: null,
    });
  });

  // -----------------------------------------------------------------------
  // Tool call response
  // -----------------------------------------------------------------------
  test("parses tool calls from streaming events", async () => {
    fakeStreamEvents = [
      functionCallAddedEvent("call_abc", "file_read"),
      functionCallArgsDeltaEvent('{"path":"/tmp/test"}', "call_abc"),
      functionCallArgsDoneEvent(
        "call_abc",
        "file_read",
        '{"path":"/tmp/test"}',
      ),
      completedEvent(10, 15),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Read /tmp/test" }] },
    ]);

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toEqual({
      type: "tool_use",
      id: "call_abc",
      name: "file_read",
      input: { path: "/tmp/test" },
    });
  });

  test("fires tool preview and argument progress events while tool calls stream", async () => {
    fakeStreamEvents = [
      functionCallAddedEvent("call_write", "app_create"),
      functionCallArgsDeltaEvent(
        '{"source_files":[{"path":"src/App.tsx","content":"hello"}]}',
        "call_write",
      ),
      functionCallArgsDoneEvent(
        "call_write",
        "app_create",
        '{"source_files":[{"path":"src/App.tsx","content":"hello"}]}',
      ),
      completedEvent(10, 15),
    ];

    const events: ProviderEvent[] = [];
    await provider.sendMessage([userMsg("Create an app")], {
      onEvent: (e) => events.push(e),
    });

    expect(events.slice(0, 2)).toEqual([
      {
        type: "tool_use_preview_start",
        toolUseId: "call_write",
        toolName: "app_create",
      },
      {
        type: "input_json_delta",
        toolUseId: "call_write",
        toolName: "app_create",
        accumulatedJson:
          '{"source_files":[{"path":"src/App.tsx","content":"hello"}]}',
      },
    ]);
  });

  // -----------------------------------------------------------------------
  // Mixed text + tool calls
  // -----------------------------------------------------------------------
  test("handles text + tool calls in same response", async () => {
    fakeStreamEvents = [
      textDeltaEvent("I will read that file."),
      functionCallAddedEvent("call_1", "file_read"),
      functionCallArgsDeltaEvent('{"path":"/a"}', "call_1"),
      functionCallArgsDoneEvent("call_1", "file_read", '{"path":"/a"}'),
      completedEvent(10, 20),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Read /a" }] },
    ]);

    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toEqual({
      type: "text",
      text: "I will read that file.",
    });
    expect(result.content[1]).toEqual({
      type: "tool_use",
      id: "call_1",
      name: "file_read",
      input: { path: "/a" },
    });
  });

  // -----------------------------------------------------------------------
  // Multiple tool calls
  // -----------------------------------------------------------------------
  test("handles multiple parallel tool calls", async () => {
    fakeStreamEvents = [
      functionCallAddedEvent("call_1", "file_read"),
      functionCallArgsDeltaEvent('{"path":"/a"}', "call_1"),
      functionCallArgsDoneEvent("call_1", "file_read", '{"path":"/a"}'),
      functionCallAddedEvent("call_2", "file_read"),
      functionCallArgsDeltaEvent('{"path":"/b"}', "call_2"),
      functionCallArgsDoneEvent("call_2", "file_read", '{"path":"/b"}'),
      completedEvent(10, 30),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Read /a and /b" }] },
    ]);

    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toEqual({
      type: "tool_use",
      id: "call_1",
      name: "file_read",
      input: { path: "/a" },
    });
    expect(result.content[1]).toEqual({
      type: "tool_use",
      id: "call_2",
      name: "file_read",
      input: { path: "/b" },
    });
  });

  // -----------------------------------------------------------------------
  // Malformed tool call JSON
  // -----------------------------------------------------------------------
  test("handles malformed tool call arguments gracefully", async () => {
    fakeStreamEvents = [
      functionCallAddedEvent("call_bad", "test"),
      functionCallArgsDeltaEvent("not valid json{", "call_bad"),
      functionCallArgsDoneEvent("call_bad", "test", "not valid json{"),
      completedEvent(10, 5),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "test" }] },
    ]);

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toEqual({
      type: "tool_use",
      id: "call_bad",
      name: "test",
      input: { _raw: "not valid json{" },
    });
  });

  // -----------------------------------------------------------------------
  // Reasoning tokens
  // -----------------------------------------------------------------------
  test("includes reasoningTokens in usage when present", async () => {
    fakeStreamEvents = [
      textDeltaEvent("Reasoning result"),
      completedEvent(50, 120, { reasoningTokens: 80 }),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Think carefully" }] },
    ]);

    expect(result.usage).toEqual({
      inputTokens: 50,
      outputTokens: 120,
      reasoningTokens: 80,
    });
  });

  test("omits reasoningTokens from usage when zero", async () => {
    fakeStreamEvents = [textDeltaEvent("Simple reply"), completedEvent(10, 5)];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(result.usage).not.toHaveProperty("reasoningTokens");
  });

  // -----------------------------------------------------------------------
  // Cached input tokens (prompt caching)
  // -----------------------------------------------------------------------
  test("maps cached input tokens to cacheReadInputTokens", async () => {
    // OpenAI's input_tokens already includes the cached portion, so the
    // normalized inputTokens stays at the API value and the cached subset
    // surfaces separately as cacheReadInputTokens. Downstream code derives
    // directInputTokens by subtracting cache read/creation from inputTokens.
    fakeStreamEvents = [
      textDeltaEvent("Cached reply"),
      completedEvent(50_648, 114, { cachedTokens: 49_536 }),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(result.usage).toEqual({
      inputTokens: 50_648,
      outputTokens: 114,
      cacheReadInputTokens: 49_536,
    });
  });

  test("maps cache write tokens to cacheCreationInputTokens (GPT-5.6+)", async () => {
    // GPT-5.6+ bills prompt tokens written to the cache at 1.25x input and
    // reports them in input_tokens_details.cache_write_tokens; input_tokens
    // includes them, mirroring the cached-read accounting above.
    fakeStreamEvents = [
      textDeltaEvent("Cached reply"),
      completedEvent(50_648, 114, {
        cachedTokens: 40_000,
        cacheWriteTokens: 9_536,
      }),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(result.usage).toEqual({
      inputTokens: 50_648,
      outputTokens: 114,
      cacheReadInputTokens: 40_000,
      cacheCreationInputTokens: 9_536,
    });
  });

  test("omits cacheReadInputTokens when no cached tokens", async () => {
    fakeStreamEvents = [textDeltaEvent("Fresh reply"), completedEvent(10, 5)];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(result.usage).not.toHaveProperty("cacheReadInputTokens");
    expect(result.usage).not.toHaveProperty("cacheCreationInputTokens");
  });

  // -----------------------------------------------------------------------
  // max_tokens → max_output_tokens
  // -----------------------------------------------------------------------
  test("passes max_tokens as max_output_tokens", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { max_tokens: 64000 } },
    );

    expect(lastStreamParams!.max_output_tokens).toBe(64000);
  });

  // -----------------------------------------------------------------------
  // Effort → reasoning param
  // -----------------------------------------------------------------------
  test('effort: "high" maps to reasoning: { effort: "high", summary: "auto" }', async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { effort: "high" } },
    );

    expect(lastStreamParams!.reasoning).toEqual({
      effort: "high",
      summary: "auto",
    });
  });

  test('effort: "max" maps to reasoning: { effort: "xhigh", summary: "auto" }', async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { effort: "max" } },
    );

    expect(lastStreamParams!.reasoning).toEqual({
      effort: "xhigh",
      summary: "auto",
    });
  });

  test('effort: "xhigh" maps to reasoning: { effort: "xhigh", summary: "auto" }', async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { effort: "xhigh" } },
    );

    expect(lastStreamParams!.reasoning).toEqual({
      effort: "xhigh",
      summary: "auto",
    });
  });

  test('GPT-6 Astra effort: "max" is sent as reasoning.effort "max"', async () => {
    const astraProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-6-astra"),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await astraProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { effort: "max" } },
    );

    expect(lastStreamParams!.reasoning).toEqual({
      effort: "max",
      summary: "auto",
    });
  });

  test('GPT-6 Astra effort: "none" snaps to the lowest accepted value', async () => {
    const astraProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-6-astra"),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await astraProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { effort: "none" } },
    );

    expect(lastStreamParams!.reasoning).toEqual({
      effort: "low",
      summary: "auto",
    });
  });

  test("no effort config means no reasoning in params", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: {} },
    );

    expect(lastStreamParams!.reasoning).toBeUndefined();
  });

  test('effort: "none" is sent explicitly as reasoning: { effort: "none" }', async () => {
    // The OpenAI Responses API defaults `reasoning.effort` to "medium" when
    // the field is omitted, so the user's opt-out is only honored when we
    // send the explicit "none" value on the wire. No summary is requested
    // for a non-reasoning request.
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { effort: "none" } },
    );

    expect(lastStreamParams!.reasoning).toEqual({ effort: "none" });
  });

  // -----------------------------------------------------------------------
  // Reasoning summaries → visible thinking
  // -----------------------------------------------------------------------
  test("reasoning summary deltas become thinking events and a thinking block", async () => {
    fakeStreamEvents = [
      { type: "response.reasoning_summary_text.delta", delta: "Consider " },
      { type: "response.reasoning_summary_text.delta", delta: "the input." },
      { type: "response.reasoning_summary_part.done" },
      { type: "response.reasoning_summary_text.delta", delta: "Then answer." },
      { type: "response.reasoning_summary_part.done" },
      textDeltaEvent("Hello"),
      completedEvent(10, 5),
    ];

    const events: Array<{ type: string; thinking?: string }> = [];
    const result = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { effort: "high" }, onEvent: (e) => events.push(e) },
    );

    expect(
      events
        .filter((e) => e.type === "thinking_delta")
        .map((e) => e.thinking)
        .join(""),
    ).toBe("Consider the input.Then answer.");
    expect(result.content[0]).toEqual({
      type: "thinking",
      thinking: "Consider the input.\n\nThen answer.",
      signature: "",
    });
    expect(result.content[1]).toEqual({ type: "text", text: "Hello" });
  });

  test("no thinking block when the stream carries no summary events", async () => {
    fakeStreamEvents = [textDeltaEvent("Hello"), completedEvent(10, 5)];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(result.content.map((b) => b.type)).toEqual(["text"]);
  });

  // -----------------------------------------------------------------------
  // Verbosity → text param
  // -----------------------------------------------------------------------
  test('verbosity: "low" maps to text: { verbosity: "low" }', async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { verbosity: "low" } },
    );

    expect(lastStreamParams!.text).toEqual({ verbosity: "low" });
  });

  test('verbosity: "high" maps to text: { verbosity: "high" }', async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { verbosity: "high" } },
    );

    expect(lastStreamParams!.text).toEqual({ verbosity: "high" });
  });

  test("no verbosity config means no text param", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: {} },
    );

    expect(lastStreamParams!.text).toBeUndefined();
  });

  test("unrecognized verbosity value is ignored", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { verbosity: "bogus" } },
    );

    expect(lastStreamParams!.text).toBeUndefined();
  });

  test("verbosity is suppressed for non-GPT-5 models", async () => {
    // `text.verbosity` is a GPT-5-series-only parameter; forwarding it to
    // older Responses-API models (o-series, etc.) risks HTTP 400 rejections.
    const oSeriesProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "o3"),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await oSeriesProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { verbosity: "high" } },
    );

    expect(lastStreamParams!.text).toBeUndefined();
  });

  test("verbosity is forwarded when model override is GPT-5", async () => {
    const oSeriesProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "o3"),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await oSeriesProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { verbosity: "high", model: "gpt-5.2" } },
    );

    expect(lastStreamParams!.text).toEqual({ verbosity: "high" });
  });

  test("verbosity is forwarded for GPT-6 Astra", async () => {
    const astraProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-6-astra"),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await astraProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { verbosity: "low" } },
    );

    expect(lastStreamParams!.text).toEqual({ verbosity: "low" });
  });

  test("verbosity is forwarded for GPT-5 fine-tune IDs", async () => {
    const ftProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "ft:gpt-5.2:acme::abc123"),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await ftProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { verbosity: "low" } },
    );

    expect(lastStreamParams!.text).toEqual({ verbosity: "low" });
  });

  // -----------------------------------------------------------------------
  // Model override
  // -----------------------------------------------------------------------
  test("uses model from config when provided", async () => {
    fakeStreamEvents = [
      textDeltaEvent("OK"),
      completedEvent(10, 2, { model: "gpt-5.4" }),
    ];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { model: "gpt-5.4" } },
    );

    expect(lastStreamParams!.model).toBe("gpt-5.4");
  });

  // -----------------------------------------------------------------------
  // store — omitted so prompt caching can persist across turns
  // -----------------------------------------------------------------------
  test("does not set store in params (defaults to true server-side)", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(lastStreamParams!.store).toBeUndefined();
  });

  // -----------------------------------------------------------------------
  // Message conversion — user text
  // -----------------------------------------------------------------------
  test("converts user text to input_text format", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hello" }] },
    ]);

    const input = lastStreamParams!.input;
    expect(input).toHaveLength(1);
    expect(input[0]).toEqual({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Hello" }],
    });
  });

  // -----------------------------------------------------------------------
  // Message conversion — user image
  // -----------------------------------------------------------------------
  test("converts user image to input_image format", async () => {
    fakeStreamEvents = [textDeltaEvent("A cat"), completedEvent(100, 5)];

    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "iVBORw0KGgo=",
            },
          },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const input = lastStreamParams!.input;
    expect(input).toHaveLength(1);
    const userMsg = responseInputSchema.parse(input[0]);
    expect(userMsg.content).toHaveLength(2);
    expect(userMsg.content[0]).toEqual({
      type: "input_text",
      text: "What is this?",
    });
    expect(userMsg.content[1]).toEqual({
      type: "input_image",
      image_url: "data:image/png;base64,iVBORw0KGgo=",
    });
  });

  // -----------------------------------------------------------------------
  // Message conversion — assistant text
  // -----------------------------------------------------------------------
  test("converts assistant text to output_text format", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Hi there" }] },
      { role: "user", content: [{ type: "text", text: "How are you?" }] },
    ];

    await provider.sendMessage(messages);

    const input = lastStreamParams!.input;
    expect(input).toHaveLength(3);
    expect(input[1]).toEqual({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Hi there" }],
    });
  });

  // -----------------------------------------------------------------------
  // Message conversion — assistant tool_use → function_call
  // -----------------------------------------------------------------------
  test("converts assistant tool_use to function_call input item", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Read file" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_abc",
            name: "file_read",
            input: { path: "/tmp/test" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_abc",
            content: "file content",
          },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const input = lastStreamParams!.input;
    // user → function_call → function_call_output
    expect(input).toHaveLength(3);
    expect(input[1]).toEqual({
      type: "function_call",
      call_id: "call_abc",
      name: "file_read",
      arguments: '{"path":"/tmp/test"}',
    });
    expect(input[2]).toEqual({
      type: "function_call_output",
      call_id: "call_abc",
      output: "file content",
    });
  });

  // -----------------------------------------------------------------------
  // Message conversion — tool_result with is_error
  // -----------------------------------------------------------------------
  test("prepends [ERROR] prefix for tool_result with is_error", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Read secret" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_err",
            name: "file_read",
            input: { path: "/tmp/secret" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_err",
            content: "Permission denied",
            is_error: true,
          },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const input = lastStreamParams!.input;
    const callOutput = input[2];
    expect(callOutput).toEqual({
      type: "function_call_output",
      call_id: "call_err",
      output: "[ERROR] Permission denied",
    });
  });

  // -----------------------------------------------------------------------
  // Message conversion — assistant text + tool_use
  // -----------------------------------------------------------------------
  test("converts assistant text + tool_use to message + function_call", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check." },
          { type: "tool_use", id: "call_1", name: "test", input: { x: 1 } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: "done" },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const input = lastStreamParams!.input;
    // user → assistant message → function_call → function_call_output
    expect(input).toHaveLength(4);
    expect(input[1]).toEqual({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Let me check." }],
    });
    expect(input[2]).toEqual({
      type: "function_call",
      call_id: "call_1",
      name: "test",
      arguments: '{"x":1}',
    });
  });

  // -----------------------------------------------------------------------
  // Signal passthrough
  // -----------------------------------------------------------------------
  test("passes abort signal to API call via createStreamTimeout", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];
    const controller = new AbortController();

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { signal: controller.signal },
    );

    const apiSignal = lastStreamOptions!.signal;
    assert(apiSignal instanceof AbortSignal);
    expect(apiSignal).toBeInstanceOf(AbortSignal);
    expect(apiSignal.aborted).toBe(false);
  });

  test("propagates pre-aborted signal", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { signal: controller.signal },
    );

    const apiSignal = lastStreamOptions!.signal;
    assert(apiSignal instanceof AbortSignal);
    expect(apiSignal.aborted).toBe(true);
  });

  // -----------------------------------------------------------------------
  // API error handling
  // -----------------------------------------------------------------------
  test("wraps API errors in ProviderError", async () => {
    shouldThrow = new OpenAI.APIError(
      429,
      undefined,
      "Rate limit exceeded",
      new Headers(),
    );

    try {
      await provider.sendMessage([
        { role: "user", content: [{ type: "text", text: "Hi" }] },
      ]);
      expect(true).toBe(false); // should not reach
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError);
      assert(error instanceof Error);
      expect(error.message).toContain("OpenAI API error (429)");
      expect(error.message).toContain("Rate limit exceeded");
    }
  });

  test("extracts retry-after from API error headers", async () => {
    shouldThrow = new OpenAI.APIError(
      429,
      undefined,
      "Rate limit exceeded",
      new Headers({ "retry-after": "30" }),
    );

    try {
      await provider.sendMessage([
        { role: "user", content: [{ type: "text", text: "Hi" }] },
      ]);
      expect(true).toBe(false);
    } catch (error) {
      assert(error instanceof ProviderError, "Expected ProviderError");
      expect(error.retryAfterMs).toBe(30000);
    }
  });

  // -----------------------------------------------------------------------
  // Generic error handling
  // -----------------------------------------------------------------------
  test("wraps generic errors in ProviderError", async () => {
    shouldThrow = new Error("Network failure");

    try {
      await provider.sendMessage([
        { role: "user", content: [{ type: "text", text: "Hi" }] },
      ]);
      expect(true).toBe(false);
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError);
      assert(error instanceof Error);
      expect(error.message).toContain("OpenAI request failed");
      expect(error.message).toContain("Network failure");
    }
  });

  // -----------------------------------------------------------------------
  // Tagged AbortReason propagation
  // -----------------------------------------------------------------------
  test("attaches tagged abortReason to ProviderError wrapping an APIError", async () => {
    shouldThrow = new OpenAI.APIError(
      0,
      undefined,
      "Request was aborted.",
      new Headers(),
    );
    const controller = new AbortController();
    const reason = createAbortReason("user_cancel", "test:responses");
    controller.abort(reason);

    try {
      await provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        { signal: controller.signal },
      );
      expect(true).toBe(false);
    } catch (error) {
      assert(error instanceof ProviderError, "Expected ProviderError");
      expect(error.abortReason).toBe(reason);
    }
  });

  test("attaches tagged abortReason to ProviderError wrapping a generic error", async () => {
    shouldThrow = new Error("socket hang up");
    const controller = new AbortController();
    const reason = createAbortReason(
      "preempted_by_new_message",
      "test:responses",
    );
    controller.abort(reason);

    try {
      await provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        { signal: controller.signal },
      );
      expect(true).toBe(false);
    } catch (error) {
      assert(error instanceof ProviderError, "Expected ProviderError");
      expect(error.abortReason).toBe(reason);
    }
  });

  test("does not attach abortReason when signal has non-tagged reason", async () => {
    shouldThrow = new OpenAI.APIError(
      0,
      undefined,
      "Request was aborted.",
      new Headers(),
    );
    const controller = new AbortController();
    controller.abort(new Error("plain abort"));

    try {
      await provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        { signal: controller.signal },
      );
      expect(true).toBe(false);
    } catch (error) {
      assert(error instanceof ProviderError, "Expected ProviderError");
      expect(error.abortReason).toBeUndefined();
    }
  });

  // -----------------------------------------------------------------------
  // rawRequest / rawResponse diagnostics
  // -----------------------------------------------------------------------
  test("captures rawRequest and rawResponse for diagnostics", async () => {
    // The OpenAI SDK's response.completed event includes an `output` array
    // on the response. The normalizer in llm-context-normalization.ts uses
    // the presence of `output` as the signal to detect Responses API
    // payloads in stored diagnostics, so the provider must preserve it.
    const sdkOutput = [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Hello" }],
      },
    ];
    fakeStreamEvents = [
      textDeltaEvent("Hello"),
      completedEvent(10, 5, { model: "gpt-5.2", output: sdkOutput }),
    ];

    const result = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { systemPrompt: "System prompt" },
    );

    // rawRequest should contain the params sent to responses.create()
    const rawReq = jsonObjectSchema.parse(result.rawRequest);
    expect(rawReq.model).toBe("gpt-5.2");
    expect(rawReq.instructions).toBe("System prompt");
    expect(rawReq.store).toBeUndefined();

    // rawResponse should contain the final response object, including `output`
    // which downstream normalization relies on for Responses API detection.
    const rawResp = jsonObjectSchema.parse(result.rawResponse);
    expect(rawResp).toBeDefined();
    expect(rawResp.model).toBe("gpt-5.2");
    const usage = jsonObjectSchema.parse(rawResp.usage);
    expect(usage.input_tokens).toBe(10);
    expect(usage.output_tokens).toBe(5);
    expect(rawResp.output).toEqual(sdkOutput);
  });

  // -----------------------------------------------------------------------
  // Thinking blocks are skipped in user messages
  // -----------------------------------------------------------------------
  test("skips thinking blocks in user messages", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    const messages: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "thinking",
            thinking: "hmm...",
            signature: "sig",
          },
          { type: "text", text: "Hello" },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const input = lastStreamParams!.input;
    expect(input).toHaveLength(1);
    expect(input[0]).toEqual({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Hello" }],
    });
  });

  // -----------------------------------------------------------------------
  // File content blocks
  // -----------------------------------------------------------------------
  test("converts file blocks to text with XML header", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    const messages: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "file",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: "base64data",
              filename: "doc.pdf",
            },
            extracted_text: "Hello world PDF content",
          },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const input = lastStreamParams!.input;
    const userMsg = responseInputSchema.parse(input[0]);
    expect(userMsg.content[0]).toEqual({
      type: "input_text",
      text: '<attached_file name="doc.pdf" type="application/pdf" />\nHello world PDF content',
    });
  });

  // -----------------------------------------------------------------------
  // Mixed tool_result + text in user message
  // -----------------------------------------------------------------------
  test("splits user message with tool_result + text correctly", async () => {
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(20, 5)];

    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "test", input: {} }],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: "result" },
          { type: "text", text: "[System: progress reminder]" },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const input = lastStreamParams!.input;
    // user → function_call → function_call_output → user (text)
    expect(input).toHaveLength(4);
    expect(input[2]).toEqual({
      type: "function_call_output",
      call_id: "call_1",
      output: "result",
    });
    expect(input[3]).toEqual({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "[System: progress reminder]" }],
    });
  });

  // -----------------------------------------------------------------------
  // Empty content response (tool calls only)
  // -----------------------------------------------------------------------
  test("handles response with no text content", async () => {
    fakeStreamEvents = [
      functionCallAddedEvent("call_1", "test"),
      functionCallArgsDeltaEvent("{}", "call_1"),
      functionCallArgsDoneEvent("call_1", "test", "{}"),
      completedEvent(10, 5),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "test" }] },
    ]);

    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe("tool_use");
  });

  // -----------------------------------------------------------------------
  // Status mapping
  // -----------------------------------------------------------------------
  test('maps "completed" status to "stop" stopReason', async () => {
    fakeStreamEvents = [
      textDeltaEvent("OK"),
      completedEvent(10, 2, { status: "completed" }),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(result.stopReason).toBe("stop");
  });

  test("passes through non-completed status as stopReason", async () => {
    fakeStreamEvents = [
      textDeltaEvent("OK"),
      completedEvent(10, 2, { status: "incomplete" }),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(result.stopReason).toBe("incomplete");
  });
});

// ---------------------------------------------------------------------------
// Native web search tool mapping
// ---------------------------------------------------------------------------

describe("OpenAIResponsesProvider — Native Web Search", () => {
  const webSearchTool: ToolDefinition = {
    name: "web_search",
    description: "Search the web",
    input_schema: {
      type: "object",
      properties: { query: { type: "string" } },
    },
  };

  const fileReadTool: ToolDefinition = {
    name: "file_read",
    description: "Read a file",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  };

  beforeEach(() => {
    fakeStreamEvents = [];
    lastStreamParams = null;
    lastStreamOptions = null;
    lastConstructorOptions = null;
    shouldThrow = null;
  });

  test("maps web_search to native web_search_preview tool when useNativeWebSearch is enabled", async () => {
    const nativeProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.2", {
        useNativeWebSearch: true,
      }),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await nativeProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Search for cats" }] }],
      { tools: [webSearchTool] },
    );

    const sentTools = lastStreamParams!.tools!;
    expect(sentTools).toHaveLength(1);
    expect(sentTools[0]).toEqual({ type: "web_search_preview" });
  });

  test("keeps web_search as function tool when useNativeWebSearch is disabled", async () => {
    const nonNativeProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.2"),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await nonNativeProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Search for cats" }] }],
      { tools: [webSearchTool] },
    );

    const sentTools = lastStreamParams!.tools!;
    expect(sentTools).toHaveLength(1);
    expect(sentTools[0]).toEqual({
      type: "function",
      name: "web_search",
      description: "Search the web",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
      },
      strict: null,
    });
  });

  test("mixes native web_search_preview with regular function tools", async () => {
    const nativeProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.2", {
        useNativeWebSearch: true,
      }),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await nativeProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Search and read" }] }],
      { tools: [fileReadTool, webSearchTool] },
    );

    const sentTools = lastStreamParams!.tools!;
    expect(sentTools).toHaveLength(2);
    // Non-web-search tools remain as function tools
    expect(sentTools[0]).toEqual({
      type: "function",
      name: "file_read",
      description: "Read a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      strict: null,
    });
    // web_search is mapped to native tool
    expect(sentTools[1]).toEqual({ type: "web_search_preview" });
  });

  test("sends all tools as function tools when no web_search is present and native mode is on", async () => {
    const nativeProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.2", {
        useNativeWebSearch: true,
      }),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await nativeProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Read file" }] }],
      { tools: [fileReadTool] },
    );

    const sentTools = lastStreamParams!.tools!;
    expect(sentTools).toHaveLength(1);
    expect(sentTools[0]).toEqual({
      type: "function",
      name: "file_read",
      description: "Read a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      strict: null,
    });
  });

  // -----------------------------------------------------------------------
  // web_search_call stream event handling
  // -----------------------------------------------------------------------

  test("emits server_tool_start when web_search_call output item is added", async () => {
    const nativeProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.2", {
        useNativeWebSearch: true,
      }),
    );
    fakeStreamEvents = [
      webSearchCallAddedEvent("ws_call_1"),
      textDeltaEvent("Search results here."),
      completedEvent(50, 30),
    ];

    const events: ProviderEvent[] = [];
    await nativeProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Search for cats" }] }],
      { tools: [webSearchTool], onEvent: (e) => events.push(e) },
    );

    const startEvents = events.filter((e) => e.type === "server_tool_start");
    expect(startEvents).toHaveLength(1);
    expect(startEvents[0]).toEqual({
      type: "server_tool_start",
      name: "web_search",
      toolUseId: "ws_call_1",
      input: {},
    });
  });

  test("emits server_tool_complete on response.completed for tracked web search calls", async () => {
    const nativeProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.2", {
        useNativeWebSearch: true,
      }),
    );
    fakeStreamEvents = [
      webSearchCallAddedEvent("ws_call_1"),
      textDeltaEvent("Answer with citations."),
      completedEvent(50, 30),
    ];

    const events: ProviderEvent[] = [];
    await nativeProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Search for dogs" }] }],
      { tools: [webSearchTool], onEvent: (e) => events.push(e) },
    );

    const completeEvents = events.filter(
      (e) => e.type === "server_tool_complete",
    );
    expect(completeEvents).toHaveLength(1);
    expect(completeEvents[0]).toEqual({
      type: "server_tool_complete",
      toolUseId: "ws_call_1",
      isError: false,
    });
  });

  test("emits server_tool_complete for multiple web search calls", async () => {
    const nativeProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.2", {
        useNativeWebSearch: true,
      }),
    );
    fakeStreamEvents = [
      webSearchCallAddedEvent("ws_call_1"),
      webSearchCallAddedEvent("ws_call_2"),
      textDeltaEvent("Combined results."),
      completedEvent(80, 50),
    ];

    const events: ProviderEvent[] = [];
    await nativeProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Search multiple" }] }],
      { tools: [webSearchTool], onEvent: (e) => events.push(e) },
    );

    const startEvents = events.filter((e) => e.type === "server_tool_start");
    expect(startEvents).toHaveLength(2);
    expect(startEvents[0]).toEqual({
      type: "server_tool_start",
      name: "web_search",
      toolUseId: "ws_call_1",
      input: {},
    });
    expect(startEvents[1]).toEqual({
      type: "server_tool_start",
      name: "web_search",
      toolUseId: "ws_call_2",
      input: {},
    });

    const completeEvents = events.filter(
      (e) => e.type === "server_tool_complete",
    );
    expect(completeEvents).toHaveLength(2);
    expect(completeEvents[0]).toEqual({
      type: "server_tool_complete",
      toolUseId: "ws_call_1",
      isError: false,
    });
    expect(completeEvents[1]).toEqual({
      type: "server_tool_complete",
      toolUseId: "ws_call_2",
      isError: false,
    });
  });

  test("does not emit server_tool events for non-web-search output items", async () => {
    const nativeProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.2", {
        useNativeWebSearch: true,
      }),
    );
    fakeStreamEvents = [
      functionCallAddedEvent("call_1", "file_read"),
      functionCallArgsDeltaEvent('{"path":"/tmp/a"}', "call_1"),
      functionCallArgsDoneEvent("call_1", "file_read", '{"path":"/tmp/a"}'),
      completedEvent(20, 10),
    ];

    const events: ProviderEvent[] = [];
    await nativeProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Read file" }] }],
      { tools: [fileReadTool], onEvent: (e) => events.push(e) },
    );

    const serverToolEvents = events.filter(
      (e) =>
        e.type === "server_tool_start" || e.type === "server_tool_complete",
    );
    expect(serverToolEvents).toHaveLength(0);
  });

  // -----------------------------------------------------------------------
  // server_tool_use content blocks in ProviderResponse
  // -----------------------------------------------------------------------

  test("includes paired server_tool_use + web_search_tool_result content blocks for web search calls", async () => {
    const nativeProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.2", {
        useNativeWebSearch: true,
      }),
    );
    fakeStreamEvents = [
      webSearchCallAddedEvent("ws_call_1"),
      textDeltaEvent("Here are the results."),
      completedEvent(50, 30),
    ];

    const result = await nativeProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Search for cats" }] }],
      { tools: [webSearchTool] },
    );

    // server_tool_use + web_search_tool_result pair should appear before text
    expect(result.content).toHaveLength(3);
    expect(result.content[0]).toEqual({
      type: "server_tool_use",
      id: "ws_call_1",
      name: "web_search",
      input: {},
    });
    expect(result.content[1]).toEqual({
      type: "web_search_tool_result",
      tool_use_id: "ws_call_1",
      content: [],
    });
    expect(result.content[2]).toEqual({
      type: "text",
      text: "Here are the results.",
    });
  });

  test("includes paired server_tool_use + web_search_tool_result for multiple web search calls", async () => {
    const nativeProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.2", {
        useNativeWebSearch: true,
      }),
    );
    fakeStreamEvents = [
      webSearchCallAddedEvent("ws_call_1"),
      webSearchCallAddedEvent("ws_call_2"),
      textDeltaEvent("Combined search results."),
      completedEvent(80, 50),
    ];

    const result = await nativeProvider.sendMessage(
      [
        {
          role: "user",
          content: [{ type: "text", text: "Search two things" }],
        },
      ],
      { tools: [webSearchTool] },
    );

    expect(result.content).toHaveLength(5);
    expect(result.content[0]).toEqual({
      type: "server_tool_use",
      id: "ws_call_1",
      name: "web_search",
      input: {},
    });
    expect(result.content[1]).toEqual({
      type: "web_search_tool_result",
      tool_use_id: "ws_call_1",
      content: [],
    });
    expect(result.content[2]).toEqual({
      type: "server_tool_use",
      id: "ws_call_2",
      name: "web_search",
      input: {},
    });
    expect(result.content[3]).toEqual({
      type: "web_search_tool_result",
      tool_use_id: "ws_call_2",
      content: [],
    });
    expect(result.content[4]).toEqual({
      type: "text",
      text: "Combined search results.",
    });
  });

  test("does not include server_tool_use blocks when no web search calls occur", async () => {
    const nativeProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.2", {
        useNativeWebSearch: true,
      }),
    );
    fakeStreamEvents = [
      textDeltaEvent("No search needed."),
      completedEvent(10, 5),
    ];

    const result = await nativeProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      { tools: [webSearchTool] },
    );

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toEqual({
      type: "text",
      text: "No search needed.",
    });
  });

  // -----------------------------------------------------------------------
  // codexSubscription — parameter stripping
  // -----------------------------------------------------------------------
  test("codexSubscription: strips max_output_tokens from params", async () => {
    const codexProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.4", {
        codexSubscription: true,
      }),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await codexProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { max_tokens: 64000 } },
    );

    expect(lastStreamParams!.max_output_tokens).toBeUndefined();
  });

  test("codexSubscription: forwards reasoning param when effort is set", async () => {
    const codexProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.4", {
        codexSubscription: true,
      }),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await codexProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { effort: "high" } },
    );

    expect(lastStreamParams!.reasoning).toEqual({ effort: "high" });
  });

  test("codexSubscription: forwards text.verbosity param", async () => {
    const codexProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.4", {
        codexSubscription: true,
      }),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await codexProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { verbosity: "low" } },
    );

    expect(lastStreamParams!.text).toEqual({ verbosity: "low" });
  });

  test("codexSubscription: uses Codex baseURL", async () => {
    recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.4", {
        codexSubscription: true,
      }),
    );

    expect(lastConstructorOptions!.baseURL).toBe(
      "https://chatgpt.com/backend-api/codex",
    );
  });

  test("codexSubscription: forwards tools param", async () => {
    const codexProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.4", {
        codexSubscription: true,
      }),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    const sampleTool: ToolDefinition = {
      name: "test_tool",
      description: "A test tool",
      input_schema: { type: "object", properties: {} },
    };
    await codexProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { tools: [sampleTool] },
    );

    expect(lastStreamParams!.tools).toEqual([
      {
        type: "function",
        name: "test_tool",
        description: "A test tool",
        parameters: { type: "object", properties: {} },
        strict: null,
      },
    ]);
  });

  test("codexSubscription: maps web_search to the Codex native web_search tool", async () => {
    const codexProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.4", {
        codexSubscription: true,
        useNativeWebSearch: true,
      }),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await codexProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Search for cats" }] }],
      { tools: [webSearchTool] },
    );

    expect(lastStreamParams!.tools).toEqual([
      { type: "web_search", external_web_access: false },
    ]);
  });

  test("codexSubscription: still sends model, input, and instructions", async () => {
    const codexProvider = recordRequests(
      new OpenAIResponsesProvider("sk-test", "gpt-5.4", {
        codexSubscription: true,
      }),
    );
    fakeStreamEvents = [textDeltaEvent("OK"), completedEvent(10, 2)];

    await codexProvider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      {
        systemPrompt: "You are helpful.",
        config: { effort: "max", verbosity: "high", max_tokens: 64000 },
      },
    );

    expect(lastStreamParams!.model).toBe("gpt-5.4");
    expect(lastStreamParams!.instructions).toBe("You are helpful.");
    expect(lastStreamParams!.max_output_tokens).toBeUndefined();
    expect(lastStreamParams!.reasoning).toEqual({ effort: "xhigh" });
    expect(lastStreamParams!.text).toEqual({ verbosity: "high" });
  });
});

/** A user turn whose only content is an image — no text part. */
function imageUserMsg(): Message {
  return {
    role: "user",
    content: [
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: "iVBORw0KGgo=",
        },
      },
    ],
  };
}

function assistantMsg(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }] };
}

function toolUseMsg(id: string, name: string): Message {
  return {
    role: "assistant",
    content: [{ type: "tool_use", id, name, input: {} }],
  };
}

function toolResultMsg(toolUseId: string, content: string): Message {
  return {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: toolUseId, content }],
  };
}

const wireItemsSchema = z.array(
  z.looseObject({
    type: z.string().optional(),
    role: z.string().optional(),
    content: z.array(jsonObjectSchema).optional(),
  }),
);

/** Indexes of wire input items carrying a `prompt_cache_breakpoint` marker. */
function breakpointedItemIndexes(): number[] {
  const input = wireItemsSchema.parse(lastStreamParams?.input ?? []);
  const marked: number[] = [];
  input.forEach((item, idx) => {
    if (item.content?.some((p) => p.prompt_cache_breakpoint !== undefined)) {
      marked.push(idx);
    }
  });
  return marked;
}

function makeProvider(model: string, codexSubscription = false) {
  return recordRequests(
    new OpenAIResponsesProvider("sk-test", model, { codexSubscription }),
  );
}

function sentHeaders(): Record<string, string> | undefined {
  return z
    .record(z.string(), z.string())
    .optional()
    .parse(lastStreamOptions?.headers);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("OpenAIResponsesProvider explicit prompt caching (GPT-5.6+)", () => {
  beforeEach(() => {
    shouldThrow = null;
    fakeStreamEvents = [
      textDeltaEvent("ok"),
      completedEvent(10, 5, { model: "gpt-5.6-sol" }),
    ];
    lastStreamParams = null;
    lastStreamOptions = null;
  });

  test("first turn: explicit mode, key, and a turn-start anchor", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    await provider.sendMessage([userMsg("hi")], {
      config: { promptCacheKey: "conv-1" },
    });

    expect(lastStreamParams?.prompt_cache_options).toEqual({
      mode: "explicit",
    });
    expect(lastStreamParams?.prompt_cache_key).toBe("conv-1");
    expect(breakpointedItemIndexes()).toEqual([0]);
    // Direct API routing uses the body key. Codex sticky-routing headers
    // stay off this transport.
    expect(sentHeaders()?.["session-id"]).toBeUndefined();
    expect(sentHeaders()?.["thread-id"]).toBeUndefined();
  });

  test("multi-turn: every user message is marked (the anchor ladder)", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    await provider.sendMessage(
      [userMsg("t1"), assistantMsg("r1"), userMsg("t2")],
      { config: { promptCacheKey: "conv-1" } },
    );

    // Wire items: [user t1, assistant r1, user t2]. Reads only consider
    // markers in the current request, so historical boundaries must be
    // re-marked every turn for their cached prefixes to stay reachable.
    expect(breakpointedItemIndexes()).toEqual([0, 2]);
  });

  test("longer history: the ladder marks all user messages", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    await provider.sendMessage(
      [
        userMsg("t1"),
        assistantMsg("r1"),
        userMsg("t2"),
        assistantMsg("r2"),
        userMsg("t3"),
      ],
      { config: { promptCacheKey: "conv-1" } },
    );

    expect(breakpointedItemIndexes()).toEqual([0, 2, 4]);
  });

  test("image-only user turn is anchored on its trailing image part", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    await provider.sendMessage([imageUserMsg()], {
      config: { promptCacheKey: "conv-1" },
    });

    // No text part, but the trailing input_image is stampable — so the turn
    // anchors the ladder instead of dropping off it entirely.
    expect(breakpointedItemIndexes()).toEqual([0]);
    const input = wireItemsSchema.parse(lastStreamParams?.input ?? []);
    const parts = input[0].content ?? [];
    const last = parts[parts.length - 1];
    expect(last?.type).toBe("input_image");
    expect(last?.prompt_cache_breakpoint).toEqual({ mode: "explicit" });
  });

  test("multi-turn with an image-only turn: every user item is marked", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    await provider.sendMessage(
      [imageUserMsg(), assistantMsg("r1"), userMsg("t2")],
      { config: { promptCacheKey: "conv-1" } },
    );

    // Wire items: [user image, assistant r1, user t2]. Both user items anchor
    // the ladder even though the first carries no text.
    expect(breakpointedItemIndexes()).toEqual([0, 2]);
  });

  test("marker ladder caps at 50 boundaries, dropping the oldest", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    const messages: Message[] = [];
    for (let i = 0; i < 55; i++) {
      messages.push(userMsg(`t${i}`));
      messages.push(assistantMsg(`r${i}`));
    }
    await provider.sendMessage(messages, {
      config: { promptCacheKey: "conv-1" },
    });

    const marked = breakpointedItemIndexes();
    expect(marked).toHaveLength(50);
    // User items sit at even indexes; the 5 oldest (0..8) fall off the ladder.
    expect(marked[0]).toBe(10);
    expect(marked[marked.length - 1]).toBe(108);
  });

  test("volatile latest message: the previous stable user message stays reachable, the latest is prepaid", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    await provider.sendMessage(
      [userMsg("t1"), assistantMsg("r1"), userMsg("t2 + <memory>")],
      { config: { mutableLatestUserMessage: true, promptCacheKey: "conv-1" } },
    );

    // Item 0 is the durable cross-turn boundary (next turn re-marks it and
    // reads its prefix); marking the volatile latest item prepays its write
    // so in-turn tool iterations read it.
    expect(breakpointedItemIndexes()).toEqual([0, 2]);
  });

  test("volatile single-message first turn: the sole item is still marked", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    await provider.sendMessage([userMsg("hi")], {
      config: { mutableLatestUserMessage: true, promptCacheKey: "conv-1" },
    });

    // A volatile message is fixed within its own turn, so marking it prepays
    // one write that the turn's tool-loop iterations read back, covering the
    // instructions and tools that precede it in the cached prefix.
    expect(lastStreamParams?.prompt_cache_options).toEqual({
      mode: "explicit",
    });
    expect(breakpointedItemIndexes()).toEqual([0]);
  });

  test("tool loop: single fixed anchor on the turn-start user item, none on function_call_output", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    await provider.sendMessage(
      [
        userMsg("read the file"),
        toolUseMsg("call_1", "read"),
        toolResultMsg("call_1", "contents"),
      ],
      { config: { promptCacheKey: "conv-1" } },
    );

    // Wire items: [user message, function_call, function_call_output]. Tool
    // outputs cannot carry markers, so the only user-text item is the sole
    // rung on the ladder.
    const input = wireItemsSchema.parse(lastStreamParams?.input ?? []);
    expect(input.map((i) => i.type)).toEqual([
      "message",
      "function_call",
      "function_call_output",
    ]);
    expect(breakpointedItemIndexes()).toEqual([0]);
    expect(JSON.stringify(input[2])).not.toContain("prompt_cache_breakpoint");
  });

  test("tool loop with trailing user text: the reminder item joins the ladder", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    const reminderTurn: Message = {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call_1", content: "contents" },
        { type: "text", text: "[System reminder]" },
      ],
    };
    await provider.sendMessage(
      [userMsg("read the file"), toolUseMsg("call_1", "read"), reminderTurn],
      { config: { promptCacheKey: "conv-1" } },
    );

    // Wire items: [message, function_call, function_call_output,
    // message(reminder)] — both user-text items are marked.
    expect(breakpointedItemIndexes()).toEqual([0, 3]);
  });

  test("disableCache: explicit mode with zero markers", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    await provider.sendMessage(
      [userMsg("t1"), assistantMsg("r1"), userMsg("t2")],
      { config: { disableCache: true, promptCacheKey: "conv-1" } },
    );

    // Explicit mode with no breakpoints = no cache use and no write charges.
    // Omitting prompt_cache_options would re-enable implicit mode instead.
    expect(lastStreamParams?.prompt_cache_options).toEqual({
      mode: "explicit",
    });
    expect(breakpointedItemIndexes()).toEqual([]);
  });

  test("disableTurnStartCache multi-turn: suppresses only the newest marker", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    await provider.sendMessage(
      [userMsg("t1"), assistantMsg("r1"), userMsg("t2")],
      { config: { disableTurnStartCache: true, promptCacheKey: "conv-1" } },
    );

    expect(breakpointedItemIndexes()).toEqual([0]);
  });

  test("disableTurnStartCache one-shot: no markers", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    await provider.sendMessage([userMsg("one-shot")], {
      config: { disableTurnStartCache: true, promptCacheKey: "conv-1" },
    });

    expect(lastStreamParams?.prompt_cache_options).toEqual({
      mode: "explicit",
    });
    expect(breakpointedItemIndexes()).toEqual([]);
  });

  test("prompt_cache_key omitted when absent; markers still stamped", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    await provider.sendMessage([userMsg("hi")]);

    expect(lastStreamParams?.prompt_cache_options).toEqual({
      mode: "explicit",
    });
    expect(lastStreamParams?.prompt_cache_key).toBeUndefined();
    expect(breakpointedItemIndexes()).toEqual([0]);
  });

  test("unflagged model sends the cache key for routing affinity but no explicit mode or breakpoints", async () => {
    const provider = makeProvider("gpt-5.5");
    await provider.sendMessage(
      [userMsg("t1"), assistantMsg("r1"), userMsg("t2")],
      { config: { mutableLatestUserMessage: true, promptCacheKey: "conv-1" } },
    );

    // Implicit-caching models still get a stable prompt_cache_key so OpenAI's
    // cache router keeps a conversation on the same shard, but they never opt
    // into explicit mode or carry block-level breakpoints.
    expect(lastStreamParams?.prompt_cache_key).toBe("conv-1");
    expect(lastStreamParams?.prompt_cache_options).toBeUndefined();
    expect(JSON.stringify(lastStreamParams?.input)).not.toContain(
      "prompt_cache_breakpoint",
    );
  });

  test("unflagged model with no key sends no cache params at all", async () => {
    const provider = makeProvider("gpt-5.5");
    await provider.sendMessage([
      userMsg("t1"),
      assistantMsg("r1"),
      userMsg("t2"),
    ]);

    expect(lastStreamParams?.prompt_cache_key).toBeUndefined();
    expect(lastStreamParams?.prompt_cache_options).toBeUndefined();
    expect(JSON.stringify(lastStreamParams?.input)).not.toContain(
      "prompt_cache_breakpoint",
    );
  });

  test("model override gates on the effective model, not the constructor model", async () => {
    const provider = makeProvider("gpt-5.5");
    await provider.sendMessage([userMsg("hi")], {
      config: { model: "gpt-5.6-terra", promptCacheKey: "conv-1" },
    });

    expect(lastStreamParams?.model).toBe("gpt-5.6-terra");
    expect(lastStreamParams?.prompt_cache_options).toEqual({
      mode: "explicit",
    });
    expect(breakpointedItemIndexes()).toEqual([0]);
  });

  test("codex subscription endpoint sends prompt_cache_key but no explicit-mode params", async () => {
    const provider = makeProvider("gpt-5.6-sol", true);
    await provider.sendMessage([userMsg("hi")], {
      config: { promptCacheKey: "conv-1" },
    });

    // Codex uses implicit prefix caching. The body key is a supported
    // routing field; the endpoint pins the cache replica from session-id
    // and thread-id, both set to that same key. prompt_cache_options,
    // breakpoints, and prompt_cache_retention are not sent.
    expect(lastStreamParams?.prompt_cache_key).toBe("conv-1");
    expect(lastStreamParams?.prompt_cache_options).toBeUndefined();
    expect(lastStreamParams?.prompt_cache_retention).toBeUndefined();
    expect(lastStreamParams).not.toHaveProperty("session-id");
    expect(lastStreamParams).not.toHaveProperty("thread-id");
    expect(sentHeaders()).toEqual({
      "session-id": "conv-1",
      "thread-id": "conv-1",
    });
    expect(JSON.stringify(lastStreamParams?.input)).not.toContain(
      "prompt_cache_breakpoint",
    );
  });

  test("codex subscription endpoint keeps prompt_cache_key stable across append-only turns", async () => {
    const provider = makeProvider("gpt-5.6-sol", true);
    await provider.sendMessage([userMsg("hi")], {
      config: { promptCacheKey: "conv-1" },
    });
    expect(lastStreamParams?.prompt_cache_key).toBe("conv-1");
    expect(sentHeaders()?.["session-id"]).toBe("conv-1");
    expect(sentHeaders()?.["thread-id"]).toBe("conv-1");

    await provider.sendMessage(
      [userMsg("hi"), assistantMsg("ok"), userMsg("again")],
      { config: { promptCacheKey: "conv-1" } },
    );

    expect(lastStreamParams?.prompt_cache_key).toBe("conv-1");
    expect(sentHeaders()?.["session-id"]).toBe("conv-1");
    expect(sentHeaders()?.["thread-id"]).toBe("conv-1");
    expect(lastStreamParams?.prompt_cache_options).toBeUndefined();
    expect(lastStreamParams?.prompt_cache_retention).toBeUndefined();
    expect(JSON.stringify(lastStreamParams?.input)).not.toContain(
      "prompt_cache_breakpoint",
    );
  });

  test("codex subscription endpoint omits prompt_cache_key when absent", async () => {
    const provider = makeProvider("gpt-5.6-sol", true);
    await provider.sendMessage([userMsg("hi")]);

    expect(lastStreamParams?.prompt_cache_key).toBeUndefined();
    expect(lastStreamParams?.prompt_cache_options).toBeUndefined();
    expect(lastStreamParams?.prompt_cache_retention).toBeUndefined();
    expect(sentHeaders()?.["session-id"]).toBeUndefined();
    expect(sentHeaders()?.["thread-id"]).toBeUndefined();
  });

  test("codex sticky-routing headers match the cache key and win over caller headers", async () => {
    const provider = makeProvider("gpt-5.6-sol", true);
    await provider.sendMessage([userMsg("hi")], {
      config: {
        promptCacheKey: "conv-1",
        requestHeaders: {
          "session-id": "other-session",
          "thread-id": "other-thread",
          "x-extra": "kept",
        },
      },
    });

    expect(sentHeaders()).toEqual({
      "session-id": "conv-1",
      "thread-id": "conv-1",
      "x-extra": "kept",
    });
  });

  test("codex omits sticky-routing headers when the cache key is not a header value", async () => {
    const provider = makeProvider("gpt-5.6-sol", true);
    await provider.sendMessage([userMsg("hi")], {
      config: { promptCacheKey: "conv 1\n" },
    });

    expect(lastStreamParams?.prompt_cache_key).toBe("conv 1\n");
    expect(sentHeaders()?.["session-id"]).toBeUndefined();
    expect(sentHeaders()?.["thread-id"]).toBeUndefined();
  });

  test("never mutates the caller's messages", async () => {
    const provider = makeProvider("gpt-5.6-sol");
    const messages = [userMsg("t1"), assistantMsg("r1"), userMsg("t2")];
    await provider.sendMessage(messages, {
      config: { promptCacheKey: "conv-1" },
    });

    expect(JSON.stringify(messages)).not.toContain("prompt_cache_breakpoint");
  });

  test("catalog flags GPT-5.6 and GPT-6 direct-openai rows", () => {
    const openai = PROVIDER_CATALOG.find((p) => p.id === "openai");
    const flagged = (openai?.models ?? [])
      .filter((m) => m.supportsPromptCacheBreakpoints)
      .map((m) => m.id)
      .sort();
    expect(flagged).toEqual([
      "gpt-5.6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-6-astra",
      "gpt-6-luna",
      "gpt-6-sol",
    ]);
  });
});

type ResponsesEvent =
  | { type: "response.output_text.delta"; delta: string }
  | {
      type: "response.completed";
      response: {
        model: string;
        usage: { input_tokens: number; output_tokens: number };
      };
    };

const OK_RESPONSES_EVENTS: ResponsesEvent[] = [
  { type: "response.output_text.delta", delta: "ok" },
  {
    type: "response.completed",
    response: {
      model: "test-model",
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  },
];

function makeResponsesStream(
  events: ResponsesEvent[],
): AsyncIterable<ResponsesEvent> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const e of events) {
        yield e;
      }
    },
  };
}

describe("OpenAIResponsesProvider resolvedEndpoint", () => {
  test("reports the base URL observed from the live SDK client", async () => {
    // GIVEN a Responses-API provider configured with an explicit base URL
    // (the transport used for managed OpenAI routing)
    const provider = recordRequests(
      new OpenAIResponsesProvider("test-key", "test-model", {
        baseURL: "https://responses.example.test/v1",
      }),
    );

    // AND a stubbed response stream that leaves the real client instance intact

    const observedBaseUrl = provider["client"].baseURL;
    Object.assign(provider["client"].responses, {
      create: async () => makeResponsesStream(OK_RESPONSES_EVENTS),
    });

    // WHEN a message is sent through the provider
    const response = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ]);

    // THEN the response carries the endpoint read off the live client
    expect(response.resolvedEndpoint).toBe(observedBaseUrl);

    // AND that endpoint reflects the configured host
    expect(response.resolvedEndpoint).toContain("responses.example.test");
  });
});

describe("mapNeutralToolChoiceForResponses (Responses API wire format)", () => {
  // The Responses API named shape omits the chat-completions function wrapper.
  test("uses the un-nested named-function shape", () => {
    // GIVEN the neutral tool_choice union
    // WHEN mapped to the Responses API format
    // THEN string variants match and the named shape has no `function` wrapper
    expect(mapNeutralToolChoiceForResponses({ type: "auto" })).toBe("auto");
    expect(mapNeutralToolChoiceForResponses({ type: "any" })).toBe("required");
    expect(mapNeutralToolChoiceForResponses({ type: "none" })).toBe("none");
    expect(
      mapNeutralToolChoiceForResponses({ type: "tool", name: "bash" }),
    ).toEqual({ type: "function", name: "bash" });
    expect(mapNeutralToolChoiceForResponses({ type: "bogus" })).toBeUndefined();
  });
});
