import assert from "node:assert/strict";
import { beforeEach, describe, expect, test } from "bun:test";

import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { resolveInlineBlockArray } from "../../persistence/message-content-file.js";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "../../prompts/cache-boundary.js";
import { ToolDefinition } from "../../tools/tool-types.js";
import { createAbortReason } from "../../util/abort-reasons.js";
import { ProviderError, ProviderErrorReason } from "../../util/errors.js";
import {
  isPlaceholderSentinelText,
  PLACEHOLDER_BLOCKS_OMITTED,
  PLACEHOLDER_EMPTY_TURN,
} from "../placeholder-sentinels.js";
import type { ContentBlock, Message } from "../types.js";
import { ContextOverflowError } from "../types.js";
import { AnthropicProvider, MAX_PAUSE_TURN_CONTINUATIONS } from "./client.js";

function makeMessage(overrides: {
  stop_reason: Anthropic.Message["stop_reason"];
  content: Anthropic.ContentBlock[];
  usage?: Partial<Anthropic.Usage>;
}): Anthropic.Message {
  return {
    id: "msg_test",
    container: null,
    type: "message",
    role: "assistant",
    model: "claude-opus-4-6",
    stop_sequence: null,
    content: overrides.content,
    stop_reason: overrides.stop_reason,
    usage: {
      cache_creation: null,
      inference_geo: null,
      server_tool_use: null,
      service_tier: null,
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      ...overrides.usage,
    },
  };
}

function textBlock(text: string): Anthropic.ContentBlock {
  return { type: "text", text, citations: null };
}

function serverToolUseBlock(id: string): Anthropic.ContentBlock {
  return {
    type: "server_tool_use",
    id,
    name: "web_search",
    caller: { type: "direct" },
    input: { query: "test" },
  };
}

/**
 * Stub the SDK client on a provider instance. Every stream call records its
 * params and resolves to the next response in `responses` (repeating the last
 * one once exhausted). Both the plain and beta endpoints share the recorder —
 * which endpoint fires depends on the model's beta set.
 */
function stubProvider(
  responses: Anthropic.Message[],
  model = "claude-opus-4-6",
) {
  const provider = recordRequests(new AnthropicProvider("test-key", model));
  const wireSchema = z.object({
    betas: z.array(z.string()).optional(),
    thinking: z
      .object({
        type: z.string().optional(),
        budget_tokens: z.number().optional(),
        block_binding: z.unknown().optional(),
      })
      .optional(),
    messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
  });
  const calls: Array<z.infer<typeof wireSchema>> = [];
  const stream = (
    params: Anthropic.MessageStreamParams,
    options?: { body?: unknown },
  ) => {
    calls.push(wireSchema.parse(options?.body ?? params));
    const response =
      responses[Math.min(calls.length - 1, responses.length - 1)];
    return {
      on() {
        return this;
      },
      async finalMessage() {
        return response;
      },
    };
  };
  Object.assign(provider["client"], { baseURL: "https://api.anthropic.com" });
  Object.assign(provider["client"].messages, { stream });
  Object.assign(provider["client"].beta.messages, { stream });
  return { provider, calls };
}

describe("pause_turn continuation", () => {
  test("resends the paused assistant content as-is and merges the segments", async () => {
    const pausedContent = [
      textBlock("Searching..."),
      serverToolUseBlock("srvtoolu_1"),
    ];
    const { provider, calls } = stubProvider([
      makeMessage({
        stop_reason: "pause_turn",
        content: pausedContent,
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
      makeMessage({
        stop_reason: "end_turn",
        content: [textBlock("Done")],
        usage: {
          input_tokens: 20,
          output_tokens: 7,
          cache_creation_input_tokens: 3,
          cache_read_input_tokens: 4,
        },
      }),
    ]);

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "search something" }] },
    ]);

    expect(calls.length).toBe(2);
    // The continuation appends the paused assistant message unchanged.
    expect(calls[1].messages.length).toBe(calls[0].messages.length + 1);
    const appended = calls[1].messages[calls[1].messages.length - 1];
    expect(appended.role).toBe("assistant");
    expect(appended.content).toBe(pausedContent);

    // Content is the concatenation of the paused segment and the final one.
    expect(result.content).toEqual([
      { type: "text", text: "Searching..." },
      {
        type: "server_tool_use",
        id: "srvtoolu_1",
        name: "web_search",
        input: { query: "test" },
      },
      { type: "text", text: "Done" },
    ]);
    expect(result.stopReason).toBe("end_turn");

    // Usage sums across both billed requests (input includes cache tokens).
    expect(result.usage.inputTokens).toBe(10 + 20 + 3 + 4);
    expect(result.usage.outputTokens).toBe(12);
    expect(result.usage.cacheCreationInputTokens).toBe(3);
    expect(result.usage.cacheReadInputTokens).toBe(4);
  });

  test("a turn that never pauses issues a single request", async () => {
    const { provider, calls } = stubProvider([
      makeMessage({
        stop_reason: "end_turn",
        content: [textBlock("Hi")],
        usage: { input_tokens: 8, output_tokens: 2 },
      }),
    ]);

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]);

    expect(calls.length).toBe(1);
    expect(result.content).toEqual([{ type: "text", text: "Hi" }]);
    expect(result.stopReason).toBe("end_turn");
    expect(result.usage.inputTokens).toBe(8);
    expect(result.usage.cacheCreationInputTokens).toBeUndefined();
    expect(result.usage.cacheReadInputTokens).toBeUndefined();
  });

  test("stops resending at the continuation cap and returns the paused response", async () => {
    const { provider, calls } = stubProvider([
      makeMessage({
        stop_reason: "pause_turn",
        content: [serverToolUseBlock("srvtoolu_stuck")],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ]);

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "search forever" }] },
    ]);

    expect(calls.length).toBe(1 + MAX_PAUSE_TURN_CONTINUATIONS);
    expect(result.stopReason).toBe("pause_turn");
    // Every billed request's usage is accounted for.
    expect(result.usage.inputTokens).toBe(1 + MAX_PAUSE_TURN_CONTINUATIONS);
  });
});

// ---------------------------------------------------------------------------
// Mock Anthropic SDK — must be before importing the provider
// ---------------------------------------------------------------------------

/**
 * What the provider puts on the wire, as loosely as the tests read it —
 * typed once so the read sites need no assertions.
 */
type CapturedBlock = {
  type?: string;
  text?: string;
  thinking?: string;
  cache_control?: { type?: string; ttl?: string };
  [key: string]: unknown;
};
interface CapturedMessage {
  role?: string;
  content: CapturedBlock[];
  [key: string]: unknown;
}
interface CapturedTool {
  name?: string;
  cache_control?: { type?: string; ttl?: string };
  [key: string]: unknown;
}
interface CapturedStreamParams {
  model?: string;
  system: CapturedBlock[];
  messages: CapturedMessage[];
  tools: CapturedTool[];
  betas?: string[];
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  thinking?: unknown;
  reasoning?: unknown;
  output_config?: unknown;
  [key: string]: unknown;
}

let lastStreamParams: CapturedStreamParams | null = null;
let _lastStreamOptions: Record<string, unknown> | null = null;
let lastConstructorArgs: Record<string, unknown> | null = null;

type ScriptedStreamEvent =
  | { kind: "text"; text: string }
  | { kind: "blockStart"; blockType?: "text" }
  | { kind: "blockStop" };

// When set, the mock fires these scripted stream events in order instead of
// the default single "Hello" text event. Tests reset this in beforeEach.
let scriptedStream: ScriptedStreamEvent[] | null = null;

const fakeResponse = {
  content: [{ type: "text", text: "Hello" }],
  model: "claude-sonnet-4-6",
  usage: {
    input_tokens: 100,
    output_tokens: 20,
    cache_creation_input_tokens: 50,
    cache_read_input_tokens: 30,
  },
  stop_reason: "end_turn",
};

class FakeAPIError extends Anthropic.APIError {
  constructor(status: number | undefined, message: string, body?: object) {
    super(status, body, message, new Headers());
    this.message = message;
  }
}
function recordRouter(
  provider: import("../openrouter/client.js").OpenRouterProvider,
) {
  recordRequests(provider["getAnthropicInner"]());
  return provider;
}
function recordRequests(provider: AnthropicProvider) {
  const client = provider["client"];
  lastConstructorArgs = {
    apiKey: client.apiKey,
    authToken: client.authToken,
    baseURL: client.baseURL,
  };
  const stream = (
    params: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => {
    lastStreamParams = JSON.parse(JSON.stringify(params));
    _lastStreamOptions = options ?? null;
    const handlers: Record<string, ((...args: unknown[]) => void)[]> = {};
    return {
      on(event: string, cb: (...args: unknown[]) => void) {
        (handlers[event] ??= []).push(cb);
        return this;
      },
      async finalMessage() {
        if (nextThrown) {
          throw nextThrown;
        }
        if (scriptedStream) {
          for (const event of scriptedStream) {
            if (event.kind === "text") {
              for (const cb of handlers["text"] ?? []) {
                cb(event.text);
              }
            } else if (event.kind === "blockStart") {
              for (const cb of handlers["streamEvent"] ?? []) {
                cb({
                  type: "content_block_start",
                  content_block: { type: event.blockType ?? "text" },
                });
              }
            } else if (event.kind === "blockStop") {
              for (const cb of handlers["streamEvent"] ?? []) {
                cb({ type: "content_block_stop" });
              }
            }
          }
        } else {
          // Default: a single "Hello" text event (preserves existing tests).
          for (const cb of handlers["text"] ?? []) {
            cb("Hello");
          }
        }
        return fakeResponse;
      },
    };
  };

  Object.assign(client.messages, { stream });
  Object.assign(client.beta.messages, { stream });
  return provider;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function userMsg(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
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
    content: [
      { type: "tool_result", tool_use_id: toolUseId, content, is_error: false },
    ],
  };
}

// A stable prefix text block carrying a 1h-TTL cache_control breakpoint, as a
// caller may stamp before the provider sees it. The internal ContentBlock type
// omits cache_control, but callers can stamp it before provider serialization.
function cachedPrefixBlock(text: string): ContentBlock {
  const block = {
    type: "text" as const,
    text,
    cache_control: { type: "ephemeral", ttl: "1h" },
  };
  return block;
}

/**
 * A 1x1 PNG. The send boundary validates image bytes before serialization, so
 * an image fixture has to carry a real signature to reach the wire.
 */
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

const sampleTools: ToolDefinition[] = [
  {
    name: "file_read",
    description: "Read a file",
    input_schema: { type: "object", properties: { path: { type: "string" } } },
  },
  {
    name: "file_write",
    description: "Write a file",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
    },
  },
  {
    name: "bash",
    description: "Run shell commands",
    input_schema: {
      type: "object",
      properties: { command: { type: "string" } },
    },
  },
];

// ---------------------------------------------------------------------------
// Tests — Cache-Control Characterization
// ---------------------------------------------------------------------------

describe("AnthropicProvider — Cache-Control Characterization", () => {
  let provider: AnthropicProvider;

  beforeEach(() => {
    lastStreamParams = null;
    _lastStreamOptions = null;
    lastConstructorArgs = null;
    scriptedStream = null;
    provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6"),
    );
  });

  // -----------------------------------------------------------------------
  // System prompt cache control
  // -----------------------------------------------------------------------
  test("system prompt has cache_control ephemeral with 1h TTL", async () => {
    await provider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
    });

    const system = lastStreamParams!.system;
    expect(system).toHaveLength(1);
    expect(system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("no system param when system prompt is omitted", async () => {
    await provider.sendMessage([userMsg("Hi")]);

    expect(lastStreamParams!.system).toBeUndefined();
  });

  test("sends disabled thinking config natively", async () => {
    await provider.sendMessage([userMsg("Hi")], {
      config: { thinking: { type: "disabled" } },
    });

    expect(lastStreamParams!.thinking).toEqual({ type: "disabled" });
  });

  test("drops unsigned thinking blocks from prior assistant messages", async () => {
    await provider.sendMessage([
      userMsg("Hi"),
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "non-native reasoning", signature: "" },
          { type: "text", text: "I can help." },
        ],
      },
      userMsg("Continue"),
    ]);

    const messages = lastStreamParams!.messages;
    const assistant = messages.find((message) => message.role === "assistant");

    expect(assistant?.content).toEqual([{ type: "text", text: "I can help." }]);
  });

  test("renders the system prompt as a single 1h-cached block", async () => {
    const prompt = "You are a helpful assistant.";

    await provider.sendMessage([userMsg("Hi")], { systemPrompt: prompt });

    const system = lastStreamParams!.system;
    expect(system).toHaveLength(1);
    expect(system[0].text).toBe(prompt);
    expect(system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("applies the standard 4-breakpoint cache layout in a tool-use loop", async () => {
    // system(1) + tools(1) + turn-start(1) + tail(1) = 4, the Anthropic
    // per-request cap.  All four breakpoints should be present.
    const prompt = "You are a helpful assistant.";
    const messages: Message[] = [
      userMsg("Do something"),
      toolUseMsg("tu_1", "bash"),
      toolResultMsg("tu_1", "output"),
    ];
    await provider.sendMessage(messages, {
      tools: sampleTools,
      systemPrompt: prompt,
    });

    const system = lastStreamParams!.system;
    expect(system).toHaveLength(1);
    expect(system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

    const tools = lastStreamParams!.tools;
    expect(tools[tools.length - 1].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });

    const sent = lastStreamParams!.messages;
    const turnStart = sent[0];
    expect(
      turnStart.content[turnStart.content.length - 1].cache_control,
    ).toEqual({ type: "ephemeral", ttl: "1h" });
    const lastMsg = sent[sent.length - 1];
    expect(lastMsg.content[lastMsg.content.length - 1].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
  });

  test("splits a boundary-carrying system prompt into two cached blocks and drops the tool breakpoint", async () => {
    /**
     * Tests that the SYSTEM_PROMPT_CACHE_BOUNDARY marker yields two
     * independently cached system blocks, and that the explicit
     * last-tool breakpoint is suppressed (the first system breakpoint
     * already covers tools) so the total stays within Anthropic's
     * 4-breakpoint budget.
     */
    // GIVEN a system prompt carrying a cache boundary, plus tools and a
    // tool-use loop (so turn-start and tail breakpoints also apply)
    const prompt = `stable sections${SYSTEM_PROMPT_CACHE_BOUNDARY}volatile sections`;
    const messages: Message[] = [
      userMsg("Do something"),
      toolUseMsg("tu_1", "bash"),
      toolResultMsg("tu_1", "output"),
    ];

    // WHEN the message is sent
    await provider.sendMessage(messages, {
      tools: sampleTools,
      systemPrompt: prompt,
    });

    // THEN the system prompt is split into two blocks, each 1h-cached
    const system = lastStreamParams!.system;
    expect(system).toHaveLength(2);
    expect(system[0].text).toBe("stable sections");
    expect(system[1].text).toBe("volatile sections");
    expect(system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(system[1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

    // AND no tool carries a breakpoint (system block 1 covers them)
    const tools = lastStreamParams!.tools;
    for (const tool of tools) {
      expect(tool.cache_control).toBeUndefined();
    }

    // AND the turn-start and tail message breakpoints are unchanged,
    // keeping the total at the 4-breakpoint cap
    const sent = lastStreamParams!.messages;
    const turnStart = sent[0];
    expect(
      turnStart.content[turnStart.content.length - 1].cache_control,
    ).toEqual({ type: "ephemeral", ttl: "1h" });
    const lastMsg = sent[sent.length - 1];
    expect(lastMsg.content[lastMsg.content.length - 1].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
  });

  test("keeps the last-tool breakpoint when the system prompt has no boundary", async () => {
    /**
     * Tests that a boundary-free system prompt preserves the explicit
     * tool breakpoint (single system block leaves budget for it).
     */
    // GIVEN a system prompt without a cache boundary and tools
    // WHEN the message is sent
    await provider.sendMessage([userMsg("Hi")], {
      tools: sampleTools,
      systemPrompt: "You are helpful.",
    });

    // THEN the last tool keeps its breakpoint
    const tools = lastStreamParams!.tools;
    expect(tools[tools.length - 1].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
  });

  // -----------------------------------------------------------------------
  // Tool cache control
  // -----------------------------------------------------------------------
  test("only last tool definition includes cache_control", async () => {
    await provider.sendMessage([userMsg("Hi")], { tools: sampleTools });

    const tools = lastStreamParams!.tools;
    expect(tools).toHaveLength(3);

    // First two tools: no cache_control
    expect(tools[0].cache_control).toBeUndefined();
    expect(tools[1].cache_control).toBeUndefined();

    // Last tool: cache_control ephemeral
    expect(tools[2].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("single tool gets cache_control", async () => {
    await provider.sendMessage([userMsg("Hi")], { tools: [sampleTools[0]] });

    const tools = lastStreamParams!.tools;
    expect(tools).toHaveLength(1);
    expect(tools[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("preserves a caller's 1h block cache_control and sends the extended-cache beta (non-Haiku)", async () => {
    // A caller that stamps a stable prefix block with a 1h TTL: the non-Haiku
    // path must forward it unchanged and send the beta header.
    await provider.sendMessage([
      {
        role: "user",
        content: [
          cachedPrefixBlock("stable pages block"),
          { type: "text", text: "volatile current message" },
        ],
      },
    ]);

    const messages = lastStreamParams!.messages;
    expect(messages[0].content[0].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
    expect(lastStreamParams!.betas).toContain("extended-cache-ttl-2025-04-11");
  });

  test("strips ttl from a caller's block cache_control and omits the beta for Haiku", async () => {
    // Haiku doesn't support the extended-cache-ttl beta, so a caller-stamped
    // 1h ttl on a message block must be stripped before sending.
    const haiku = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-haiku-4-5-20251001"),
    );
    await haiku.sendMessage([
      {
        role: "user",
        content: [
          cachedPrefixBlock("stable pages block"),
          { type: "text", text: "volatile current message" },
        ],
      },
    ]);

    const messages = lastStreamParams!.messages;
    expect(messages[0].content[0].cache_control).toEqual({ type: "ephemeral" });
    expect(messages[0].content[0].cache_control).not.toHaveProperty("ttl");
    expect(lastStreamParams!.betas ?? []).not.toContain(
      "extended-cache-ttl-2025-04-11",
    );
  });

  test("disableCache sends no cache_control anywhere and strips caller-stamped block markers", async () => {
    // A one-shot call site that opted out of prompt caching: no breakpoint
    // on system, tools, turn-start, or tail — and a caller-stamped block
    // marker is removed rather than forwarded.
    const messages: Message[] = [
      {
        role: "user",
        content: [
          cachedPrefixBlock("stable pages block"),
          { type: "text", text: "Do something" },
        ],
      },
      toolUseMsg("tu_1", "bash"),
      toolResultMsg("tu_1", "output"),
    ];
    await provider.sendMessage(messages, {
      tools: sampleTools,
      systemPrompt: "You are a helpful assistant.",
      config: { disableCache: true },
    });

    const system = lastStreamParams!.system;
    expect(system[0].cache_control).toBeUndefined();

    const tools = lastStreamParams!.tools;
    for (const tool of tools) {
      expect(tool.cache_control).toBeUndefined();
    }

    const sent = lastStreamParams!.messages;
    for (const message of sent) {
      for (const block of message.content) {
        expect(block.cache_control).toBeUndefined();
      }
    }
  });

  test("v3-shape call (system + tools + cached prefix block) stays within the 4-breakpoint cap", async () => {
    // Mirrors a v3 L2 selector call: a system prompt, a forced tool, and a user
    // message whose stable <pages> block carries a cache_control breakpoint
    // followed by the volatile current-message block. The preserved prefix
    // breakpoint plus the client's system/tools/turn-start anchors must total
    // exactly Anthropic's max of 4.
    await provider.sendMessage(
      [
        {
          role: "user",
          content: [
            cachedPrefixBlock("stable pages block"),
            { type: "text", text: "volatile current message" },
          ],
        },
      ],
      { systemPrompt: "Select relevant pages.", tools: [sampleTools[0]] },
    );

    let breakpoints = 0;
    const system: Array<{ cache_control?: unknown }> | undefined =
      lastStreamParams!.system;
    for (const b of system ?? []) {
      if (b.cache_control) {
        breakpoints++;
      }
    }
    const tools: Array<{ cache_control?: unknown }> | undefined =
      lastStreamParams!.tools;
    for (const t of tools ?? []) {
      if (t.cache_control) {
        breakpoints++;
      }
    }
    const messages = lastStreamParams!.messages;
    for (const m of messages) {
      for (const b of m.content) {
        if (b.cache_control) {
          breakpoints++;
        }
      }
    }

    expect(breakpoints).toBe(4);
    // The stable pages block specifically must hold the preserved breakpoint.
    expect(messages[0].content[0].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
  });

  test("no tools param when tools are omitted", async () => {
    await provider.sendMessage([userMsg("Hi")]);

    expect(lastStreamParams!.tools).toBeUndefined();
  });

  // -----------------------------------------------------------------------
  // Advancing tail — 5m cache on last block after turn-starting message
  // -----------------------------------------------------------------------
  test("no advancing tail cache when turn-starting user message is last", async () => {
    await provider.sendMessage([userMsg("Hello")]);

    // No top-level cache_control — would conflict with the 1h block breakpoint
    expect(
      jsonObjectSchema.parse(lastStreamParams).cache_control,
    ).toBeUndefined();
  });

  test("advancing tail: 5m cache on last block when tool results follow turn-starting message", async () => {
    const messages: Message[] = [
      userMsg("Do something"),
      toolUseMsg("tu_1", "bash"),
      toolResultMsg("tu_1", "output"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // Turn-starting user message (first) keeps 1h
    const turnStart = sent[0];
    const turnStartLast = turnStart.content[turnStart.content.length - 1];
    expect(turnStartLast.cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });

    // Last message (tool_result) gets the advancing tail at the configured
    // TTL (default 1h)
    const lastMessage = sent[sent.length - 1];
    const lastBlock = lastMessage.content[lastMessage.content.length - 1];
    expect(lastBlock.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("turn-starting user message gets 1h cache on last block", async () => {
    const messages: Message[] = [
      userMsg("Turn 1"),
      assistantMsg("Response 1"),
      userMsg("Turn 2"),
      assistantMsg("Response 2"),
      userMsg("Turn 3"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    const userMessages = sent.filter((m) => m.role === "user");
    // Oldest user message (Turn 1) has no cache_control
    for (const block of userMessages[0].content) {
      expect(block.cache_control).toBeUndefined();
    }
    // Previous-turn anchor (Turn 2) gets 1h cache on its last block to
    // preserve the cached prefix across turn transitions
    const prevTurn = userMessages[userMessages.length - 2];
    const prevTurnLast = prevTurn.content[prevTurn.content.length - 1];
    expect(prevTurnLast.cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
    // Current-turn anchor (Turn 3) gets 1h cache on its last block
    const lastUser = userMessages[userMessages.length - 1];
    const lastBlock = lastUser.content[lastUser.content.length - 1];
    expect(lastBlock.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("disableTurnStartCache suppresses the 1h breakpoint on the turn-starting user message", async () => {
    // One-shot callers (e.g. the memory router) send a single user message
    // per call with content that changes every time. Caching the turn-start
    // block would create unused entries — `disableTurnStartCache: true`
    // opts out.
    await provider.sendMessage([userMsg("Pick relevant pages")], {
      config: { disableTurnStartCache: true },
    });

    const sent = lastStreamParams!.messages;
    const lastBlock = sent[0].content[sent[0].content.length - 1];
    expect(lastBlock.cache_control).toBeUndefined();
  });

  test("previous-turn anchor is NOT applied during a tool-use loop", async () => {
    // When the request is mid tool-use (last msg is a tool_result), the
    // turn-start anchor already covers the long prefix, so we must not
    // place a second anchor on the prior turn — that would push us over
    // the 4-breakpoint budget without adding cache value.
    const messages: Message[] = [
      userMsg("Turn 1"),
      assistantMsg("Response 1"),
      userMsg("Turn 2"),
      toolUseMsg("tu_1", "bash"),
      toolResultMsg("tu_1", "output"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;
    // Turn 1 user message must have no cache_control (would be the
    // prev-turn-anchor if we applied it, which we shouldn't here)
    const turn1 = sent[0];
    for (const block of turn1.content) {
      expect(block.cache_control).toBeUndefined();
    }
  });

  // -----------------------------------------------------------------------
  // mutableLatestUserMessage — volatile trailing user message cache anchor
  // -----------------------------------------------------------------------
  test("mutableLatestUserMessage: first-of-turn moves the 1h anchor off the volatile latest message and bridges it with a 5m tail", async () => {
    // The latest user message carries per-turn-volatile content (e.g. an
    // injected memory block). The 1h anchor must move off it onto the most
    // recent stable user message so the cached prefix stays reusable across
    // turns; the volatile message still gets a cheap 5m tail breakpoint so the
    // next request in the same turn has an exact, reachable boundary.
    const messages: Message[] = [
      userMsg("Turn 1"),
      assistantMsg("Response 1"),
      userMsg("Turn 2 (volatile)"),
    ];
    await provider.sendMessage(messages, {
      config: { mutableLatestUserMessage: true },
    });

    const sent = lastStreamParams!.messages;
    const userMessages = sent.filter((m) => m.role === "user");

    // Latest (turn-start) user message gets the tail bridge, never the
    // long-TTL anchor — it's volatile. The bridge TTL is the configured
    // cacheTtl (default 1h), same as every other breakpoint.
    const latest = userMessages[userMessages.length - 1];
    const latestLast = latest.content[latest.content.length - 1];
    expect(latestLast.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

    // Previous stable user message (Turn 1) becomes the primary 1h anchor.
    const prev = userMessages[userMessages.length - 2];
    const prevLast = prev.content[prev.content.length - 1];
    expect(prevLast.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("mutableLatestUserMessage absent: breakpoint placement is byte-identical to default behavior (v2 regression guard)", async () => {
    const messages: Message[] = [
      userMsg("Turn 1"),
      assistantMsg("Response 1"),
      userMsg("Turn 2"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;
    const userMessages = sent.filter((m) => m.role === "user");

    // Current-turn (latest) anchor keeps 1h.
    const latest = userMessages[userMessages.length - 1];
    const latestLast = latest.content[latest.content.length - 1];
    expect(latestLast.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    // Previous-turn anchor keeps 1h.
    const prev = userMessages[userMessages.length - 2];
    const prevLast = prev.content[prev.content.length - 1];
    expect(prevLast.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("mutableLatestUserMessage: a volatile turn start keeps the 5m TTL through its tool-use loop", async () => {
    // The turn start is fixed for the rest of the turn, so it stays markable;
    // but it is volatile ACROSS turns, so the long TTL would buy a write that
    // can never be read back. Upgrading it here would also mark the same block
    // at a second TTL, billing two writes for one reusable prefix.
    const messages: Message[] = [
      userMsg("Turn 1"),
      assistantMsg("Response 1"),
      userMsg("Turn 2"),
      toolUseMsg("tu_1", "bash"),
      toolResultMsg("tu_1", "output"),
    ];
    await provider.sendMessage(messages, {
      config: { mutableLatestUserMessage: true },
    });

    const sent = lastStreamParams!.messages;

    const turn2 = sent[2];
    const turn2Last = turn2.content[turn2.content.length - 1];
    expect(turn2Last.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("mutableLatestUserMessage: volatile first turn carries the 5m tail but no long-TTL anchor", async () => {
    await provider.sendMessage([userMsg("First ever turn (volatile)")], {
      config: { mutableLatestUserMessage: true },
    });

    const sent = lastStreamParams!.messages;
    // The only user message is volatile, so it gets no 1h anchor: those bytes
    // do not recur next turn. It does get the 5m tail; the message is fixed
    // within its own turn, so the tool-loop calls that follow read the system
    // prompt, tools, and opening message back instead of re-writing them.
    const lastBlock = sent[0].content[sent[0].content.length - 1];
    expect(lastBlock.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("mutableLatestUserMessage: volatile first turn with disableTurnStartCache places no message breakpoint", async () => {
    // One-shot call sites opt out of paying for a turn-start write; the 5m
    // bridge lands on that same block, so it honors the same opt-out.
    await provider.sendMessage([userMsg("One-shot (volatile)")], {
      config: { mutableLatestUserMessage: true, disableTurnStartCache: true },
    });

    const sent = lastStreamParams!.messages;
    const lastBlock = sent[0].content[sent[0].content.length - 1];
    expect(lastBlock.cache_control).toBeUndefined();
  });

  test("mutableLatestUserMessage: first-of-turn after a long autonomous tail bridges the volatile latest message so the next call stays within the lookback window", async () => {
    // Reproduces the memory-retrospective / heartbeat case: a long run of
    // autonomous assistant + tool turns sits between the previous user message
    // and the volatile latest one. The 1h anchor moves back onto the previous
    // user message (now >20 content blocks away); without a breakpoint on the
    // latest message the next request's anchor would land beyond Anthropic's
    // ~20-block lookback and re-create the whole prefix. The 5m tail bridge
    // gives the next call an exact, reachable boundary.
    const tail: Message[] = [];
    for (let i = 0; i < 8; i++) {
      tail.push(
        assistantMsg(`heartbeat ${i}`),
        toolUseMsg(`hb_${i}`, "bash"),
        toolResultMsg(`hb_${i}`, "wake"),
      );
    }
    // End the tail on an assistant message so the latest user message is not
    // merged with a preceding tool_result (both user role).
    tail.push(assistantMsg("still here"));
    const messages: Message[] = [
      userMsg("Turn 1"),
      ...tail,
      userMsg("Turn 2 (volatile)"),
    ];
    await provider.sendMessage(messages, {
      config: { mutableLatestUserMessage: true },
    });

    const sent = lastStreamParams!.messages;
    const findUser = (text: string) =>
      sent.find(
        (m) => m.role === "user" && m.content.some((b) => b.text === text),
      )!;

    // The volatile latest message gets the 5m tail bridge.
    const turn2 = findUser("Turn 2 (volatile)");
    const turn2Last = turn2.content[turn2.content.length - 1];
    expect(turn2Last.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

    // The previous stable user message — across the whole autonomous tail —
    // is the 1h anchor.
    const turn1 = findUser("Turn 1");
    const turn1Last = turn1.content[turn1.content.length - 1];
    expect(turn1Last.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("mutableLatestUserMessage absent: the same long autonomous tail gets no extra tail bridge (placement unchanged)", async () => {
    // Regression guard: the tail bridge is gated on the volatile-latest flag,
    // not on tail length. With the flag off, the latest message keeps the
    // ordinary 1h turn-start anchor and no 5m bridge is added.
    const tail: Message[] = [];
    for (let i = 0; i < 8; i++) {
      tail.push(
        assistantMsg(`heartbeat ${i}`),
        toolUseMsg(`hb_${i}`, "bash"),
        toolResultMsg(`hb_${i}`, "wake"),
      );
    }
    // End the tail on an assistant message so the latest user message is not
    // merged with a preceding tool_result (both user role).
    tail.push(assistantMsg("still here"));
    const messages: Message[] = [userMsg("Turn 1"), ...tail, userMsg("Turn 2")];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;
    const findUser = (text: string) =>
      sent.find(
        (m) => m.role === "user" && m.content.some((b) => b.text === text),
      )!;

    // Latest message keeps the 1h turn-start anchor — no 5m bridge.
    const turn2 = findUser("Turn 2");
    const turn2Last = turn2.content[turn2.content.length - 1];
    expect(turn2Last.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    // Previous-turn anchor keeps 1h.
    const turn1 = findUser("Turn 1");
    const turn1Last = turn1.content[turn1.content.length - 1];
    expect(turn1Last.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("mutableLatestUserMessage + disableTurnStartCache: the first-of-turn tail bridge is suppressed on the volatile latest block", async () => {
    // The volatile-latest tail bridge lands on the turn-start block, so it must
    // honor disableTurnStartCache (the explicit opt-out from paid cache writes
    // on volatile turn-start content) just like the long-TTL anchor does. The
    // previous-turn anchor is unaffected — it targets a stable prior block.
    const messages: Message[] = [
      userMsg("Turn 1"),
      assistantMsg("Response 1"),
      userMsg("Turn 2 (volatile)"),
    ];
    await provider.sendMessage(messages, {
      config: { mutableLatestUserMessage: true, disableTurnStartCache: true },
    });

    const sent = lastStreamParams!.messages;
    const userMessages = sent.filter((m) => m.role === "user");

    // Latest (turn-start) user message gets NO breakpoint — disableTurnStartCache
    // suppresses the 5m bridge.
    const latest = userMessages[userMessages.length - 1];
    for (const block of latest.content) {
      expect(block.cache_control).toBeUndefined();
    }

    // Previous stable user message (Turn 1) still gets the 1h anchor.
    const prev = userMessages[userMessages.length - 2];
    const prevLast = prev.content[prev.content.length - 1];
    expect(prevLast.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("mutableLatestUserMessage is not forwarded to the Anthropic API", async () => {
    await provider.sendMessage([userMsg("Hi")], {
      config: { mutableLatestUserMessage: true },
    });
    expect(
      jsonObjectSchema.parse(lastStreamParams).mutableLatestUserMessage,
    ).toBeUndefined();
  });

  test("promptCacheKey is not forwarded to the Anthropic API", async () => {
    // Reaches this client on OpenRouter's anthropic/* delegation path;
    // Anthropic rejects unknown fields with "Extra inputs are not permitted".
    await provider.sendMessage([userMsg("Hi")], {
      config: { promptCacheKey: "conv-1" },
    });
    expect(
      jsonObjectSchema.parse(lastStreamParams).promptCacheKey,
    ).toBeUndefined();
  });

  // -----------------------------------------------------------------------
  // Negative: assistant messages never get cache_control
  // -----------------------------------------------------------------------
  test("assistant messages do not get cache_control", async () => {
    const messages: Message[] = [
      userMsg("Hi"),
      assistantMsg("Hello!"),
      userMsg("How are you?"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;
    const assistantMsgs = sent.filter((m) => m.role === "assistant");
    for (const a of assistantMsgs) {
      if (Array.isArray(a.content)) {
        for (const block of a.content) {
          expect(block.cache_control).toBeUndefined();
        }
      }
    }
  });

  // -----------------------------------------------------------------------
  // Multi-block user message: cache lands on LAST block
  // -----------------------------------------------------------------------
  test("multi-block single user message gets cache on last block", async () => {
    const multiBlockUser: Message = {
      role: "user",
      content: [
        { type: "text", text: "First block" },
        { type: "text", text: "Second block" },
      ],
    };
    await provider.sendMessage([multiBlockUser]);

    const sent = lastStreamParams!.messages;
    const user = sent[0];
    expect(user.content[0].cache_control).toBeUndefined();
    expect(user.content[1].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
  });

  // -----------------------------------------------------------------------
  // Usage: cache tokens are aggregated into inputTokens
  // -----------------------------------------------------------------------
  test("usage aggregates cache tokens into inputTokens", async () => {
    const result = await provider.sendMessage([userMsg("Hi")]);

    expect(result.usage.inputTokens).toBe(100 + 50 + 30); // input + creation + read
    expect(result.usage.cacheCreationInputTokens).toBe(50);
    expect(result.usage.cacheReadInputTokens).toBe(30);
  });

  // -----------------------------------------------------------------------
  // Cache compatibility with workspace context injection
  // -----------------------------------------------------------------------
  test("workspace-prepended single user message gets cache on last block", async () => {
    // Simulates what applyRuntimeInjections does: prepend workspace block, keep user text as trailing
    const workspaceInjectedUser: Message = {
      role: "user",
      content: [
        {
          type: "text",
          text: "<workspace>\nRoot: /sandbox\nDirectories: src, tests\n</workspace>",
        },
        { type: "text", text: "What files are in src?" },
      ],
    };
    await provider.sendMessage([workspaceInjectedUser]);

    const sent = lastStreamParams!.messages;
    const user = sent[0];
    expect(user.content).toHaveLength(2);
    // Workspace block (first): no cache_control
    expect(user.content[0].cache_control).toBeUndefined();
    // User text (last): cache_control with 1h TTL
    expect(user.content[1].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
  });

  test("workspace + multi-block single user message: cache on last block only", async () => {
    // Simulates workspace prepended + extra context block appended
    const injectedUser: Message = {
      role: "user",
      content: [
        {
          type: "text",
          text: "<workspace>\nRoot: /sandbox\nDirectories: src, tests\n</workspace>",
        },
        { type: "text", text: "Help me debug this" },
        {
          type: "text",
          text: "<dynamic_profile>\nUser prefers TypeScript.\n</dynamic_profile>",
        },
      ],
    };
    await provider.sendMessage([injectedUser]);

    const sent = lastStreamParams!.messages;
    const user = sent[0];
    expect(user.content).toHaveLength(3);
    // Only last block gets cache_control
    expect(user.content[0].cache_control).toBeUndefined();
    expect(user.content[1].cache_control).toBeUndefined();
    expect(user.content[2].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
  });

  // -----------------------------------------------------------------------
  // ensureToolPairing — tool_use / tool_result pairing repair
  // -----------------------------------------------------------------------

  test("tool_use with missing tool_result gets synthetic result injected", async () => {
    const messages: Message[] = [
      userMsg("Do something"),
      toolUseMsg("tu_1", "file_read"),
      userMsg("Thanks"), // user text but no tool_result for tu_1
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // The second user message (after assistant) should now contain a synthetic tool_result
    const userAfterAssistant = sent[2];
    expect(userAfterAssistant.role).toBe("user");
    // Anthropic expects tool_result blocks to start the immediate next user message.
    expect(userAfterAssistant.content[0].type).toBe("tool_result");
    const toolResults = userAfterAssistant.content.filter(
      (b) => b.type === "tool_result",
    );
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0].tool_use_id).toBe("tu_1");
    expect(toolResults[0].is_error).toBe(true);
  });

  test("tool_use at end of messages gets synthetic user message appended", async () => {
    const messages: Message[] = [
      userMsg("Read file"),
      toolUseMsg("tu_end", "file_read"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // A synthetic user message should have been appended
    expect(sent).toHaveLength(3);
    expect(sent[2].role).toBe("user");
    const toolResults = sent[2].content.filter((b) => b.type === "tool_result");
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0].tool_use_id).toBe("tu_end");
  });

  test("tool_use with matching tool_result passes through unchanged", async () => {
    const messages: Message[] = [
      userMsg("Read file"),
      toolUseMsg("tu_ok", "file_read"),
      toolResultMsg("tu_ok", "file contents"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // No synthetic messages or blocks added
    expect(sent).toHaveLength(3);
    const toolResults = sent[2].content.filter((b) => b.type === "tool_result");
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0].tool_use_id).toBe("tu_ok");
  });

  test("reconstructs collapsed assistant/tool_result/user timeline before sending", async () => {
    const messages: Message[] = [
      userMsg("Read files"),
      {
        role: "assistant",
        content: [
          { type: "text", text: "Working on it." },
          { type: "tool_use", id: "tu_a", name: "file_read", input: {} },
          { type: "tool_use", id: "tu_b", name: "bash", input: {} },
          { type: "text", text: "One moment." },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "<workspace>\nRoot: /sandbox\n</workspace>",
          },
          {
            type: "tool_result",
            tool_use_id: "tu_b",
            content: "result B",
            is_error: false,
          },
          { type: "text", text: "continue please" },
          {
            type: "tool_result",
            tool_use_id: "tu_a",
            content: "result A",
            is_error: false,
          },
        ],
      },
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // Input had 3 messages, but the collapsed history shape should be expanded:
    // user, assistant(tool_use...), user(tool_results), assistant(carryover text), user(remaining text)
    expect(sent).toHaveLength(5);

    expect(sent[1].role).toBe("assistant");
    expect(sent[1].content.map((b) => b.type)).toEqual([
      "text",
      "tool_use",
      "tool_use",
    ]);

    expect(sent[2].role).toBe("user");
    expect(sent[2].content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "tu_a",
    });
    expect(sent[2].content[1]).toMatchObject({
      type: "tool_result",
      tool_use_id: "tu_b",
    });
    expect(sent[2].content).toHaveLength(2);

    expect(sent[3].role).toBe("assistant");
    expect(sent[3].content.map((b) => b.type)).toEqual(["text"]);

    expect(sent[4].role).toBe("user");
    expect(sent[4].content.map((b) => b.type)).toEqual(["text", "text"]);
  });

  test("multiple tool_use with partial results gets missing ones filled", async () => {
    const messages: Message[] = [
      userMsg("Do things"),
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_a", name: "file_read", input: {} },
          { type: "tool_use", id: "tu_b", name: "file_write", input: {} },
          { type: "tool_use", id: "tu_c", name: "bash", input: {} },
        ],
      },
      // Only tu_a has a result
      toolResultMsg("tu_a", "result A"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    const userAfterAssistant = sent[2];
    const toolResults = userAfterAssistant.content.filter(
      (b) => b.type === "tool_result",
    );
    expect(toolResults).toHaveLength(3);
    expect(userAfterAssistant.content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "tu_a",
    });
    expect(userAfterAssistant.content[1]).toMatchObject({
      type: "tool_result",
      tool_use_id: "tu_b",
    });
    expect(userAfterAssistant.content[2]).toMatchObject({
      type: "tool_result",
      tool_use_id: "tu_c",
    });

    // tu_a: original result
    expect(
      toolResults.find((r) => r.tool_use_id === "tu_a")!.is_error,
    ).toBeFalsy();
    // tu_b and tu_c: synthetic
    expect(toolResults.find((r) => r.tool_use_id === "tu_b")!.is_error).toBe(
      true,
    );
    expect(toolResults.find((r) => r.tool_use_id === "tu_c")!.is_error).toBe(
      true,
    );
  });

  test("consecutive assistant messages with tool_use each get synthetic results", async () => {
    const messages: Message[] = [
      userMsg("Start"),
      toolUseMsg("tu_1", "file_read"),
      // missing tool_result for tu_1, then another assistant
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_2", name: "bash", input: {} }],
      },
      userMsg("Done"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // Should be: user, assistant(tu_1), synthetic_user(tu_1), assistant(tu_2), user_with_synthetic(tu_2)
    expect(sent).toHaveLength(5);
    expect(sent[0].role).toBe("user");
    expect(sent[1].role).toBe("assistant");
    expect(sent[2].role).toBe("user");
    expect(
      sent[2].content.some(
        (b) => b.type === "tool_result" && b.tool_use_id === "tu_1",
      ),
    ).toBe(true);
    expect(sent[3].role).toBe("assistant");
    expect(sent[4].role).toBe("user");
    expect(
      sent[4].content.some(
        (b) => b.type === "tool_result" && b.tool_use_id === "tu_2",
      ),
    ).toBe(true);
  });

  // -----------------------------------------------------------------------
  // ensureToolPairing — server_tool_use / web_search_tool_result pairing
  // -----------------------------------------------------------------------

  test("orphaned server_tool_use gets synthetic web_search_tool_result injected", async () => {
    // When stream is interrupted, server_tool_use may be stored without its
    // paired web_search_tool_result. repairOrphanedServerToolBlocks should inject
    // a synthetic error web_search_tool_result after the orphan so the model
    // knows the search failed (rather than silently returning zero results).
    const messages: Message[] = [
      userMsg("Search for something"),
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "srvtoolu_abc123",
            name: "web_search",
            input: { query: "test" },
          },
        ],
      },
      userMsg("Thanks"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // server_tool_use stays in the assistant message with synthetic result appended
    expect(sent).toHaveLength(3);
    expect(sent[1].role).toBe("assistant");
    expect(sent[1].content[0].type).toBe("server_tool_use");
    expect(sent[1].content[1].type).toBe("web_search_tool_result");
    expect(sent[1].content[1].tool_use_id).toBe("srvtoolu_abc123");
    expect(sent[1].content[1].content).toEqual({
      type: "web_search_tool_result_error",
      error_code: "unavailable",
    });
    expect(sent[2].role).toBe("user");
    expect(sent[2].content[0].type).toBe("text");
  });

  test("unanswered server_tool_use in the final assistant message is left intact for deferred execution", async () => {
    // When the final assistant message ends with an unanswered
    // server_tool_use, the API executes the search on this request (the
    // pause_turn / deferred-execution contract). The tail must go back
    // verbatim with no synthetic result, or the search is cancelled.
    const messages: Message[] = [
      userMsg("Search something"),
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "srvtoolu_end",
            name: "web_search",
            input: { query: "test" },
          },
        ],
      },
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // Original 2 messages, assistant tail verbatim: no synthetic result
    expect(sent).toHaveLength(2);
    expect(sent[1].role).toBe("assistant");
    expect(sent[1].content).toHaveLength(1);
    expect(sent[1].content[0].type).toBe("server_tool_use");
  });

  test("server_tool_use with matching web_search_tool_result passes through unchanged", async () => {
    const messages: Message[] = [
      userMsg("Search something"),
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "srvtoolu_ok",
            name: "web_search",
            input: { query: "test" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_ok",
            content: [
              {
                type: "web_search_result",
                url: "https://example.com",
                title: "Example",
                encrypted_content: "enc_abc",
              },
            ],
          },
        ],
      },
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // No synthetic messages or blocks added
    expect(sent).toHaveLength(3);
    const resultBlocks = sent[2].content.filter(
      (b) => b.type === "web_search_tool_result",
    );
    expect(resultBlocks).toHaveLength(1);
    expect(resultBlocks[0].tool_use_id).toBe("srvtoolu_ok");
  });

  test("server_tool_use + web_search_tool_result + tool_use in same assistant message stays intact", async () => {
    // This is the core bug scenario: Anthropic returns server_tool_use,
    // web_search_tool_result, text, and tool_use all in one assistant message.
    // The server pair must stay together in the assistant message.
    const messages: Message[] = [
      userMsg("Search and fetch"),
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "srvtoolu_search",
            name: "web_search",
            input: { query: "test" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_search",
            content: [
              {
                type: "web_search_result",
                url: "https://example.com",
                title: "Example",
                encrypted_content: "enc_123",
              },
            ],
          },
          { type: "text", text: "Based on the search results..." },
          {
            type: "tool_use",
            id: "tu_fetch",
            name: "fetch_url",
            input: { url: "https://example.com" },
          },
        ],
      },
      toolResultMsg("tu_fetch", "page content here"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // The server_tool_use pair (server_tool_use + web_search_tool_result) should
    // be in the leading portion of the assistant message, before tool_use.
    // splitAssistantForToolPairing: leading=[server_tool_use, web_search_tool_result, text],
    // toolUseBlocks=[tool_use], carryover=[]
    const assistantMsg = sent[1];
    expect(assistantMsg.role).toBe("assistant");
    const blockTypes = assistantMsg.content.map((b) => b.type);
    expect(blockTypes).toContain("server_tool_use");
    expect(blockTypes).toContain("web_search_tool_result");
    expect(blockTypes).toContain("tool_use");

    // The tool_result for the client-side tool_use should be in the user message
    const userMsg2 = sent[2];
    expect(userMsg2.role).toBe("user");
    expect(
      userMsg2.content.some(
        (b) => b.type === "tool_result" && b.tool_use_id === "tu_fetch",
      ),
    ).toBe(true);

    // No synthetic web_search_tool_result injected anywhere
    const allBlocks = sent.flatMap((m) => m.content);
    const webSearchResults = allBlocks.filter(
      (b) => b.type === "web_search_tool_result",
    );
    expect(webSearchResults).toHaveLength(1); // only the original one
    expect(webSearchResults[0].tool_use_id).toBe("srvtoolu_search");
  });

  test("mixed tool_use and deferred server_tool_use tail goes out verbatim", async () => {
    // The mixed parallel group is the deferred-execution trigger: the API
    // returns stop_reason tool_use without running the search, and runs it on
    // the next request when the client tool results come back with the
    // assistant message unchanged. No split, no synthetic result.
    const messages: Message[] = [
      userMsg("Do things"),
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_a", name: "file_read", input: {} },
          {
            type: "server_tool_use",
            id: "srvtoolu_b",
            name: "web_search",
            input: { query: "test" },
          },
        ],
      },
      // Only tu_a has a result; the deferred search has none yet
      toolResultMsg("tu_a", "result A"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // assistant(tool_use, server_tool_use) → user(tool_result), verbatim
    expect(sent).toHaveLength(3);
    const assistantMsg = sent[1];
    expect(assistantMsg.role).toBe("assistant");
    expect(assistantMsg.content.map((b) => b.type)).toEqual([
      "tool_use",
      "server_tool_use",
    ]);

    const userAfterAssistant = sent[2];
    expect(userAfterAssistant.role).toBe("user");
    expect(userAfterAssistant.content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "tu_a",
    });

    // No synthetic web_search_tool_result anywhere; the API runs the search
    const allBlocks = sent.flatMap((m) => m.content);
    expect(
      allBlocks.filter((b) => b.type === "web_search_tool_result"),
    ).toHaveLength(0);
  });

  test("mixed tail answered by a tool_result plus trailing text gets a synthetic web_search_tool_result", async () => {
    // Text after the client result closes the assistant turn on the provider
    // side, which then rejects the unanswered search as unpaired. The search
    // is an orphan here, so the synthetic error result keeps the request
    // valid at the cost of that one search.
    const messages: Message[] = [
      userMsg("Do things"),
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_a", name: "web_fetch", input: {} },
          {
            type: "server_tool_use",
            id: "srvtoolu_b",
            name: "web_search",
            input: { query: "test" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_a",
            content: "Error: HTTP 404",
            is_error: true,
          },
          { type: "text", text: "<system_notice>retry</system_notice>" },
        ],
      },
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // The repaired pair leaves the mixed message: ensureToolPairing keeps the
    // client tool_result adjacent to its tool_use and moves the now-answered
    // server pair into its own assistant turn, ahead of the trailing text.
    expect(sent.map((m) => m.content.map((b) => b.type))).toEqual([
      ["text"],
      ["tool_use"],
      ["tool_result"],
      ["server_tool_use", "web_search_tool_result"],
      ["text"],
    ]);
    expect(sent[3].content[1]).toMatchObject({
      type: "web_search_tool_result",
      tool_use_id: "srvtoolu_b",
    });
  });

  test("deferred mixed heartbeat shape with text and multiple searches goes out verbatim", async () => {
    const messages: Message[] = [
      userMsg("Heartbeat: check the file and the news"),
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking both." },
          { type: "tool_use", id: "tu_read", name: "file_read", input: {} },
          {
            type: "server_tool_use",
            id: "srvtoolu_s1",
            name: "web_search",
            input: { query: "news one" },
          },
          {
            type: "server_tool_use",
            id: "srvtoolu_s2",
            name: "web_search",
            input: { query: "news two" },
          },
        ],
      },
      toolResultMsg("tu_read", "file contents"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    expect(sent).toHaveLength(3);
    expect(sent[1].content.map((b) => b.type)).toEqual([
      "text",
      "tool_use",
      "server_tool_use",
      "server_tool_use",
    ]);
    const allBlocks = sent.flatMap((m) => m.content);
    expect(
      allBlocks.filter((b) => b.type === "web_search_tool_result"),
    ).toHaveLength(0);
  });

  test("cross-message server tool pair from a completed deferred execution is preserved verbatim", async () => {
    // After a deferred search executes, history carries the split pair: the
    // server_tool_use in one assistant message and its web_search_tool_result
    // heading the next assistant message. Both sides must pass through
    // untouched: no synthetic result on the use, no text downgrade on the
    // result.
    const messages: Message[] = [
      userMsg("Check the file and the news"),
      {
        role: "assistant",
        content: [
          { type: "text", text: "On it." },
          { type: "tool_use", id: "tu_a", name: "file_read", input: {} },
          {
            type: "server_tool_use",
            id: "srvtoolu_deferred",
            name: "web_search",
            input: { query: "news" },
          },
        ],
      },
      toolResultMsg("tu_a", "file contents"),
      {
        role: "assistant",
        content: [
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_deferred",
            content: [
              {
                type: "web_search_result",
                url: "https://example.com",
                title: "Example",
                encrypted_content: "enc_deferred",
              },
            ],
          },
          { type: "text", text: "Here is the news." },
        ],
      },
      userMsg("thanks, anything else?"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    expect(sent).toHaveLength(5);
    expect(sent[1].content.map((b) => b.type)).toEqual([
      "text",
      "tool_use",
      "server_tool_use",
    ]);
    expect(sent[3].content.map((b) => b.type)).toEqual([
      "web_search_tool_result",
      "text",
    ]);
    // Exactly the original result block, still a result block
    const allBlocks = sent.flatMap((m) => m.content);
    const results = allBlocks.filter(
      (b) => b.type === "web_search_tool_result",
    );
    expect(results).toHaveLength(1);
    expect(results[0].tool_use_id).toBe("srvtoolu_deferred");
  });

  test("orphaned server_tool_use from interrupted stream gets repaired in multi-turn conversation", async () => {
    // Reproduces the real bug: web_search stream interrupted, server_tool_use
    // stored without web_search_tool_result, next user message triggers replay
    // which would cause a 400 error without the repair.
    const messages: Message[] = [
      userMsg("fetch this page and search the web"),
      {
        role: "assistant",
        content: [
          { type: "text", text: "I'll do both." },
          {
            type: "tool_use",
            id: "tu_fetch",
            name: "web_fetch",
            input: { url: "https://example.com" },
          },
          {
            type: "server_tool_use",
            id: "srvtoolu_interrupted",
            name: "web_search",
            input: { query: "test" },
          },
          // NOTE: no web_search_tool_result — stream was interrupted
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_fetch",
            content: "page content here",
            is_error: false,
          },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "The fetch worked but search failed." },
        ],
      },
      userMsg("try again"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // The orphaned server_tool_use should have a synthetic web_search_tool_result
    // injected in the assistant message, preventing the 400 error.
    const allBlocks = sent.flatMap((m) => m.content);
    const syntheticResults = allBlocks.filter(
      (b) =>
        b.type === "web_search_tool_result" &&
        b.tool_use_id === "srvtoolu_interrupted",
    );
    expect(syntheticResults).toHaveLength(1);
    expect(syntheticResults[0].content).toEqual({
      type: "web_search_tool_result_error",
      error_code: "unavailable",
    });
  });

  test("paired server_tool_use is not modified by repair", async () => {
    // When server_tool_use has its matching web_search_tool_result,
    // repairOrphanedServerToolBlocks should not inject anything.
    const messages: Message[] = [
      userMsg("search"),
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "srvtoolu_paired",
            name: "web_search",
            input: { query: "test" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_paired",
            content: [
              {
                type: "web_search_result",
                url: "https://example.com",
                title: "Example",
                encrypted_content: "enc",
              },
            ],
          },
          { type: "text", text: "Found results." },
        ],
      },
      userMsg("thanks"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // Only 1 web_search_tool_result — the original, no synthetic one added
    const allBlocks = sent.flatMap((m) => m.content);
    const wsResults = allBlocks.filter(
      (b) => b.type === "web_search_tool_result",
    );
    expect(wsResults).toHaveLength(1);
    expect(wsResults[0].tool_use_id).toBe("srvtoolu_paired");
  });

  test("orphaned web_search_tool_result with no preceding server_tool_use gets downgraded to text", async () => {
    // The inverse of the orphan server_tool_use case. A
    // web_search_tool_result whose tool_use_id has no matching server_tool_use
    // in the same assistant message would trip Anthropic's
    // "messages.N.content.M: unexpected tool_use_id" error. Downgrading the
    // orphan to a text block preserves the titles/URLs for the model and
    // keeps the request valid.
    const messages: Message[] = [
      userMsg("Tell me more"),
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check." },
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_orphaned",
            content: [
              {
                type: "web_search_result",
                url: "https://example.com",
                title: "Example",
                encrypted_content: "enc_abc",
              },
            ],
          },
        ],
      },
      userMsg("Thanks"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // No web_search_tool_result block survives anywhere in the dispatched
    // request — the orphan must be downgraded so Anthropic doesn't 400.
    const allBlocks = sent.flatMap((m) => m.content);
    expect(allBlocks.every((b) => b.type !== "web_search_tool_result")).toBe(
      true,
    );

    // The downgrade text references the orphan id and the result's URL so
    // the model retains context.
    const assistantMsg = sent[1];
    expect(assistantMsg.role).toBe("assistant");
    const downgraded = assistantMsg.content.find(
      (b) => b.type === "text" && b.text?.includes("srvtoolu_orphaned"),
    );
    expect(downgraded).toBeDefined();
    expect(downgraded!.text).toContain("https://example.com");
  });

  test("orphaned web_search_tool_result with no content array still downgrades cleanly", async () => {
    const messages: Message[] = [
      userMsg("status?"),
      {
        role: "assistant",
        content: [
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_empty",
            content: {
              type: "web_search_tool_result_error",
              error_code: "unavailable",
            },
          },
        ],
      },
      userMsg("ok"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    const allBlocks = sent.flatMap((m) => m.content);
    expect(allBlocks.every((b) => b.type !== "web_search_tool_result")).toBe(
      true,
    );
    const downgraded = sent[1].content.find(
      (b) => b.type === "text" && b.text?.includes("srvtoolu_empty"),
    );
    expect(downgraded).toBeDefined();
    expect(downgraded!.text).toContain("results unavailable");
  });

  test("assistant message with only unknown blocks gets placeholder text", async () => {
    const messages: Message[] = [
      userMsg("Start"),
      // Assistant message with only ui_surface (unknown type) — will be filtered
      {
        role: "assistant",
        content: [
          {
            type: "ui_surface",
            surfaceId: "test-surface",
            surfaceType: "card",
            title: "Filtered",
            data: {},
          },
        ],
      },
      userMsg("Continue"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // Should preserve alternation: user, assistant (with placeholder), user
    expect(sent).toHaveLength(3);
    expect(sent[0].role).toBe("user");
    expect(sent[1].role).toBe("assistant");
    expect(sent[1].content).toHaveLength(1);
    expect(sent[1].content[0].type).toBe("text");
    expect(sent[1].content[0].text).toBe(PLACEHOLDER_BLOCKS_OMITTED);
    expect(sent[2].role).toBe("user");
  });

  test("assistant skill_card message: ui_surface is stripped and the _surfaceFallback text reaches the wire", async () => {
    // Contract-shaped block pair persisted by the memory retrospective's
    // skill-card insertion (memory-retrospective-skill-card.ts): the
    // ui_surface card plus a `_surfaceFallback` text sibling. The provider
    // must drop the ui_surface block and send the fallback text as the
    // assistant turn's real content — no placeholder needed.
    const skillCardBlock: ContentBlock = {
      type: "ui_surface",
      surfaceId: "skill-card-run-conv-1",
      surfaceType: "skill_card",
      title: "New skill learned",
      display: "inline",
      data: {
        skills: [
          {
            skillId: "skill-1",
            name: "Example skill",
            description: "Does a thing",
            emoji: null,
          },
        ],
      },
    };
    const fallbackBlock = {
      type: "text" as const,
      text: "New skill learned: Example skill",
      _surfaceFallback: true,
    };
    const messages: Message[] = [
      userMsg("Start"),
      { role: "assistant", content: [skillCardBlock, fallbackBlock] },
      userMsg("Continue"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // No ui_surface block (or any of its payload) reaches the wire; the
    // assistant turn carries the fallback text (stripped of the internal
    // `_surfaceFallback` marker), so alternation holds without a placeholder.
    expect(sent).toHaveLength(3);
    expect(
      sent.flatMap((m) => m.content).every((b) => b.type !== "ui_surface"),
    ).toBe(true);
    expect(JSON.stringify(sent)).not.toContain("skill_card");
    expect(JSON.stringify(sent)).not.toContain("_surfaceFallback");
    expect(sent[1].role).toBe("assistant");
    expect(sent[1].content).toEqual([
      { type: "text", text: "New skill learned: Example skill" },
    ]);
    for (let i = 1; i < sent.length; i++) {
      expect(sent[i].role).not.toBe(sent[i - 1].role);
    }
  });

  test("a card-only assistant turn placeholders, and no card payload reaches the wire", async () => {
    // `ui_surface` is a rendering instruction, never model context: the card's
    // opaque payload must not reach the API, and the turn falls back to the
    // sentinel to preserve role alternation. Conveying the card's meaning is
    // the producer's job, via the `_surfaceFallback` text sibling — not
    // something the provider reconstructs at request time.
    const callSummaryBlock: ContentBlock = {
      type: "ui_surface",
      surfaceId: "call-1",
      surfaceType: "call_summary",
      completed: true,
      data: {
        summaryText: "**Call completed** (42s). 3 event(s) recorded.",
        status: "completed",
        duration: 42,
        events: [],
      },
    };
    const messages: Message[] = [
      userMsg("Start"),
      { role: "assistant", content: [callSummaryBlock] },
      userMsg("Continue"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    expect(sent).toHaveLength(3);
    expect(sent[1].role).toBe("assistant");
    expect(sent[1].content).toEqual([
      { type: "text", text: PLACEHOLDER_BLOCKS_OMITTED },
    ]);
    // The opaque card payload itself never reaches the wire.
    expect(JSON.stringify(sent)).not.toContain("call_summary");
    expect(JSON.stringify(sent)).not.toContain("summaryText");
  });

  test("assistant message with mix of known and unknown blocks keeps known blocks", async () => {
    const messages: Message[] = [
      userMsg("Start"),
      {
        role: "assistant",
        content: [
          { type: "text", text: "Valid text" },
          {
            type: "ui_surface",
            surfaceId: "test-surface",
            surfaceType: "card",
            title: "Filtered",
            data: {},
          },
          { type: "text", text: "More valid text" },
        ],
      },
      userMsg("Continue"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    expect(sent).toHaveLength(3);
    expect(sent[1].role).toBe("assistant");
    expect(sent[1].content).toHaveLength(2);
    expect(sent[1].content[0].text).toBe("Valid text");
    expect(sent[1].content[1].text).toBe("More valid text");
  });

  test("assistant message with only whitespace text gets placeholder to preserve alternation", async () => {
    const messages: Message[] = [
      userMsg("Start"),
      {
        role: "assistant",
        content: [
          { type: "text", text: "   " },
          { type: "text", text: "\n\t" },
        ],
      },
      userMsg("Continue"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // Whitespace-only assistant messages between user messages must be preserved
    // with a placeholder to maintain Anthropic's strict role alternation
    expect(sent).toHaveLength(3);
    expect(sent[0].role).toBe("user");
    expect(sent[0].content[0].text).toBe("Start");
    expect(sent[1].role).toBe("assistant");
    expect(sent[1].content).toHaveLength(1);
    expect(sent[1].content[0].type).toBe("text");
    expect(sent[1].content[0].text).toBe(PLACEHOLDER_EMPTY_TURN);
    expect(sent[2].role).toBe("user");
    expect(sent[2].content[0].text).toBe("Continue");
  });

  test("unknown-blocks-only assistant followed by empty user does not produce consecutive same-role messages", async () => {
    // Same edge case as the empty-assistant test below, but triggered by an
    // assistant turn whose blocks are all unknown (e.g. ui_surface). The turn
    // becomes a [internal blocks omitted] placeholder which must also be
    // removed when adjacent to a real assistant message.
    const messages: Message[] = [
      userMsg("Start"),
      {
        role: "assistant",
        content: [
          { type: "ui_surface", surfaceId: "surface-1", surfaceType: "card" },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "  \n  " }], // whitespace-only → empty after filtering
      },
      assistantMsg("Real response"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // Verify strict role alternation: no two adjacent messages share the same role
    for (let i = 1; i < sent.length; i++) {
      expect(sent[i].role).not.toBe(sent[i - 1].role);
    }
  });

  test("empty assistant followed by empty user does not produce consecutive same-role messages", async () => {
    // Edge case: an empty assistant turn gets a placeholder injected, but if
    // the following user turn also filters to empty (e.g. whitespace-only),
    // the user turn is dropped and the placeholder ends up adjacent to the
    // next real assistant turn — producing consecutive assistant roles.
    const messages: Message[] = [
      userMsg("Start"),
      {
        role: "assistant",
        content: [{ type: "text", text: "   " }], // whitespace-only → empty after filtering
      },
      {
        role: "user",
        content: [{ type: "text", text: "  \n  " }], // whitespace-only → empty after filtering
      },
      assistantMsg("Real response"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // Verify strict role alternation: no two adjacent messages share the same role
    for (let i = 1; i < sent.length; i++) {
      expect(sent[i].role).not.toBe(sent[i - 1].role);
    }
  });

  test("consecutive real assistant messages are merged into one", async () => {
    // When two non-placeholder assistant messages appear consecutively
    // (e.g. history reconstruction artifacts), the provider must merge
    // their content blocks to satisfy Anthropic's strict role alternation.
    const messages: Message[] = [
      userMsg("Start"),
      assistantMsg("First response"),
      {
        role: "assistant",
        content: [{ type: "text", text: "Second thought" }],
      },
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // Should be merged into 2 messages: user + single merged assistant
    expect(sent).toHaveLength(2);
    expect(sent[0].role).toBe("user");
    expect(sent[1].role).toBe("assistant");
    expect(sent[1].content).toHaveLength(2);
    expect(sent[1].content[0].text).toBe("First response");
    expect(sent[1].content[1].text).toBe("Second thought");
  });

  test("consecutive real user messages are merged into one", async () => {
    // Same as above but for user messages — ensures the merge logic
    // handles both roles, not just assistant.
    const messages: Message[] = [
      userMsg("First question"),
      userMsg("Actually, also this"),
      assistantMsg("Response"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    expect(sent).toHaveLength(2);
    expect(sent[0].role).toBe("user");
    expect(sent[0].content).toHaveLength(2);
    expect(sent[0].content[0].text).toBe("First question");
    expect(sent[0].content[1].text).toBe("Actually, also this");
    expect(sent[1].role).toBe("assistant");
  });

  test("three consecutive text-only assistant messages are all merged into one", async () => {
    // Regression test: after merging messages[i-1] and messages[i], the
    // element formerly at i+1 shifts to i, forming a new same-role pair.
    // The while loop must recheck that position rather than walking past it.
    const messages: Message[] = [
      userMsg("Start"),
      assistantMsg("Response A"),
      assistantMsg("Hint B"),
      assistantMsg("Hint C"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    expect(sent).toHaveLength(2);
    expect(sent[0].role).toBe("user");
    expect(sent[1].role).toBe("assistant");
    expect(sent[1].content).toHaveLength(3);
    expect(sent[1].content[0].text).toBe("Response A");
    expect(sent[1].content[1].text).toBe("Hint B");
    expect(sent[1].content[2].text).toBe("Hint C");
  });

  test("streams normal text through without delay when text is not a sentinel prefix", async () => {
    scriptedStream = [
      { kind: "blockStart" },
      { kind: "text", text: "Hello world" },
      { kind: "blockStop" },
    ];
    const emitted: string[] = [];
    await provider.sendMessage([userMsg("Hi")], {
      onEvent: (event) => {
        if (event.type === "text_delta") {
          emitted.push(event.text);
        }
      },
    });
    expect(emitted).toEqual(["Hello world"]);
  });

  test("suppresses placeholder sentinel streamed as a single chunk", async () => {
    // Model echoes a sentinel in one chunk; buffer should hold it and
    // drop it on content_block_stop since it matches exactly.
    scriptedStream = [
      { kind: "blockStart" },
      { kind: "text", text: PLACEHOLDER_EMPTY_TURN },
      { kind: "blockStop" },
    ];
    const emitted: string[] = [];
    await provider.sendMessage([userMsg("Hi")], {
      onEvent: (event) => {
        if (event.type === "text_delta") {
          emitted.push(event.text);
        }
      },
    });
    expect(emitted).toEqual([]);
  });

  test("suppresses bare-variant sentinel streamed as a single chunk", async () => {
    scriptedStream = [
      { kind: "blockStart" },
      { kind: "text", text: "__PLACEHOLDER__[empty assistant turn]" },
      { kind: "blockStop" },
    ];
    const emitted: string[] = [];
    await provider.sendMessage([userMsg("Hi")], {
      onEvent: (event) => {
        if (event.type === "text_delta") {
          emitted.push(event.text);
        }
      },
    });
    expect(emitted).toEqual([]);
  });

  test("suppresses placeholder sentinel streamed across multiple chunks", async () => {
    scriptedStream = [
      { kind: "blockStart" },
      { kind: "text", text: "\x00__PLACE" },
      { kind: "text", text: "HOLDER__[empty" },
      { kind: "text", text: " assistant turn]" },
      { kind: "blockStop" },
    ];
    const emitted: string[] = [];
    await provider.sendMessage([userMsg("Hi")], {
      onEvent: (event) => {
        if (event.type === "text_delta") {
          emitted.push(event.text);
        }
      },
    });
    expect(emitted).toEqual([]);
  });

  test("suppresses a leading-space-corrupted sentinel echo (proxy dropped the guard byte)", async () => {
    // OpenRouter's Anthropic-compat path returns the `\x00` guard as a leading
    // space; the normalized prefix check must still hold and drop it.
    scriptedStream = [
      { kind: "blockStart" },
      { kind: "text", text: " __PLACEHOLDER__[empty assistant turn]" },
      { kind: "blockStop" },
    ];
    const emitted: string[] = [];
    await provider.sendMessage([userMsg("Hi")], {
      onEvent: (event) => {
        if (event.type === "text_delta") {
          emitted.push(event.text);
        }
      },
    });
    expect(emitted).toEqual([]);
  });

  test("suppresses a leading-space-corrupted sentinel split across chunks", async () => {
    scriptedStream = [
      { kind: "blockStart" },
      { kind: "text", text: " __PLACE" },
      { kind: "text", text: "HOLDER__[empty assistant turn]" },
      { kind: "blockStop" },
    ];
    const emitted: string[] = [];
    await provider.sendMessage([userMsg("Hi")], {
      onEvent: (event) => {
        if (event.type === "text_delta") {
          emitted.push(event.text);
        }
      },
    });
    expect(emitted).toEqual([]);
  });

  test("still streams real text that begins with whitespace", async () => {
    scriptedStream = [
      { kind: "blockStart" },
      { kind: "text", text: " hello there" },
      { kind: "blockStop" },
    ];
    const emitted: string[] = [];
    await provider.sendMessage([userMsg("Hi")], {
      onEvent: (event) => {
        if (event.type === "text_delta") {
          emitted.push(event.text);
        }
      },
    });
    expect(emitted.join("")).toBe(" hello there");
  });

  test("flushes buffered prefix when the continuation diverges from all sentinels", async () => {
    // "__PLACEHOLDER__" is a prefix of the sentinels, so it stays buffered.
    // Once the next chunk diverges (bracket instead of the expected opening),
    // the buffer must flush.
    scriptedStream = [
      { kind: "blockStart" },
      { kind: "text", text: "__PLACEHOLDER__" },
      { kind: "text", text: " is bold in markdown" },
      { kind: "blockStop" },
    ];
    const emitted: string[] = [];
    await provider.sendMessage([userMsg("Hi")], {
      onEvent: (event) => {
        if (event.type === "text_delta") {
          emitted.push(event.text);
        }
      },
    });
    expect(emitted.join("")).toBe("__PLACEHOLDER__ is bold in markdown");
  });

  test("flushes non-sentinel residual buffer at content_block_stop", async () => {
    // If the stream ends mid-prefix, the residual must be flushed (the
    // accumulated text isn't a complete sentinel, so it's real content).
    scriptedStream = [
      { kind: "blockStart" },
      { kind: "text", text: "__PLACEHOLDER__" },
      { kind: "blockStop" },
    ];
    const emitted: string[] = [];
    await provider.sendMessage([userMsg("Hi")], {
      onEvent: (event) => {
        if (event.type === "text_delta") {
          emitted.push(event.text);
        }
      },
    });
    expect(emitted).toEqual(["__PLACEHOLDER__"]);
  });

  test("resets buffer across content blocks so a sentinel in one block doesn't poison the next", async () => {
    scriptedStream = [
      { kind: "blockStart" },
      { kind: "text", text: PLACEHOLDER_EMPTY_TURN },
      { kind: "blockStop" },
      { kind: "blockStart" },
      { kind: "text", text: "Fresh block content" },
      { kind: "blockStop" },
    ];
    const emitted: string[] = [];
    await provider.sendMessage([userMsg("Hi")], {
      onEvent: (event) => {
        if (event.type === "text_delta") {
          emitted.push(event.text);
        }
      },
    });
    expect(emitted).toEqual(["Fresh block content"]);
  });

  test("isPlaceholderSentinelText matches sentinel with and without the null-byte prefix", () => {
    // The runtime filter must be lenient enough to catch sentinel text that
    // lost its `\x00` prefix in transit (e.g. a model echoing it back from
    // input history without reproducing the control character). Migration 222
    // handles the same two variants.
    expect(isPlaceholderSentinelText(PLACEHOLDER_EMPTY_TURN)).toBe(true);
    expect(isPlaceholderSentinelText(PLACEHOLDER_BLOCKS_OMITTED)).toBe(true);
    expect(
      isPlaceholderSentinelText("__PLACEHOLDER__[empty assistant turn]"),
    ).toBe(true);
    expect(
      isPlaceholderSentinelText("__PLACEHOLDER__[internal blocks omitted]"),
    ).toBe(true);
    // Nearby strings must NOT match — guard against over-broad matching.
    expect(isPlaceholderSentinelText("")).toBe(false);
    expect(isPlaceholderSentinelText("__PLACEHOLDER__")).toBe(false);
    expect(
      isPlaceholderSentinelText("prefix __PLACEHOLDER__[empty assistant turn]"),
    ).toBe(false);
  });

  // -----------------------------------------------------------------------
  // Workspace context injection + cache control
  // -----------------------------------------------------------------------

  test("carryover with tool_result-only user turn emits synthetic user message", async () => {
    // This tests the fix for consecutive assistant messages when:
    // - assistant has both tool_use blocks and trailing non-tool blocks (carryover)
    // - following user message contains ONLY tool_result blocks (no other content)
    const messages: Message[] = [
      userMsg("Read file"),
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "file_read", input: {} },
          { type: "text", text: "Checking the file now." }, // carryover content
        ],
      },
      {
        role: "user",
        content: [
          // ONLY tool_result, no other content
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            content: "file contents",
            is_error: false,
          },
        ],
      },
      assistantMsg("Next response"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // Expected structure:
    // 1. user(Read file)
    // 2. assistant(tool_use)
    // 3. user(tool_result)
    // 4. assistant(Checking the file now.)
    // 5. user(<synthetic_continuation __injected />)  <-- synthetic user message to maintain alternation
    // 6. assistant(Next response)
    expect(sent).toHaveLength(6);
    expect(sent[0].role).toBe("user");
    expect(sent[1].role).toBe("assistant");
    expect(sent[1].content[0].type).toBe("tool_use");
    expect(sent[2].role).toBe("user");
    expect(sent[2].content[0].type).toBe("tool_result");
    expect(sent[3].role).toBe("assistant");
    expect(sent[3].content[0].type).toBe("text");
    expect(sent[3].content[0].text).toBe("Checking the file now.");
    expect(sent[4].role).toBe("user");
    expect(sent[4].content[0].type).toBe("text");
    expect(sent[4].content[0].text).toBe(
      "<synthetic_continuation __injected />",
    );
    expect(sent[5].role).toBe("assistant");
    expect(sent[5].content[0].text).toBe("Next response");
  });

  test("carryover with tool_result-only user turn skips synthetic when next message is user", async () => {
    // When the user turn after the consumed pair is already a user message,
    // the synthetic continuation is unnecessary — the next user message
    // naturally maintains alternation after the carryover assistant message.
    const messages: Message[] = [
      userMsg("Read file"),
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "file_read", input: {} },
          { type: "text", text: "Checking the file now." }, // carryover content
        ],
      },
      {
        role: "user",
        content: [
          // ONLY tool_result, no other content
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            content: "file contents",
            is_error: false,
          },
        ],
      },
      userMsg("Follow-up question"), // next message is user — no synthetic needed
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // Expected structure:
    // 1. user(Read file)
    // 2. assistant(tool_use)
    // 3. user(tool_result)
    // 4. assistant(Checking the file now.)
    // 5. user(Follow-up question)  <-- real user message, NO synthetic continuation
    expect(sent).toHaveLength(5);
    expect(sent[0].role).toBe("user");
    expect(sent[1].role).toBe("assistant");
    expect(sent[1].content[0].type).toBe("tool_use");
    expect(sent[2].role).toBe("user");
    expect(sent[2].content[0].type).toBe("tool_result");
    expect(sent[3].role).toBe("assistant");
    expect(sent[3].content[0].text).toBe("Checking the file now.");
    expect(sent[4].role).toBe("user");
    expect(sent[4].content[0].text).toBe("Follow-up question");
  });

  test("multi-turn with workspace injection: prev-turn + last user message get 1h cache", async () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "<workspace>\nRoot: /sandbox\nDirectories: src\n</workspace>",
          },
          { type: "text", text: "Turn 1" },
        ],
      },
      assistantMsg("Response 1"),
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "<workspace>\nRoot: /sandbox\nDirectories: src, lib\n</workspace>",
          },
          { type: "text", text: "Turn 2" },
        ],
      },
      assistantMsg("Response 2"),
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "<workspace>\nRoot: /sandbox\nDirectories: src, lib, docs\n</workspace>",
          },
          { type: "text", text: "Turn 3" },
        ],
      },
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;
    const userMsgs = sent.filter((m) => m.role === "user");
    expect(userMsgs).toHaveLength(3);

    // Oldest user message (turn 1): no cache_control
    for (const block of userMsgs[0].content) {
      expect(block.cache_control).toBeUndefined();
    }

    // Previous-turn anchor (turn 2): 1h cache on last block to preserve the
    // cached prefix across turn transitions
    const prevTurn = userMsgs[userMsgs.length - 2];
    expect(prevTurn.content[0].cache_control).toBeUndefined();
    expect(prevTurn.content[1].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });

    // Current-turn anchor (turn 3): 1h cache on last block
    const lastUser = userMsgs[userMsgs.length - 1];
    expect(lastUser.content[0].cache_control).toBeUndefined();
    expect(lastUser.content[1].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });

    // No top-level cache_control — breakpoints are set directly on blocks
    expect(
      jsonObjectSchema.parse(lastStreamParams).cache_control,
    ).toBeUndefined();
  });

  test("tool loop: turn-starting user message gets 1h cache, last tool_result gets 5m advancing tail", async () => {
    const messages: Message[] = [
      userMsg("Read the config file"),
      toolUseMsg("tu_1", "file_read"),
      toolResultMsg("tu_1", "config contents here"),
      toolUseMsg("tu_2", "file_read"),
      toolResultMsg("tu_2", "more contents"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    // First message is the turn-starting user text — gets 1h cache
    expect(sent[0].role).toBe("user");
    expect(sent[0].content[0].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });

    // Non-last tool result messages do NOT get cache_control
    const toolResultMsgs = sent.filter(
      (m) =>
        m.role === "user" &&
        Array.isArray(m.content) &&
        m.content.every(
          (b) => typeof b !== "string" && b.type === "tool_result",
        ),
    );
    expect(toolResultMsgs.length).toBeGreaterThan(0);
    for (const tr of toolResultMsgs.slice(0, -1)) {
      for (const block of tr.content) {
        expect(block.cache_control).toBeUndefined();
      }
    }

    // Last message gets 5m advancing tail cache on its last block
    const lastMsg = sent[sent.length - 1];
    const lastBlock = lastMsg.content[lastMsg.content.length - 1];
    expect(lastBlock.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  // -----------------------------------------------------------------------
  // is_error + contentBlocks — non-text blocks must be stripped
  // -----------------------------------------------------------------------

  test("is_error tool_result strips non-text contentBlocks (images)", async () => {
    const messages: Message[] = [
      userMsg("Do something"),
      toolUseMsg("tu_img", "file_read"),
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_img",
            content: "Error: file not found",
            is_error: true,
            contentBlocks: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: PNG_B64,
                },
              },
              { type: "text", text: "extra error detail" },
            ],
          },
        ],
      },
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    const toolResult = sent[2].content.find(
      (b) => b.type === "tool_result" && b.tool_use_id === "tu_img",
    )!;
    expect(toolResult.is_error).toBe(true);

    // Content should be an array with only text blocks (no images)
    const parts = toolResult.content;
    if (!Array.isArray(parts)) {
      throw new Error("Expected tool result blocks");
    }
    expect(Array.isArray(parts)).toBe(true);
    expect(parts.every((p) => p.type === "text")).toBe(true);
    // Original text + the extra text contentBlock
    expect(parts).toHaveLength(2);
  });

  test("is_error tool_result with only image contentBlocks falls back to text-only", async () => {
    const messages: Message[] = [
      userMsg("Do something"),
      toolUseMsg("tu_img2", "file_read"),
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_img2",
            content: "Error: file not found",
            is_error: true,
            contentBlocks: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: PNG_B64,
                },
              },
            ],
          },
        ],
      },
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    const toolResult = sent[2].content.find(
      (b) => b.type === "tool_result" && b.tool_use_id === "tu_img2",
    )!;
    expect(toolResult.is_error).toBe(true);

    // All images stripped → no usable blocks → falls back to text-only content
    expect(toolResult.content).toBe("Error: file not found");
  });

  test("non-error tool_result preserves image contentBlocks", async () => {
    const messages: Message[] = [
      userMsg("Do something"),
      toolUseMsg("tu_img3", "file_read"),
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_img3",
            content: "Success",
            is_error: false,
            contentBlocks: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: PNG_B64,
                },
              },
            ],
          },
        ],
      },
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    const toolResult = sent[2].content.find(
      (b) => b.type === "tool_result" && b.tool_use_id === "tu_img3",
    )!;
    expect(toolResult.is_error).toBe(false);

    // Non-error: images should be preserved in the content array
    const parts = toolResult.content;
    if (!Array.isArray(parts)) {
      throw new Error("Expected tool result blocks");
    }
    expect(Array.isArray(parts)).toBe(true);
    expect(parts.some((p) => p.type === "image")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Tests — Cloud Proxy Fallback
// ---------------------------------------------------------------------------

describe("AnthropicProvider — Cloud Proxy Fallback", () => {
  beforeEach(() => {
    lastStreamParams = null;
    _lastStreamOptions = null;
    lastConstructorArgs = null;
  });

  test("constructor passes baseURL to Anthropic SDK when provided", () => {
    recordRequests(
      new AnthropicProvider("managed-key", "claude-sonnet-4-6", {
        baseURL: "https://test-cloud.mycadet.ai/v1/runtime-proxy/anthropic",
      }),
    );

    expect(lastConstructorArgs).not.toBeNull();
    expect(lastConstructorArgs!.apiKey).toBe("managed-key");
    expect(lastConstructorArgs!.baseURL).toBe(
      "https://test-cloud.mycadet.ai/v1/runtime-proxy/anthropic",
    );
  });

  test("constructor does not set baseURL when option is omitted", () => {
    recordRequests(
      new AnthropicProvider("sk-ant-user-key", "claude-sonnet-4-6"),
    );

    expect(lastConstructorArgs).not.toBeNull();
    expect(lastConstructorArgs!.apiKey).toBe("sk-ant-user-key");
    expect(lastConstructorArgs!.baseURL).toBe("https://api.anthropic.com");
  });

  test("managed mode provider preserves tool-pairing behavior", async () => {
    const provider = recordRequests(
      new AnthropicProvider("managed-key", "claude-sonnet-4-6", {
        baseURL: "https://test-cloud.mycadet.ai/v1/runtime-proxy/anthropic",
      }),
    );

    const messages: Message[] = [
      userMsg("Read file"),
      toolUseMsg("tu_1", "file_read"),
      toolResultMsg("tu_1", "file contents"),
    ];
    await provider.sendMessage(messages);

    const sent = lastStreamParams!.messages;

    expect(sent).toHaveLength(3);
    const toolResults = sent[2].content.filter((b) => b.type === "tool_result");
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0].tool_use_id).toBe("tu_1");
  });

  test("managed mode provider preserves cache-control behavior", async () => {
    const provider = recordRequests(
      new AnthropicProvider("managed-key", "claude-sonnet-4-6", {
        baseURL: "https://test-cloud.mycadet.ai/v1/runtime-proxy/anthropic",
      }),
    );

    await provider.sendMessage([userMsg("Hi")], {
      tools: sampleTools,
      systemPrompt: "You are helpful.",
    });

    // System prompt cache control
    const system = lastStreamParams!.system;
    expect(system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

    // Last tool cache control
    const tools = lastStreamParams!.tools;
    expect(tools[tools.length - 1].cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
  });
});

// ---------------------------------------------------------------------------
// Tests - internal `_attachmentId` never reaches the wire
// ---------------------------------------------------------------------------

describe("AnthropicProvider - internal attachment id", () => {
  let provider: AnthropicProvider;

  beforeEach(() => {
    lastStreamParams = null;
    provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6"),
    );
  });

  test("drops _attachmentId from image and file blocks", async () => {
    // The declared media type matches the bytes, so `resolveMediaReferences`
    // takes its identity fast path and hands the block through untouched. What
    // keeps the field off the wire is the client rebuilding each payload out of
    // `source` alone.
    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "what is this" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: PNG_B64,
            },
            _attachmentId: "att-image-1",
          },
          {
            type: "file",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: "cGRm",
              filename: "notes.pdf",
            },
            _attachmentId: "att-file-1",
          },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const sent = JSON.stringify(lastStreamParams!.messages);
    expect(sent).not.toContain("_attachmentId");
    expect(sent).not.toContain("att-image-1");
    expect(sent).not.toContain("att-file-1");
    // The image itself still went out.
    expect(sent).toContain(PNG_B64);
  });
});

// ---------------------------------------------------------------------------
// Haiku model gating
// ---------------------------------------------------------------------------

describe("AnthropicProvider — Haiku Model Gating", () => {
  let provider: AnthropicProvider;

  beforeEach(() => {
    lastStreamParams = null;
    _lastStreamOptions = null;
    lastConstructorArgs = null;
    provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-haiku-4-5-20251001"),
    );
  });

  test("max_tokens defaults to 8192 for Haiku", async () => {
    await provider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
    });

    expect(lastStreamParams!.max_tokens).toBe(8192);
  });

  test("caller max_tokens is clamped to 8192 for Haiku", async () => {
    await provider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
      config: { max_tokens: 64000 },
    });

    expect(lastStreamParams!.max_tokens).toBe(8192);
  });

  test("caller max_tokens below 8192 is preserved for Haiku", async () => {
    await provider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
      config: { max_tokens: 128 },
    });

    expect(lastStreamParams!.max_tokens).toBe(128);
  });

  test("non-Haiku provider respects caller max_tokens without clamping", async () => {
    const sonnetProvider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6"),
    );
    await sonnetProvider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
      config: { max_tokens: 200 },
    });

    expect(lastStreamParams!.max_tokens).toBe(200);
  });

  test("cache_control omits ttl for Haiku", async () => {
    await provider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
    });

    const system = lastStreamParams!.system;
    expect(system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(system[0].cache_control).not.toHaveProperty("ttl");
  });

  test("betas array is empty for Haiku (no extended cache TTL)", async () => {
    await provider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
    });

    // When betas is empty, the non-beta stream path is used, so no betas
    // field should appear in lastStreamParams.
    expect(lastStreamParams!.betas).toBeUndefined();
  });

  test("effort is stripped for Haiku even when provided in config", async () => {
    await provider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
      config: { effort: "high" },
    });

    expect(lastStreamParams!.output_config).toBeUndefined();
  });

  test('effort: "none" omits output_config.effort on non-Haiku models', async () => {
    const sonnetProvider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6"),
    );
    await sonnetProvider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
      config: { effort: "none" },
    });

    // mergedOutputConfig is empty when effort is "none" and no other
    // output_config fields were supplied, so output_config is not attached
    // to the request at all.
    expect(lastStreamParams!.output_config).toBeUndefined();
  });

  test("effort is omitted for Sonnet 4.5, which rejects the parameter", async () => {
    const sonnet45Provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-5-20250929"),
    );
    await sonnet45Provider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
      config: { effort: "high" },
    });

    // Sonnet 4.5 400s on `output_config.effort` ("This model does not
    // support the effort parameter"), so a profile effort must be dropped
    // on the wire rather than forwarded.
    expect(lastStreamParams!.output_config).toBeUndefined();
  });

  test("effort is omitted for OpenRouter's dotted Sonnet 4.5 id", async () => {
    // OpenRouter delegates `anthropic/*` models to this provider under
    // dotted ids, so the exclusion must survive that spelling.
    const openRouterProvider = recordRequests(
      new AnthropicProvider("sk-or-test", "anthropic/claude-sonnet-4.5"),
    );
    await openRouterProvider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
      config: { effort: "high" },
    });

    expect(lastStreamParams!.output_config).toBeUndefined();
  });

  test("effort is forwarded for Opus 4.5, which accepts the parameter", async () => {
    // Opus 4.5 shares Sonnet 4.5's generation (and its
    // adaptiveThinkingUnsupported flag) but accepts effort on the wire, so
    // the exclusion must stay narrow rather than family-wide.
    const opus45Provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-opus-4-5-20251101"),
    );
    await opus45Provider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
      config: { effort: "high" },
    });

    expect(lastStreamParams!.output_config).toEqual({ effort: "high" });
  });

  test("effort is forwarded for Sonnet 4.6", async () => {
    const sonnet46Provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6"),
    );
    await sonnet46Provider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
      config: { effort: "medium" },
    });

    expect(lastStreamParams!.output_config).toEqual({ effort: "medium" });
  });
});

// ---------------------------------------------------------------------------
// OpenRouter routing Anthropic models through the Messages API
// ---------------------------------------------------------------------------

describe("OpenRouterProvider — Anthropic dispatch", () => {
  beforeEach(() => {
    lastStreamParams = null;
    _lastStreamOptions = null;
    lastConstructorArgs = null;
  });

  test("anthropic/ models are routed to Anthropic Messages API with Bearer auth", async () => {
    const { OpenRouterProvider } = await import("../openrouter/client.js");
    const provider = recordRouter(
      new OpenRouterProvider("or-key", "anthropic/claude-sonnet-4.6"),
    );
    await provider.sendMessage([userMsg("hi")], {
      systemPrompt: "You are helpful.",
    });

    expect(lastConstructorArgs).toMatchObject({
      apiKey: null,
      authToken: "or-key",
      baseURL: "https://openrouter.ai/api",
    });
    expect(lastStreamParams).toBeTruthy();
    expect(lastStreamParams!.model).toBe("anthropic/claude-sonnet-4.6");
  });

  test("custom baseURL has trailing /v1 stripped for Messages API", async () => {
    const { OpenRouterProvider } = await import("../openrouter/client.js");
    const provider = recordRouter(
      new OpenRouterProvider("ast-key", "anthropic/claude-opus-4.6", {
        baseURL: "https://test-cloud.mycadet.ai/v1/runtime-proxy/openrouter/v1",
      }),
    );
    await provider.sendMessage([userMsg("hi")]);

    expect(lastConstructorArgs).toMatchObject({
      baseURL: "https://test-cloud.mycadet.ai/v1/runtime-proxy/openrouter",
    });
  });

  test("thinking config flows through to Anthropic Messages API natively", async () => {
    const { OpenRouterProvider } = await import("../openrouter/client.js");
    const provider = recordRouter(
      new OpenRouterProvider("or-key", "anthropic/claude-sonnet-4.6"),
    );
    await provider.sendMessage([userMsg("hi")], {
      config: { thinking: { type: "adaptive" } },
    });

    expect(lastStreamParams!.thinking).toEqual({
      type: "adaptive",
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    });
    // The OpenAI-compat `reasoning` parameter must NOT be sent on the
    // native Messages API path.
    expect(lastStreamParams!.reasoning).toBeUndefined();
  });

  test("disabled thinking config flows through to Anthropic Messages API natively", async () => {
    const { OpenRouterProvider } = await import("../openrouter/client.js");
    const provider = recordRouter(
      new OpenRouterProvider("or-key", "anthropic/claude-sonnet-4.6"),
    );
    await provider.sendMessage([userMsg("hi")], {
      config: { thinking: { type: "disabled" } },
    });

    expect(lastStreamParams!.thinking).toEqual({ type: "disabled" });
    expect(lastStreamParams!.reasoning).toBeUndefined();
  });

  test("sends OpenRouter app-attribution headers on Anthropic-compatible requests", async () => {
    const { OpenRouterProvider } = await import("../openrouter/client.js");
    const provider = recordRouter(
      new OpenRouterProvider("or-key", "anthropic/claude-sonnet-4.6"),
    );
    await provider.sendMessage([userMsg("hi")], {
      config: {
        usageAttributionHeaders: {
          "Cadet-Organization-Id": "org-123",
        },
      },
    });

    expect(_lastStreamOptions?.headers).toEqual(
      expect.objectContaining({
        "HTTP-Referer": "https://mycadet.ai",
        "X-OpenRouter-Title": "Cadet",
        "X-OpenRouter-Categories": "personal-agent,cli-agent",
        "Cadet-Organization-Id": "org-123",
      }),
    );
    expect(lastStreamParams).not.toHaveProperty("HTTP-Referer");
    expect(lastStreamParams).not.toHaveProperty("X-OpenRouter-Title");
    expect(lastStreamParams).not.toHaveProperty("X-OpenRouter-Categories");
    expect(lastStreamParams).not.toHaveProperty("usageAttributionHeaders");
  });

  test("per-request model override routes based on the overridden model", async () => {
    const { OpenRouterProvider } = await import("../openrouter/client.js");
    // Default model is non-Anthropic, but the request overrides with an
    // Anthropic model — dispatch must honour the request-level model.
    const provider = recordRouter(
      new OpenRouterProvider("or-key", "x-ai/grok-4"),
    );
    await provider.sendMessage([userMsg("hi")], {
      config: { model: "anthropic/claude-haiku-4.5" },
    });

    expect(lastStreamParams).toBeTruthy();
    expect(lastStreamParams!.model).toBe("anthropic/claude-haiku-4.5");
  });
});

// ---------------------------------------------------------------------------
// Thinking block send-time filtering
// ---------------------------------------------------------------------------

describe("AnthropicProvider — thinking block send-time filtering", () => {
  let provider: AnthropicProvider;

  beforeEach(() => {
    lastStreamParams = null;
    _lastStreamOptions = null;
    lastConstructorArgs = null;
    scriptedStream = null;
    provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6"),
    );
  });

  function assistantThinkingMsg(
    thinking: string,
    signature: string,
    text: string,
  ): Message {
    return {
      role: "assistant",
      content: [
        { type: "thinking", thinking, signature },
        { type: "text", text },
      ],
    };
  }

  function assistantThinkingToolUseMsg(
    thinking: string,
    signature: string,
    toolUseId: string,
    toolName: string,
  ): Message {
    return {
      role: "assistant",
      content: [
        { type: "thinking", thinking, signature },
        { type: "tool_use", id: toolUseId, name: toolName, input: {} },
      ],
    };
  }

  function assistantRedactedThinkingMsg(data: string, text: string): Message {
    return {
      role: "assistant",
      content: [
        { type: "redacted_thinking", data },
        { type: "text", text },
      ],
    };
  }

  test("strips thinking blocks from completed historical assistant turns", async () => {
    const messages: Message[] = [
      userMsg("What is 2+2?"),
      assistantThinkingMsg("let me think...", "sig-abc-old", "4"),
      userMsg("And what is 3+3?"),
    ];

    await provider.sendMessage(messages, {
      tools: sampleTools,
      systemPrompt: "system",
    });
    expect(lastStreamParams).toBeTruthy();

    const sent = lastStreamParams!.messages;
    const assistantTurn = sent.find((m) => m.role === "assistant");
    expect(assistantTurn).toBeTruthy();

    const blocks = assistantTurn!.content;
    const thinkingBlocks = blocks.filter(
      (b) => typeof b !== "string" && b.type === "thinking",
    );
    expect(thinkingBlocks).toHaveLength(0);

    const textBlocks = blocks.filter(
      (b) => typeof b !== "string" && b.type === "text",
    );
    expect(textBlocks).toHaveLength(1);
  });

  test("strips redacted_thinking blocks from completed historical turns", async () => {
    const messages: Message[] = [
      userMsg("What is 2+2?"),
      assistantRedactedThinkingMsg("encrypted-data-xyz", "4"),
      userMsg("And what is 3+3?"),
    ];

    await provider.sendMessage(messages, {
      tools: sampleTools,
      systemPrompt: "system",
    });
    expect(lastStreamParams).toBeTruthy();

    const sent = lastStreamParams!.messages;
    const assistantTurn = sent.find((m) => m.role === "assistant");
    expect(assistantTurn).toBeTruthy();

    const blocks = assistantTurn!.content;
    const redactedBlocks = blocks.filter(
      (b) => typeof b !== "string" && b.type === "redacted_thinking",
    );
    expect(redactedBlocks).toHaveLength(0);
  });

  test("preserves thinking blocks in active tool-use continuation span", async () => {
    const messages: Message[] = [
      userMsg("Read the file"),
      assistantThinkingToolUseMsg(
        "I should read the file",
        "sig-valid-123",
        "tu-1",
        "file_read",
      ),
      toolResultMsg("tu-1", "file contents here"),
    ];

    await provider.sendMessage(messages, {
      tools: sampleTools,
      systemPrompt: "system",
    });
    expect(lastStreamParams).toBeTruthy();

    const sent = lastStreamParams!.messages;
    const assistantTurn = sent.find((m) => m.role === "assistant");
    expect(assistantTurn).toBeTruthy();

    const blocks = assistantTurn!.content;
    const thinkingBlocks = blocks.filter(
      (b) => typeof b !== "string" && b.type === "thinking",
    );
    expect(thinkingBlocks).toHaveLength(1);
    expect(thinkingBlocks[0].signature).toBe("sig-valid-123");
  });

  test("strips historical thinking but preserves active continuation in same conversation", async () => {
    const messages: Message[] = [
      // Completed historical turn
      userMsg("What is 2+2?"),
      assistantThinkingMsg("old thinking", "sig-old-stale", "4"),
      // Active tool-use continuation
      userMsg("Now read the file"),
      assistantThinkingToolUseMsg(
        "current thinking",
        "sig-current-valid",
        "tu-2",
        "file_read",
      ),
      toolResultMsg("tu-2", "file contents"),
    ];

    await provider.sendMessage(messages, {
      tools: sampleTools,
      systemPrompt: "system",
    });
    expect(lastStreamParams).toBeTruthy();

    const sent = lastStreamParams!.messages;
    const assistantTurns = sent.filter((m) => m.role === "assistant");
    expect(assistantTurns.length).toBeGreaterThanOrEqual(2);

    // Historical turn: thinking stripped
    const historicalBlocks = assistantTurns[0].content;
    const historicalThinking = historicalBlocks.filter(
      (b) => typeof b !== "string" && b.type === "thinking",
    );
    expect(historicalThinking).toHaveLength(0);

    // Active turn: thinking preserved
    const activeBlocks = assistantTurns[1].content;
    const activeThinking = activeBlocks.filter(
      (b) => typeof b !== "string" && b.type === "thinking",
    );
    expect(activeThinking).toHaveLength(1);
    expect(activeThinking[0].signature).toBe("sig-current-valid");
  });

  test("uses placeholder when stripping thinking leaves assistant message empty", async () => {
    const messages: Message[] = [
      userMsg("Think about this"),
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "hmm...", signature: "sig-x" }],
      },
      userMsg("What did you conclude?"),
    ];

    await provider.sendMessage(messages, {
      tools: sampleTools,
      systemPrompt: "system",
    });
    expect(lastStreamParams).toBeTruthy();

    const sent = lastStreamParams!.messages;
    const assistantTurn = sent.find((m) => m.role === "assistant");
    expect(assistantTurn).toBeTruthy();

    const blocks = assistantTurn!.content;
    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe("text");
    expect(isPlaceholderSentinelText(blocks[0].text ?? "")).toBe(true);
  });

  test("multi-step tool-use chain preserves all thinking in the active span", async () => {
    const messages: Message[] = [
      // Completed historical turn
      userMsg("Hello"),
      assistantThinkingMsg("old thinking", "sig-old", "Hi there"),
      // Multi-step active tool-use chain
      userMsg("Do two things"),
      assistantThinkingToolUseMsg(
        "step 1 thinking",
        "sig-step1",
        "tu-a",
        "file_read",
      ),
      toolResultMsg("tu-a", "result a"),
      assistantThinkingToolUseMsg(
        "step 2 thinking",
        "sig-step2",
        "tu-b",
        "file_write",
      ),
      toolResultMsg("tu-b", "result b"),
    ];

    await provider.sendMessage(messages, {
      tools: sampleTools,
      systemPrompt: "system",
    });
    expect(lastStreamParams).toBeTruthy();

    const sent = lastStreamParams!.messages;

    // Collect all thinking blocks across all assistant messages
    const allThinking: CapturedBlock[] = [];
    for (const m of sent) {
      if (m.role !== "assistant") {
        continue;
      }
      const blocks = m.content;
      for (const b of blocks) {
        if (typeof b !== "string" && b.type === "thinking") {
          allThinking.push(b);
        }
      }
    }

    // Only the active span's thinking blocks should remain
    const signatures = allThinking.map((b) => b.signature);
    expect(signatures).not.toContain("sig-old");
    expect(signatures).toContain("sig-step1");
    expect(signatures).toContain("sig-step2");
  });
});

describe("AnthropicProvider — deprecated sampling params (temperature / top_p / top_k)", () => {
  beforeEach(() => {
    lastStreamParams = null;
  });

  // opus-4-7 / opus-4-8 / sonnet-5 (and, conservatively, fable) reject
  // `temperature`, `top_p`, and `top_k` with a 400; the provider must strip
  // all three. The OpenRouter `anthropic/...` form delegates here too.
  for (const model of [
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-sonnet-5",
    "anthropic/claude-sonnet-5",
    "claude-sonnet-5-5",
    "anthropic/claude-sonnet-5.5",
    "claude-fable-5",
    "claude-fable-5-1",
    "anthropic/claude-fable-5.1",
  ]) {
    test(`strips temperature, top_p, and top_k for ${model}`, async () => {
      const provider = recordRequests(
        new AnthropicProvider("sk-ant-test", model),
      );
      await provider.sendMessage([userMsg("Hi")], {
        systemPrompt: "You are helpful.",
        config: { temperature: 0, top_p: 0.95, top_k: 40 },
      });
      expect(lastStreamParams!).not.toHaveProperty("temperature");
      expect(lastStreamParams!).not.toHaveProperty("top_p");
      expect(lastStreamParams!).not.toHaveProperty("top_k");
    });
  }

  // opus-4-6 / sonnet-4-6 still accept the params — they must pass through,
  // including `temperature: 0` (a value check, not truthiness).
  test("forwards temperature (including 0), top_p, and top_k for opus-4-6", async () => {
    const provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-opus-4-6"),
    );
    await provider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
      config: { temperature: 0, top_p: 0.95, top_k: 40 },
    });
    expect(lastStreamParams!.temperature).toBe(0);
    expect(lastStreamParams!.top_p).toBe(0.95);
    expect(lastStreamParams!.top_k).toBe(40);
  });

  test("forwards temperature, top_p, and top_k for sonnet-4-6", async () => {
    const provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6"),
    );
    await provider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
      config: { temperature: 0.7, top_p: 0.9, top_k: 20 },
    });
    expect(lastStreamParams!.temperature).toBe(0.7);
    expect(lastStreamParams!.top_p).toBe(0.9);
    expect(lastStreamParams!.top_k).toBe(20);
  });

  // A per-call model override targeting a deprecating model must win over the
  // provider's default (accepting) model.
  test("strips params when a per-call model override deprecates them", async () => {
    const provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6"),
    );
    await provider.sendMessage([userMsg("Hi")], {
      systemPrompt: "You are helpful.",
      config: {
        temperature: 0,
        top_p: 0.95,
        top_k: 40,
        model: "claude-opus-4-8",
      },
    });
    expect(lastStreamParams!).not.toHaveProperty("temperature");
    expect(lastStreamParams!).not.toHaveProperty("top_p");
    expect(lastStreamParams!).not.toHaveProperty("top_k");
  });
});

// ---------------------------------------------------------------------------
// Mock Anthropic SDK — inject a throwing stream so we can assert on the
// message format produced by the client's error-mapping path (JARVIS-390).
// ---------------------------------------------------------------------------

/** Anthropic error body shape: `{ type: "error", error: { type, message } }`. */
function anthropicBody(type: string, message?: string) {
  return { type: "error", error: { type, message: message ?? "" } };
}

let nextThrown: FakeAPIError | null = null;

describe("AnthropicProvider — error message formatting (JARVIS-390)", () => {
  beforeEach(() => {
    nextThrown = null;
  });

  test("omits the `(status)` parenthetical when the SDK reports no HTTP status", async () => {
    // Reproduces the abort/mid-stream path where `error.status` is undefined.
    nextThrown = new FakeAPIError(undefined, "Request was aborted.");

    const provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6"),
    );

    try {
      await provider.sendMessage([userMsg("hi")]);
      throw new Error("expected sendMessage to throw");
    } catch (err) {
      assert(err instanceof ProviderError);
      assert(err instanceof Error);
      const message = err.message;
      expect(message).toBe("Anthropic API error: Request was aborted.");
      // Belt-and-suspenders: the literal "(undefined)" must never appear.
      expect(message).not.toContain("(undefined)");
    }
  });

  test("includes the `(status)` parenthetical when the SDK reports an HTTP status", async () => {
    nextThrown = new FakeAPIError(
      402,
      "Billing issue: your credit balance is too low.",
    );

    const provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6"),
    );

    try {
      await provider.sendMessage([userMsg("hi")]);
      throw new Error("expected sendMessage to throw");
    } catch (err) {
      assert(err instanceof ProviderError, "Expected ProviderError");
      assert(err instanceof Error);
      const message = err.message;
      expect(message).toContain("Anthropic API error (402):");
      expect(err.statusCode).toBe(402);
    }
  });
});

describe("AnthropicProvider — semantic reason stamping", () => {
  beforeEach(() => {
    nextThrown = null;
  });

  async function reasonFor(error: FakeAPIError): Promise<ProviderError> {
    nextThrown = error;
    const provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6"),
    );
    try {
      await provider.sendMessage([userMsg("hi")]);
      throw new Error("expected sendMessage to throw");
    } catch (err) {
      assert(err instanceof ProviderError);
      return err;
    }
  }

  const cases: Array<{
    name: string;
    error: FakeAPIError;
    reason: ProviderErrorReason;
  }> = [
    {
      name: "authentication_error → invalid_credentials",
      error: new FakeAPIError(
        401,
        "invalid x-api-key",
        anthropicBody("authentication_error"),
      ),
      reason: "invalid_credentials",
    },
    {
      name: "generic 403 permission → invalid_credentials",
      error: new FakeAPIError(
        403,
        "Forbidden",
        anthropicBody("permission_error"),
      ),
      reason: "invalid_credentials",
    },
    {
      name: "403 model/plan restriction → model_restricted",
      error: new FakeAPIError(
        403,
        "Your plan does not have access to this model",
        anthropicBody("permission_error"),
      ),
      reason: "model_restricted",
    },
    {
      name: "generic 403 'not allowed' without model context → invalid_credentials",
      error: new FakeAPIError(
        403,
        "Request not allowed: access denied",
        anthropicBody("permission_error"),
      ),
      reason: "invalid_credentials",
    },
    {
      name: "not_found_error → model_not_found",
      error: new FakeAPIError(
        404,
        "model: claude-nope not found",
        anthropicBody("not_found_error"),
      ),
      reason: "model_not_found",
    },
    {
      name: "non-model 404 (missing gateway resource) → bad_request (defers to legacy fallback)",
      error: new FakeAPIError(404, "Not Found: /v1/messages", undefined),
      reason: "bad_request",
    },
    {
      name: "rate_limit_error → rate_limited",
      error: new FakeAPIError(
        429,
        "rate limited",
        anthropicBody("rate_limit_error"),
      ),
      reason: "rate_limited",
    },
    {
      name: "overloaded_error (529) → overloaded",
      error: new FakeAPIError(
        529,
        "Overloaded",
        anthropicBody("overloaded_error"),
      ),
      reason: "overloaded",
    },
    {
      name: "billing/credits → insufficient_credits",
      error: new FakeAPIError(
        400,
        "Your credit balance is too low to access the API.",
        anthropicBody("invalid_request_error"),
      ),
      reason: "insufficient_credits",
    },
    {
      name: "free-tier daily-limit body code → free_tier_daily_limit_reached (before insufficient_credits)",
      error: new FakeAPIError(
        402,
        '{"code":"free_tier_daily_limit_reached","detail":"free usage"}',
        anthropicBody("invalid_request_error"),
      ),
      reason: "free_tier_daily_limit_reached",
    },
    {
      name: "daily-limit body code → daily_limit_reached (before insufficient_credits)",
      error: new FakeAPIError(
        402,
        '{"code":"daily_limit_reached","detail":"Daily credit limit reached"}',
        anthropicBody("invalid_request_error"),
      ),
      reason: "daily_limit_reached",
    },
    {
      name: "5xx → server_error",
      error: new FakeAPIError(503, "internal", anthropicBody("api_error")),
      reason: "server_error",
    },
    {
      name: "other 4xx → bad_request",
      error: new FakeAPIError(
        400,
        "messages: malformed request",
        anthropicBody("invalid_request_error"),
      ),
      reason: "bad_request",
    },
  ];

  for (const c of cases) {
    test(c.name, async () => {
      const err = await reasonFor(c.error);
      expect(err.reason).toBe(c.reason);
    });
  }

  test("stamps apiErrorType from the inner error body", async () => {
    const err = await reasonFor(
      new FakeAPIError(429, "rate limited", anthropicBody("rate_limit_error")),
    );
    expect(err.apiErrorType).toBe("rate_limit_error");
  });

  test("surfaces the inner human message, not JSON, when the SDK stringifies the body", async () => {
    const inner = "You do not have access to this model on your current plan.";
    // Real SDK behaviour: no top-level message, so error.message is the raw JSON body.
    const body = anthropicBody("permission_error", inner);
    const err = await reasonFor(
      new FakeAPIError(403, JSON.stringify(body), body),
    );
    expect(err.reason).toBe("model_restricted");
    expect(err.message).toContain(inner);
    expect(err.message).not.toContain("{");
  });

  test("context overflow → ContextOverflowError with reason context_overflow", async () => {
    nextThrown = new FakeAPIError(
      400,
      "prompt is too long: 250000 tokens > 200000 maximum",
      anthropicBody(
        "invalid_request_error",
        "prompt is too long: 250000 tokens > 200000 maximum",
      ),
    );
    const provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6"),
    );
    try {
      await provider.sendMessage([userMsg("hi")]);
      throw new Error("expected sendMessage to throw");
    } catch (err) {
      assert(
        err instanceof ContextOverflowError,
        "Expected ContextOverflowError",
      );
      const overflow = err;
      expect(overflow.reason).toBe("context_overflow");
      expect(overflow.actualTokens).toBe(250000);
      expect(overflow.maxTokens).toBe(200000);
    }
  });

  test("does not stamp a reason on caller-aborted requests", async () => {
    const abortReason = createAbortReason("user_cancel", "test");
    const controller = new AbortController();
    controller.abort(abortReason);
    nextThrown = new FakeAPIError(undefined, "Request was aborted.");
    const provider = recordRequests(
      new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6"),
    );
    try {
      await provider.sendMessage([userMsg("hi")], {
        signal: controller.signal,
      });
      throw new Error("expected sendMessage to throw");
    } catch (err) {
      assert(err instanceof ProviderError, "Expected ProviderError");
      expect(err.reason).toBeUndefined();
      expect(err.abortReason).toBe(abortReason);
    }
  });
});

/**
 * Characterization: the provider send boundary is a field-by-field
 * reconstruction whitelist, so persisted-block metadata that future mention
 * work might attach (rider fields on text blocks, custom block types) can
 * never leak to the provider wire. Pins the guarantees LUM-3023's projection
 * design relies on:
 *  - extra fields on a known block type are dropped (text rebuilt as
 *    `{type, text}` only),
 *  - unknown block types are dropped entirely rather than serialized,
 *  - the failure mode is silent omission, never a provider-rejected payload.
 *
 * These tests pin current behavior; nothing here changes it.
 */

async function sendAndCapture(
  blocks: ContentBlock[],
): Promise<Array<{ role: string; content: Array<Record<string, unknown>> }>> {
  lastStreamParams = null;
  scriptedStream = null;
  nextThrown = null;
  const provider = recordRequests(
    new AnthropicProvider("test-key", "claude-sonnet-4-6"),
  );
  const messages: Message[] = [{ role: "user", content: blocks }];
  await provider.sendMessage(messages);
  return z
    .array(
      z.looseObject({ role: z.string(), content: z.array(jsonObjectSchema) }),
    )
    .parse(lastStreamParams!.messages);
}

describe("provider serializer leak audit", () => {
  test("rider fields on a text block never reach the wire", async () => {
    const augmented = {
      type: "text" as const,
      text: "transcribed words",
      _ingressAugmentation: "transcription",
    };
    const sent = await sendAndCapture([
      augmented,
      { type: "text", text: "caption body" },
    ]);

    const userMsg = sent.find((m) => m.role === "user");
    expect(userMsg).toBeDefined();
    for (const block of userMsg!.content) {
      expect(block).not.toHaveProperty("_ingressAugmentation");
    }
    // The rider-bearing block still ships as plain text: silent field drop,
    // not block loss.
    const texts = userMsg!.content
      .filter((b) => b.type === "text")
      .map((b) => b.text);
    expect(texts).toContain("transcribed words");
    expect(texts).toContain("caption body");
    expect(JSON.stringify(lastStreamParams)).not.toContain(
      "_ingressAugmentation",
    );
  });

  test("unknown block types are repaired to visible text, never serialized as themselves", async () => {
    const block = { type: "slack_mention_source", rawText: "<#C0123DEST>" };
    const restored = resolveInlineBlockArray([
      block,
      { type: "text", text: "visible text" },
    ]);
    // The unmodeled kind surfaces as visible content — a text block carrying
    // its serialized payload — never as a type the union doesn't model.
    const repaired = restored[0];
    expect(repaired).toHaveProperty("type", "text");
    expect(repaired?.type === "text" && JSON.parse(repaired.text)).toEqual(
      block,
    );
    const sent = await sendAndCapture(restored);

    const userMsg = sent.find((m) => m.role === "user");
    expect(userMsg).toBeDefined();
    expect(
      userMsg!.content.some((b) => b.type === "slack_mention_source"),
    ).toBe(false);
    expect(
      userMsg!.content.some(
        (b) => b.type === "text" && b.text === "visible text",
      ),
    ).toBe(true);
  });
});

describe("thinking-block binding controls", () => {
  test("requests carry the binding beta and drop stale blocks instead of failing", async () => {
    const { provider, calls } = stubProvider(
      [makeMessage({ stop_reason: "end_turn", content: [textBlock("ok")] })],
      "claude-fable-5-2",
    );
    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { config: { thinking: { type: "adaptive" } } },
    );
    expect(calls.length).toBe(1);
    expect(calls[0].betas).toContain("thinking-binding-controls-2026-08-01");
    const thinking = calls[0].thinking!;
    expect(thinking.block_binding).toEqual({
      prefix_mismatch_behavior: "drop_block",
    });
  });

  test("the original thinking config fields survive the merge", async () => {
    const { provider, calls } = stubProvider(
      [makeMessage({ stop_reason: "end_turn", content: [textBlock("ok")] })],
      "claude-fable-5-2",
    );
    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { config: { thinking: { type: "enabled", budget_tokens: 2048 } } },
    );
    const thinking = calls[0].thinking!;
    expect(thinking.type).toBe("enabled");
    expect(thinking.budget_tokens).toBe(2048);
    expect(thinking.block_binding).toEqual({
      prefix_mismatch_behavior: "drop_block",
    });
  });

  test("calls without thinking carry no block_binding", async () => {
    const { provider, calls } = stubProvider(
      [makeMessage({ stop_reason: "end_turn", content: [textBlock("ok")] })],
      "claude-fable-5-2",
    );
    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ]);
    expect(calls[0].thinking).toBeUndefined();
    // The binding beta still rides (it is inert without thinking blocks).
    expect(calls[0].betas).toContain("thinking-binding-controls-2026-08-01");
  });

  test("Haiku requests stay on the plain endpoint without the binding field", async () => {
    const { provider, calls } = stubProvider(
      [makeMessage({ stop_reason: "end_turn", content: [textBlock("ok")] })],
      "claude-haiku-4-5",
    );
    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { config: { thinking: { type: "adaptive" } } },
    );
    expect(calls[0].betas).toBeUndefined();
    const thinking = calls[0].thinking;
    expect(thinking?.block_binding).toBeUndefined();
  });
});
