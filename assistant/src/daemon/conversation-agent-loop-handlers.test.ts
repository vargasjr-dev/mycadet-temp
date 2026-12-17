import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import pino from "pino";
import { z } from "zod";

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import {
  createMockProvider,
  textResponse,
} from "../__tests__/helpers/mock-provider.js";
import {
  completeNativeWebSearch,
  createHandlerDeps,
  lastToolResult,
  toolResults,
} from "../__tests__/helpers/native-web-search-harness.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import type { AgentEvent } from "../agent/loop.js";
import type { AssistantEvent, AssistantEventEnvelope } from "../api/index.js";
import { readSlackMetadataFromMessageMetadata } from "../messaging/providers/slack/message-metadata.js";
import { getConversationPersistedSeq } from "../persistence/conversation-crud.js";
import { AnthropicProvider } from "../providers/anthropic/client.js";
import { contentBlockArraySchema } from "../providers/content-block-schema.js";
import { isNativeWebSearchCapableProvider } from "../providers/registry.js";
import type {
  ContentBlock,
  ImageContent,
  Message,
  ProviderEvent,
} from "../providers/types.js";
import {
  _resetStreamStateForTesting,
  getCurrentSeq,
  stampAndBuffer,
} from "../runtime/assistant-stream-state.js";
import { deliverReplyViaCallback } from "../runtime/channel-reply-delivery.js";
import { WEB_SEARCH_BACKEND_FAILURE_MESSAGE } from "../tools/network/web-search-error.js";
import { ToolDefinition } from "../tools/tool-types.js";
import type {
  EventHandlerDeps,
  EventHandlerState,
} from "./conversation-agent-loop-handlers.js";
import {
  createEventHandlerState,
  dispatchAgentEvent,
  formatFetchStatusText,
  formatSearchStatusText,
  handleInputJsonDelta,
  handleLlmCallStarted,
  handleMaxTokensReached,
  handleMessageComplete,
  handleToolResult,
  handleToolUse,
  handleToolUsePreviewStart,
  selectFinalComputerUseScreenshotCandidate,
} from "./conversation-agent-loop-handlers.js";
import type { TrustContext } from "./trust-context-types.js";

// ---------------------------------------------------------------------------
// Mock Anthropic SDK — must be before importing the provider
// ---------------------------------------------------------------------------

let lastStreamParams: Record<string, unknown> | null = null;

/** Sequence of streamEvent callbacks to fire during stream processing. */
let pendingStreamEvents: Array<Record<string, unknown>> = [];

const fakeResponse = {
  content: [{ type: "text", text: "Hello" }],
  model: "claude-sonnet-4-6",
  usage: {
    input_tokens: 100,
    output_tokens: 20,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  },
  stop_reason: "end_turn",
};

/** Allow tests to override the fake response content blocks. */
let fakeResponseContent: Array<Record<string, unknown>> = fakeResponse.content;

class FakeAPIError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "APIError";
  }
}

mock.module("@anthropic-ai/sdk", () => ({
  default: class MockAnthropic {
    static APIError = FakeAPIError;
    constructor(_args: Record<string, unknown>) {}
    beta = {
      messages: {
        stream: (
          params: Record<string, unknown>,
          _options?: Record<string, unknown>,
        ) => {
          lastStreamParams = JSON.parse(JSON.stringify(params));
          const handlers: Record<string, ((...args: unknown[]) => void)[]> = {};
          return {
            on(event: string, cb: (...args: unknown[]) => void) {
              (handlers[event] ??= []).push(cb);
              return this;
            },
            async finalMessage() {
              // Fire any pending stream events
              for (const ev of pendingStreamEvents) {
                for (const cb of handlers["streamEvent"] ?? []) {
                  cb(ev);
                }
              }
              return { ...fakeResponse, content: fakeResponseContent };
            },
          };
        },
      },
    };
  },
}));

// Import after mocking

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function userMsg(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

const sampleTools: ToolDefinition[] = [
  {
    name: "file_read",
    description: "Read a file",
    input_schema: { type: "object", properties: { path: { type: "string" } } },
  },
  {
    name: "web_search",
    description: "Search the web",
    input_schema: {
      type: "object",
      properties: { query: { type: "string" } },
    },
  },
];

describe("Native Web Search — Selection Semantics", () => {
  test("only native-capable inference providers/models request provider-native web search", () => {
    expect(
      isNativeWebSearchCapableProvider("anthropic", "claude-opus-4-7"),
    ).toBe(true);
    expect(isNativeWebSearchCapableProvider("openai", "gpt-5")).toBe(true);
    expect(
      isNativeWebSearchCapableProvider(
        "openrouter",
        "anthropic/claude-opus-4-7",
      ),
    ).toBe(true);

    expect(
      isNativeWebSearchCapableProvider(
        "fireworks",
        "accounts/fireworks/models/kimi-k2p6",
      ),
    ).toBe(false);
    expect(isNativeWebSearchCapableProvider("gemini", "gemini-3.1-pro")).toBe(
      false,
    );
    expect(isNativeWebSearchCapableProvider("openrouter", "openai/gpt-5")).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// Tests — Round-trip: fromAnthropicBlock
// ---------------------------------------------------------------------------

describe("Native Web Search — Round-trip", () => {
  let provider: AnthropicProvider;

  beforeEach(() => {
    lastStreamParams = null;
    pendingStreamEvents = [];
    fakeResponseContent = fakeResponse.content;
    provider = new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6", {
      useNativeWebSearch: true,
    });
  });

  test("fromAnthropicBlock converts server_tool_use block to ServerToolUseContent", async () => {
    fakeResponseContent = [
      {
        type: "server_tool_use",
        id: "stu_abc123",
        name: "web_search",
        input: { query: "test query" },
      },
    ];

    const result = await provider.sendMessage([
      userMsg("Search for something"),
    ]);

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toEqual({
      type: "server_tool_use",
      id: "stu_abc123",
      name: "web_search",
      input: { query: "test query" },
    });
  });

  test("fromAnthropicBlock converts web_search_tool_result block to WebSearchToolResultContent", async () => {
    const searchContent = [
      {
        type: "web_search_result",
        url: "https://example.com",
        title: "Example",
        encrypted_content: "enc_abc",
      },
    ];

    fakeResponseContent = [
      {
        type: "web_search_tool_result",
        tool_use_id: "stu_abc123",
        content: searchContent,
      },
    ];

    const result = await provider.sendMessage([
      userMsg("Search for something"),
    ]);

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toEqual({
      type: "web_search_tool_result",
      tool_use_id: "stu_abc123",
      content: searchContent,
    });
  });

  test("toAnthropicBlockSafe converts ServerToolUseContent back to ServerToolUseBlockParam", async () => {
    // Build a conversation that includes a server_tool_use block in the assistant history
    // to verify it round-trips correctly when sent back to the API.
    const messages: Message[] = [
      userMsg("Search for something"),
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "stu_abc123",
            name: "web_search",
            input: { query: "test query" },
          } satisfies ContentBlock,
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_abc123",
            content: [
              {
                type: "web_search_result",
                url: "https://example.com",
                title: "Example",
                encrypted_content: "enc_abc",
              },
            ],
          } satisfies ContentBlock,
        ],
      },
    ];

    await provider.sendMessage(messages);

    const sent = z
      .array(
        z.looseObject({ role: z.string(), content: z.array(jsonObjectSchema) }),
      )
      .parse(lastStreamParams!.messages);

    // The assistant message should contain the server_tool_use block
    const assistantMsg = sent.find((m) => m.role === "assistant");
    expect(assistantMsg).toBeDefined();
    const serverToolBlock = assistantMsg!.content.find(
      (b) => b.type === "server_tool_use",
    );
    expect(serverToolBlock).toEqual({
      type: "server_tool_use",
      id: "stu_abc123",
      name: "web_search",
      input: { query: "test query" },
    });
  });

  test("toAnthropicBlockSafe converts WebSearchToolResultContent back to WebSearchToolResultBlockParam", async () => {
    const searchContent = [
      {
        type: "web_search_result",
        url: "https://example.com",
        title: "Example",
        encrypted_content: "enc_abc",
      },
    ];

    const messages: Message[] = [
      userMsg("Search for something"),
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "stu_abc123",
            name: "web_search",
            input: { query: "test query" },
          } satisfies ContentBlock,
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_abc123",
            content: searchContent,
          } satisfies ContentBlock,
        ],
      },
    ];

    await provider.sendMessage(messages);

    const sent = z
      .array(
        z.looseObject({ role: z.string(), content: z.array(jsonObjectSchema) }),
      )
      .parse(lastStreamParams!.messages);

    // The user message after assistant should contain the web_search_tool_result block
    const userMsgs = sent.filter((m) => m.role === "user");
    const lastUser = userMsgs[userMsgs.length - 1];
    const resultBlock = lastUser.content.find(
      (b) => b.type === "web_search_tool_result",
    );
    expect(resultBlock).toMatchObject({
      type: "web_search_tool_result",
      tool_use_id: "stu_abc123",
      content: searchContent,
    });
  });
});

// ---------------------------------------------------------------------------
// Tests — Tool filtering / swapping
// ---------------------------------------------------------------------------

describe("Native Web Search — Tool Filtering", () => {
  beforeEach(() => {
    lastStreamParams = null;
    pendingStreamEvents = [];
    fakeResponseContent = fakeResponse.content;
  });

  test("useNativeWebSearch=true replaces custom web_search with WebSearchTool20250305", async () => {
    const provider = new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6", {
      useNativeWebSearch: true,
    });

    await provider.sendMessage([userMsg("Hi")], { tools: sampleTools });

    const tools = z.array(jsonObjectSchema).parse(lastStreamParams!.tools);

    // Should have 2 tools: file_read (custom) + web_search (native)
    expect(tools).toHaveLength(2);

    // First tool: file_read (custom tool definition)
    expect(tools[0].name).toBe("file_read");
    expect(tools[0].type).toBeUndefined(); // Custom tools don't have a type field in params

    // Second tool: native web search with special type
    expect(tools[1]).toMatchObject({
      type: "web_search_20250305",
      name: "web_search",
      max_uses: 5,
    });
    // Native tool should NOT have input_schema or description
    expect(tools[1].input_schema).toBeUndefined();
    expect(tools[1].description).toBeUndefined();
  });

  test("useNativeWebSearch=false passes custom web_search tool unchanged", async () => {
    const provider = new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6", {
      useNativeWebSearch: false,
    });

    await provider.sendMessage([userMsg("Hi")], { tools: sampleTools });

    const tools = z.array(jsonObjectSchema).parse(lastStreamParams!.tools);

    // Should have both tools as custom definitions
    expect(tools).toHaveLength(2);

    expect(tools[0].name).toBe("file_read");
    expect(tools[0].description).toBe("Read a file");
    expect(tools[0].input_schema).toBeDefined();

    expect(tools[1].name).toBe("web_search");
    expect(tools[1].description).toBe("Search the web");
    expect(tools[1].input_schema).toBeDefined();
    // Should NOT have the native web search type
    expect(tools[1].type).toBeUndefined();
  });

  test("useNativeWebSearch=true with no web_search tool passes tools through unchanged", async () => {
    const provider = new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6", {
      useNativeWebSearch: true,
    });

    const toolsWithoutWebSearch: ToolDefinition[] = [
      {
        name: "file_read",
        description: "Read a file",
        input_schema: {
          type: "object",
          properties: { path: { type: "string" } },
        },
      },
    ];

    await provider.sendMessage([userMsg("Hi")], {
      tools: toolsWithoutWebSearch,
    });

    const tools = z.array(jsonObjectSchema).parse(lastStreamParams!.tools);
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("file_read");
    expect(tools[0].type).toBeUndefined();
  });

  test("useNativeWebSearch=true puts cache_control on last custom tool, not on native web search tool", async () => {
    const provider = new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6", {
      useNativeWebSearch: true,
    });

    await provider.sendMessage([userMsg("Hi")], { tools: sampleTools });

    const tools = z
      .array(
        z.looseObject({
          name: z.string(),
          cache_control: z
            .looseObject({ type: z.string(), ttl: z.string().optional() })
            .optional(),
        }),
      )
      .parse(lastStreamParams!.tools);

    // file_read is the last custom tool (only custom tool in this case)
    // and it should get cache_control since it's the last in the mappedOther list
    expect(tools[0].name).toBe("file_read");
    expect(tools[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

    // Native web search tool should NOT have cache_control set by the mapping logic
    // (it's appended after the mapped custom tools)
    expect(tools[1].name).toBe("web_search");
  });
});

// ---------------------------------------------------------------------------
// Tests — Streaming server_tool_start event
// ---------------------------------------------------------------------------

describe("Native Web Search — Streaming Events", () => {
  beforeEach(() => {
    lastStreamParams = null;
    pendingStreamEvents = [];
    fakeResponseContent = fakeResponse.content;
  });

  test("content_block_start with server_tool_use emits server_tool_start event", async () => {
    const provider = new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6", {
      useNativeWebSearch: true,
    });

    pendingStreamEvents = [
      {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "server_tool_use",
          id: "stu_stream123",
          name: "web_search",
        },
      },
    ];

    const events: ProviderEvent[] = [];
    await provider.sendMessage([userMsg("Search something")], {
      tools: sampleTools,
      onEvent: (event) => events.push(event),
    });

    const serverToolEvents = events.filter(
      (e) => e.type === "server_tool_start",
    );
    expect(serverToolEvents).toHaveLength(1);
    expect(serverToolEvents[0]).toEqual({
      type: "server_tool_start",
      name: "web_search",
      toolUseId: "stu_stream123",
      input: {},
    });
  });

  test("content_block_start with regular tool_use does not emit server_tool_start", async () => {
    const provider = new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6", {
      useNativeWebSearch: true,
    });

    pendingStreamEvents = [
      {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "tu_regular",
          name: "file_read",
        },
      },
    ];

    const events: ProviderEvent[] = [];
    await provider.sendMessage([userMsg("Read a file")], {
      tools: sampleTools,
      onEvent: (event) => events.push(event),
    });

    const serverToolEvents = events.filter(
      (e) => e.type === "server_tool_start",
    );
    expect(serverToolEvents).toHaveLength(0);

    // Should emit tool_use_preview_start instead
    const toolUseEvents = events.filter(
      (e) => e.type === "tool_use_preview_start",
    );
    expect(toolUseEvents).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Tests — Native server_tool_complete backend-failure handling (ATL-727)
// ---------------------------------------------------------------------------

describe("Native Web Search — Backend Failure Handling", () => {
  let state: EventHandlerState;

  beforeEach(() => {
    state = createEventHandlerState();
  });

  test("backend failure surfaces friendly copy with isError true and empty results", async () => {
    const { deps, events } = createHandlerDeps();
    await completeNativeWebSearch(state, deps, "tu_backend", {
      isError: true,
      errorCode: "unavailable",
    });

    const result = lastToolResult(events);
    expect(result?.activityMetadata?.webSearch?.errorMessage).toBe(
      WEB_SEARCH_BACKEND_FAILURE_MESSAGE,
    );
    expect(result?.isError).toBe(true);
    expect(result?.activityMetadata?.webSearch?.resultCount).toBe(0);
    expect(result?.activityMetadata?.webSearch?.results).toEqual([]);
  });

  test("raw error_code is logged under web_search_backend_failure but absent from user copy", async () => {
    const { deps, events, warnings } = createHandlerDeps();
    await completeNativeWebSearch(state, deps, "tu_log", {
      isError: true,
      errorCode: "unavailable",
    });

    const failureLog = warnings.find(
      (w) => w.obj.event === "web_search_backend_failure",
    );
    expect(failureLog).toBeDefined();
    expect(failureLog?.obj.provider).toBe("anthropic-native");
    expect(String(failureLog?.obj.rawDetail)).toContain("unavailable");
    expect(failureLog?.obj.fallbackShown).toBe(true);

    const errorMessage =
      lastToolResult(events)?.activityMetadata?.webSearch?.errorMessage;
    expect(errorMessage).not.toContain("unavailable");
  });

  test("dedups repeat backend failures within one turn to a single friendly notice", async () => {
    const { deps, events, warnings } = createHandlerDeps();

    await completeNativeWebSearch(state, deps, "tu_dup_1", {
      isError: true,
      errorCode: "unavailable",
    });
    await completeNativeWebSearch(state, deps, "tu_dup_2", {
      isError: true,
      errorCode: "overloaded_error",
    });

    const results = toolResults(events);
    expect(results).toHaveLength(2);
    expect(results[0]?.activityMetadata?.webSearch?.errorMessage).toBe(
      WEB_SEARCH_BACKEND_FAILURE_MESSAGE,
    );
    // The second backend failure in the same turn is terse, not the full notice.
    expect(results[1]?.activityMetadata?.webSearch?.errorMessage).not.toBe(
      WEB_SEARCH_BACKEND_FAILURE_MESSAGE,
    );

    const failureLogs = warnings.filter(
      (w) => w.obj.event === "web_search_backend_failure",
    );
    // Both failures are logged, but only the first reports fallbackShown.
    expect(failureLogs).toHaveLength(2);
    expect(
      failureLogs.filter((w) => w.obj.fallbackShown === true),
    ).toHaveLength(1);
  });

  test("successful search leaves errorMessage undefined and populates results", async () => {
    const { deps, events, warnings } = createHandlerDeps();
    await completeNativeWebSearch(state, deps, "tu_ok", {
      isError: false,
      content: [
        {
          type: "web_search_result",
          title: "Weather",
          url: "https://example.com/weather",
        },
      ],
    });

    const meta = lastToolResult(events)?.activityMetadata?.webSearch;
    expect(meta?.errorMessage).toBeUndefined();
    expect(meta?.resultCount).toBe(1);
    expect(meta?.results[0]?.title).toBe("Weather");
    expect(lastToolResult(events)?.isError).toBe(false);
    expect(
      warnings.filter((w) => w.obj.event === "web_search_backend_failure"),
    ).toHaveLength(0);
  });

  test("query_too_long yields a distinct non-backend message", async () => {
    const { deps, events, warnings } = createHandlerDeps();
    await completeNativeWebSearch(state, deps, "tu_long", {
      isError: true,
      errorCode: "query_too_long",
    });

    const errorMessage =
      lastToolResult(events)?.activityMetadata?.webSearch?.errorMessage;
    expect(errorMessage).toBeDefined();
    expect(errorMessage).not.toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
    // Recoverable non-backend errors must NOT emit backend-failure telemetry.
    expect(
      warnings.filter((w) => w.obj.event === "web_search_backend_failure"),
    ).toHaveLength(0);
  });

  test("message-less native failure (no error_code) surfaces friendly copy, not the terse 'Search failed' placeholder, and emits no backend telemetry", async () => {
    const { deps, events, warnings } = createHandlerDeps("req-unknown");
    // `isError:true` with no error_code/message classifies as `unknown`
    // (isBackendFailure:false, empty userMessage). It must still get the
    // friendly copy rather than the bare "Search failed".
    await completeNativeWebSearch(state, deps, "tu_unknown", {
      isError: true,
    });

    const result = lastToolResult(events);
    const meta = result?.activityMetadata?.webSearch;
    expect(meta?.errorMessage).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
    expect(meta?.errorMessage).not.toBe("Search failed");
    expect(result?.isError).toBe(true);
    expect(meta?.resultCount).toBe(0);
    expect(meta?.results).toEqual([]);

    // An unclassifiable failure borrows the friendly copy but must NOT be
    // logged as a backend outage.
    expect(
      warnings.filter((w) => w.obj.event === "web_search_backend_failure"),
    ).toHaveLength(0);
  });
});

describe("max tokens reached handler", () => {
  test("emits and stores an inline continuation card", () => {
    const sent: AssistantEvent[] = [];
    const ctx = asConversation({
      conversationId: "conv-1",
      surfaceState: new Map(),
      currentTurnSurfaces: [],
    });
    const deps: EventHandlerDeps = {
      ctx,
      onEvent: (msg: AssistantEvent) => sent.push(msg),
      reqId: "req-1",
      isFirstMessage: false,
      shouldGenerateTitle: false,
      rlog: pino({ enabled: false }),
      turnChannelContext: {
        userMessageChannel: "cadet",
        assistantMessageChannel: "cadet",
      },
      turnInterfaceContext: {
        userMessageInterface: "web",
        assistantMessageInterface: "web",
      },
      applyCompaction: async () => {},
    };

    handleMaxTokensReached(createEventHandlerState(), deps, {
      type: "max_tokens_reached",
      stopReason: "max_tokens",
    });

    const show = sent.find((msg) => msg.type === "ui_surface_show");
    expect(show).toBeDefined();
    if (!show || show.type !== "ui_surface_show") {
      return;
    }

    expect(show.surfaceType).toBe("card");
    expect(show.data?.title).toBe("Response limit reached");
    expect(show.actions?.[0]?.id).toBe("relay_prompt");
    expect(show.actions?.[0]?.data?.prompt).toContain("Continue");
    expect(show.actions?.[0]?.data?._completeSurface).toBe(true);
    expect(ctx.currentTurnSurfaces).toHaveLength(1);
    expect(ctx.surfaceState.has(show.surfaceId)).toBe(true);
  });
});

function screenshot(attachmentId: string): ImageContent {
  return {
    type: "image",
    source: {
      type: "workspace_ref",
      media_type: "image/png",
      attachmentId,
      sizeBytes: 10,
    },
  };
}

describe("final computer-use screenshot selection", () => {
  test("uses invocation order across interleaved results and skips screenshot-free calls", () => {
    const first = screenshot("first-image");
    const second = screenshot("second-image");
    const state = {
      computerUseToolUseIds: ["first", "second", "third"],
      computerUseToolNames: new Map([
        ["first", "computer_use_click"],
        ["second", "computer_use_scroll"],
        ["third", "computer_use_key"],
      ]),
      computerUseScreenshotBlocks: new Map([
        ["second", second],
        ["first", first],
      ]),
    };

    expect(selectFinalComputerUseScreenshotCandidate(state)).toEqual({
      toolName: "computer_use_scroll",
      block: second,
    });
  });

  test("fresh turn state has no screenshot candidate", () => {
    expect(
      selectFinalComputerUseScreenshotCandidate({
        computerUseToolUseIds: [],
        computerUseToolNames: new Map(),
        computerUseScreenshotBlocks: new Map(),
      }),
    ).toBeUndefined();
  });
});

/**
 * Regression tests for SQLite write-contention resilience in the agent loop.
 *
 * When another writer holds the SQLite write lock long enough that
 * `busy_timeout` elapses, an in-loop content write throws `SQLITE_BUSY`
 * ("database is locked"). The turn-finalizing write at `message_complete` is on
 * `dispatchAgentEvent`'s re-throw allowlist, so before this resilience layer a
 * single transient lock aborted the whole turn and surfaced to the user as
 * "Processing failed: database is locked".
 *
 * These tests pin the two guarantees:
 *  1. A transient `SQLITE_BUSY` is retried and the row is finalized normally.
 *  2. A persistent `SQLITE_BUSY` is swallowed (logged) so the turn continues
 *     instead of throwing — a later write (this turn or the next) overwrites
 *     the dropped content.
 */

// `finalizeMessageContent` (the finalize seam's write) throws `SQLITE_BUSY`
// for the first `updateContentFailuresRemaining` calls, then records the
// content written.
let updateContentFailuresRemaining = 0;
const writtenContentById = new Map<string, string>();
const finalizeMessageContentMock = mock((id: string, content: string) => {
  if (updateContentFailuresRemaining > 0) {
    updateContentFailuresRemaining -= 1;
    throw Object.assign(new Error("database is locked"), {
      code: "SQLITE_BUSY",
    });
  }
  writtenContentById.set(id, content);
});

// Stand-in for the `conversations.seq` column, mirroring the monotonic,
// ignore-non-positive semantics of the real `recordConversationPersistedSeq`.
const persistedSeqByConversation = new Map<string, number>();

// ── Imports (after mocks) ─────────────────────────────────────────────────────

const CONVERSATION_ID = "test-session-id";

function createMockDeps(): EventHandlerDeps {
  return {
    ctx: asConversation({
      conversationId: CONVERSATION_ID,
      provider: createMockProvider(
        [new Error("Unexpected provider call")],
        "anthropic",
      ).provider,
      streamThinking: false,
      emitActivityState: () => {},
      markWorkspaceTopLevelDirty: () => {},
      currentTurnSurfaces: [],
    }),
    onEvent: (_msg: AssistantEvent) => {},
    reqId: "test-req-id",
    isFirstMessage: false,
    shouldGenerateTitle: false,
    rlog: pino({ enabled: false }),
    turnChannelContext: {
      userMessageChannel: "cadet",
      assistantMessageChannel: "cadet",
    },
    turnInterfaceContext: {
      userMessageInterface: "macos",
      assistantMessageInterface: "macos",
    },
    applyCompaction: async () => {},
  };
}

const MESSAGE_COMPLETE_EVENT: Extract<
  AgentEvent,
  { type: "message_complete" }
> = {
  type: "message_complete",
  message: { role: "assistant", content: [{ type: "text", text: "done" }] },
};

describe("agent loop SQLite write-contention resilience", () => {
  let state: EventHandlerState;

  beforeEach(() => {
    state = createEventHandlerState();
    // A row was reserved at llm_call_started; message_complete finalizes it.
    state.lastAssistantMessageId = "assistant-row";
    state.assistantRowAwaitingFinalization = true;
    state.lastStreamedContentSeq = 5;
    updateContentFailuresRemaining = 0;
    writtenContentById.clear();
    persistedSeqByConversation.clear();
    finalizeMessageContentMock.mockClear();
  });

  test("retries a transient SQLITE_BUSY and finalizes the assistant row", async () => {
    // GIVEN the finalize write loses the write-lock race twice before winning
    updateContentFailuresRemaining = 2;

    // WHEN message_complete drains
    await handleMessageComplete(
      state,
      createMockDeps(),
      MESSAGE_COMPLETE_EVENT,
    );

    // THEN it retried until the write committed (2 failures + 1 success) ...
    expect(finalizeMessageContentMock).toHaveBeenCalledTimes(3);
    expect(writtenContentById.get("assistant-row")).toContain("done");
    // ... the finalization completed ...
    expect(state.assistantRowAwaitingFinalization).toBe(false);
    // ... and the persisted seq advanced because the content is durable.
    expect(getConversationPersistedSeq(CONVERSATION_ID)).toBe(5);
  });

  test("swallows a persistent SQLITE_BUSY without aborting the turn", async () => {
    // GIVEN every finalize attempt loses the race (lock held past every retry)
    updateContentFailuresRemaining = Number.POSITIVE_INFINITY;

    // WHEN message_complete drains, it must resolve rather than throw — a thrown
    // SQLITE_BUSY here is on dispatchAgentEvent's re-throw allowlist and would
    // kill the turn.
    await expect(
      handleMessageComplete(state, createMockDeps(), MESSAGE_COMPLETE_EVENT),
    ).resolves.toBeUndefined();

    // THEN the write was attempted (initial try + the retries) ...
    expect(finalizeMessageContentMock.mock.calls.length).toBeGreaterThan(1);
    // ... no content landed ...
    expect(writtenContentById.has("assistant-row")).toBe(false);
    // ... and the seq was NOT advanced past content that never became durable.
    expect(getConversationPersistedSeq(CONVERSATION_ID)).toBeNull();
  });
});

const capturedStringSchema = z.string();

interface AddMessageCall {
  id: string;
  conversationId: string;
  role: string;
  content: string;
  metadata?: Record<string, unknown>;
}
const addMessageCalls: AddMessageCall[] = [];
const persistedRows: Array<{
  id: string;
  conversationId: string;
  role: string;
  content: string;
  createdAt: number;
  metadata: string | null;
}> = [];

const setLastNotifiedInferenceProfile = mock(
  (_conversationId: string, _profileKey: string) => {},
);

mock.module("../persistence/conversation-crud.js", () => ({
  setLastNotifiedInferenceProfile,
  setConversationProcessingStartedAt: () => {},
  isConversationProcessing: () => false,
  addMessage: (
    conversationId: string,
    role: string,
    content: string,
    options?: { metadata?: Record<string, unknown> },
  ) => {
    const metadata = options?.metadata;
    const id = `mock-msg-${addMessageCalls.length + 1}`;
    addMessageCalls.push({ id, conversationId, role, content, metadata });
    persistedRows.push({
      id,
      conversationId,
      role,
      content,
      createdAt: Date.now(),
      metadata: metadata ? JSON.stringify(metadata) : null,
    });
    return { id };
  },
  getConversation: () => null,
  getMessageById: (messageId: string) =>
    persistedRows.find((row) => row.id === messageId) ?? null,
  getMessages: (conversationId: string) =>
    persistedRows.filter((row) => row.conversationId === conversationId),
  updateMessageMetadata: (
    messageId: string,
    updates: Record<string, unknown>,
  ) => {
    const row = persistedRows.find((candidate) => candidate.id === messageId);
    if (!row) {
      return;
    }
    const existing =
      row.metadata && typeof row.metadata === "string"
        ? jsonObjectSchema.parse(JSON.parse(row.metadata))
        : {};
    row.metadata = JSON.stringify({ ...existing, ...updates });
  },
  updateMessageContent: (messageId: string, content: string) => {
    // Mirror updateContent into the same capture array so existing
    // `lastAssistantPersisted()` assertions continue to find the row that
    // was reserved at `llm_call_started` time.
    const row = persistedRows.find((candidate) => candidate.id === messageId);
    if (row) {
      row.content = content;
    }
    const call = addMessageCalls.find((c) => c.id === messageId);
    if (call) {
      call.content = content;
    }
  },
  markMessageContentInflight: () => {},
  finalizeMessageContent: (messageId: string, content: string) => {
    finalizeMessageContentMock(messageId, content);
    // The finalize seam writes through `finalizeMessageContent`; mirror it
    // into the same captures as `updateMessageContent`.
    const row = persistedRows.find((candidate) => candidate.id === messageId);
    if (row) {
      row.content = content;
    }
    const call = addMessageCalls.find((c) => c.id === messageId);
    if (call) {
      call.content = content;
    }
  },
  // The handler treats provenance as a flat spread; returning {} keeps the
  // metadata snapshot focused on the fields under test.
  // Mirrors the real mapping so provenance assertions observe what production
  // stamps rather than a placeholder.
  provenanceFromTrustContext: (ctx?: { trustClass?: string }) =>
    ctx ? { provenanceTrustClass: ctx.trustClass } : {},
  reserveMessage: mock(
    async (
      conversationId: string,
      role: string,
      metadata?: Record<string, unknown>,
    ) => {
      // B3: production code creates the assistant row at `llm_call_started`
      // via `reserveMessage`, stamping channel metadata at reserve time.
      // Mirror that into the addMessage capture array so existing
      // `lastAssistantPersisted()` assertions keep working.
      const id = `mock-msg-${addMessageCalls.length + 1}-reserve`;
      addMessageCalls.push({
        id,
        conversationId,
        role,
        content: "",
        metadata,
      });
      persistedRows.push({
        id,
        conversationId,
        role,
        content: "",
        createdAt: Date.now(),
        metadata: metadata ? JSON.stringify(metadata) : null,
      });
      return { id };
    },
  ),
  recordConversationPersistedSeq: (id: string, seq: number) => {
    if (!Number.isFinite(seq) || seq <= 0) {
      return;
    }
    const prev = persistedSeqByConversation.get(id);
    if (prev == null || prev < seq) {
      persistedSeqByConversation.set(id, seq);
    }
  },
  getConversationPersistedSeq: (id: string) =>
    persistedSeqByConversation.get(id) ?? null,
}));
mock.module("../persistence/conversation-disk-view.js", () => ({
  syncMessageToDisk: () => {},
}));
mock.module("../persistence/llm-request-log-store.js", () => ({
  recordRequestLog: () => {},
  backfillMessageIdOnLogs: () => {},
}));
mock.module("../plugins/defaults/memory/memory-recall-log-store.js", () => ({
  backfillMemoryRecallLogMessageId: () => {},
}));
mock.module("../plugins/defaults/memory/v2/activation-log-store.js", () => ({
  backfillMemoryV2ActivationMessageId: () => {},
}));

const recordedOutboundPosts: Array<Record<string, string>> = [];
mock.module("../persistence/delivery-crud.js", () => ({
  recordOutboundPost: (post: Record<string, string>) => {
    recordedOutboundPosts.push(post);
  },
}));

let nextDeliveryTs: string | null = null;
mock.module("../runtime/gateway-client.js", () => ({
  deliverChannelReply: async () => ({
    ok: true,
    ...(nextDeliveryTs ? { ts: nextDeliveryTs } : {}),
  }),
}));

mock.module("../persistence/attachments-store.js", () => ({
  getAttachmentMetadataForMessage: () => [],
}));

function makeDeps(
  conversationId: string,
  overrides: {
    assistantMessageChannel?: "slack" | "cadet" | "telegram" | "discord";
    requesterChatId?: string;
    requesterTimezoneLabel?: string;
    clientTimezone?: string;
    sourceThreadId?: string;
    /** Turn-local trust; when set, the live slot below diverges from it. */
    currentTurnTrustContext?: TrustContext;
  } = {},
): EventHandlerDeps {
  const assistantMessageChannel = overrides.assistantMessageChannel ?? "slack";
  return {
    ctx: asConversation({
      conversationId,
      provider: createMockProvider([textResponse("")], "anthropic").provider,
      currentTurnSurfaces: [],
      currentTurnTrustContext: overrides.currentTurnTrustContext,
      trustContext: {
        sourceChannel: assistantMessageChannel,
        trustClass: "guardian",
        requesterChatId: overrides.requesterChatId,
        requesterTimezoneLabel: overrides.requesterTimezoneLabel,
        sourceThreadId: overrides.sourceThreadId,
      },
      clientTimezone: overrides.clientTimezone,
    }),
    onEvent: (_msg: AssistantEvent) => {},
    reqId: "test-req-id",
    isFirstMessage: false,
    shouldGenerateTitle: false,
    rlog: pino({ enabled: false }),
    turnChannelContext: {
      userMessageChannel: assistantMessageChannel,
      assistantMessageChannel,
    },
    turnInterfaceContext: {
      userMessageInterface:
        assistantMessageChannel === "cadet" ? "macos" : assistantMessageChannel,
      assistantMessageInterface:
        assistantMessageChannel === "cadet" ? "macos" : assistantMessageChannel,
    },
    applyCompaction: async () => {},
  };
}

function makeMessageCompleteEvent(
  text: string,
): Extract<AgentEvent, { type: "message_complete" }> {
  return {
    type: "message_complete",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
    },
  };
}

/** Find the most recently persisted assistant-role message in the capture log. */
function lastAssistantPersisted(): AddMessageCall {
  for (let i = addMessageCalls.length - 1; i >= 0; i--) {
    if (addMessageCalls[i].role === "assistant") {
      return addMessageCalls[i];
    }
  }
  throw new Error("No assistant message was persisted via addMessage");
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("outbound assistant Slack metadata persistence", () => {
  let state: EventHandlerState;

  beforeEach(() => {
    updateContentFailuresRemaining = 0;
    addMessageCalls.length = 0;
    persistedRows.length = 0;
    setConfig("ui", {});
    nextDeliveryTs = null;
    recordedOutboundPosts.length = 0;
    state = createEventHandlerState();
    state.turnStartedAt = 1_700_000_000_000;
  });

  afterEach(() => {
    updateContentFailuresRemaining = 0;
    addMessageCalls.length = 0;
    persistedRows.length = 0;
    nextDeliveryTs = null;
  });

  test("stamps the neutral envelope with the turn's inbound thread id", async () => {
    const conversationId = "conv-slack-threaded";
    const channelId = "C123CHANNEL";

    // The turn arrived in a thread: its inbound thread ts is captured on the
    // trust context (`sourceThreadId`) at ingress, and the reply is stamped
    // from that turn-local value. A Slack reply row writes the same neutral
    // envelope every channel writes; Slack's own fields ride its passthrough.
    const deps = makeDeps(conversationId, {
      assistantMessageChannel: "slack",
      requesterChatId: channelId,
      sourceThreadId: "1234.5678",
    });
    await handleLlmCallStarted(state, deps);
    await handleMessageComplete(state, deps, makeMessageCompleteEvent("hi"));

    const persisted = lastAssistantPersisted();
    expect(persisted.metadata?.slackMeta).toBeUndefined();
    const providerMetaRaw = persisted.metadata?.providerMeta;
    expect(typeof providerMetaRaw).toBe("string");

    const providerMeta = jsonObjectSchema.parse(
      JSON.parse(capturedStringSchema.parse(providerMetaRaw)),
    );
    expect(providerMeta.source).toBe("slack");
    expect(providerMeta.eventKind).toBe("message");
    expect(providerMeta.conversationExternalId).toBe(channelId);
    expect(providerMeta.threadId).toBe("1234.5678");

    // Persistence runs BEFORE the Slack adapter posts the message, so the
    // authoritative ts (the envelope's `messageId`) is not yet known at this
    // layer. The post-send reconciliation in `deliverReplyViaCallback` fills
    // it once the gateway returns the Slack-assigned ts (covered by
    // `channel-reply-delivery.test.ts`). Until then the row has no Slack
    // view, so a Slack reader gets a clear null rather than a half row.
    expect(providerMeta.messageId).toBeUndefined();
    expect(
      readSlackMetadataFromMessageMetadata(JSON.stringify(persisted.metadata)),
    ).toBeNull();
  });

  test("stamps assistant Slack rows with effective timestamp timezone and no speaker suffix", async () => {
    setConfig("ui", { userTimezone: "America/Denver" });
    state.turnStartedAt = Date.parse("2026-03-05T03:38:00Z");
    const conversationId = "conv-slack-timezone";
    const channelId = "C999TIMEZONE";

    const deps = makeDeps(conversationId, {
      assistantMessageChannel: "slack",
      requesterChatId: channelId,
      requesterTimezoneLabel: "ET",
      clientTimezone: "America/Los_Angeles",
    });
    await handleLlmCallStarted(state, deps);
    await handleMessageComplete(
      state,
      deps,
      makeMessageCompleteEvent("timezone-aware reply"),
    );

    const persisted = lastAssistantPersisted();
    const providerMeta = jsonObjectSchema.parse(
      JSON.parse(capturedStringSchema.parse(persisted.metadata?.providerMeta)),
    );
    expect(providerMeta.timestampTimezone).toBe("America/Denver");
    expect(providerMeta.timestampTimezoneLabel).toBe("MT");
    expect(providerMeta.speakerTimezoneLabel).toBeUndefined();
  });

  test("falls back to the turn client timezone when no configured user timezone is set", async () => {
    const conversationId = "conv-slack-client-timezone";
    const channelId = "C999CLIENTTZ";

    const deps = makeDeps(conversationId, {
      assistantMessageChannel: "slack",
      requesterChatId: channelId,
      clientTimezone: "America/Los_Angeles",
    });
    await handleLlmCallStarted(state, deps);
    await handleMessageComplete(
      state,
      deps,
      makeMessageCompleteEvent("client timezone reply"),
    );

    const persisted = lastAssistantPersisted();
    const providerMeta = jsonObjectSchema.parse(
      JSON.parse(capturedStringSchema.parse(persisted.metadata?.providerMeta)),
    );
    expect(providerMeta.timestampTimezone).toBe("America/Los_Angeles");
    expect(providerMeta.timestampTimezoneLabel).toBe("PT");
  });

  test("post-send reconciliation gives the row its Slack view, timezone fields intact", async () => {
    setConfig("ui", { userTimezone: "America/Denver" });
    const conversationId = "conv-slack-reconcile-timezone";
    const channelId = "C999RECONCILE";

    const deps = makeDeps(conversationId, {
      assistantMessageChannel: "slack",
      requesterChatId: channelId,
      requesterTimezoneLabel: "ET",
    });
    await handleLlmCallStarted(state, deps);
    await handleMessageComplete(
      state,
      deps,
      makeMessageCompleteEvent("delivery reconciliation reply"),
    );

    const persisted = lastAssistantPersisted();
    expect(
      readSlackMetadataFromMessageMetadata(JSON.stringify(persisted.metadata)),
    ).toBeNull();

    nextDeliveryTs = "1772678280.000200";
    await deliverReplyViaCallback(
      conversationId,
      channelId,
      "http://gateway/deliver/slack",
      "assistant-1",
      { messageId: persisted.id },
    );

    const row = persistedRows.find(
      (candidate) => candidate.id === persisted.id,
    );
    expect(typeof row?.metadata).toBe("string");
    // The Slack renderers read the reconciled row through its Slack view.
    const view = readSlackMetadataFromMessageMetadata(row!.metadata!);
    expect(view).not.toBeNull();
    expect(view!.channelId).toBe(channelId);
    expect(view!.channelTs).toBe("1772678280.000200");
    expect(view!.timestampTimezone).toBe("America/Denver");
    expect(view!.timestampTimezoneLabel).toBe("MT");
    expect(view!.speakerTimezoneLabel).toBeUndefined();
    // And the post is in the outbound index, exactly as any channel's is.
    expect(recordedOutboundPosts).toContainEqual({
      sourceChannel: "slack",
      externalChatId: channelId,
      providerMessageId: "1772678280.000200",
      messageId: persisted.id,
      conversationId,
    });
  });

  test("stamps no threadId for top-level Slack replies", async () => {
    const conversationId = "conv-slack-toplevel";
    const channelId = "C456NOTHREAD";
    // The turn arrived at the channel root: no `sourceThreadId` on the trust
    // context, so the reply targets the channel root, not a thread.

    const deps = makeDeps(conversationId, {
      assistantMessageChannel: "slack",
      requesterChatId: channelId,
    });
    await handleLlmCallStarted(state, deps);
    await handleMessageComplete(state, deps, makeMessageCompleteEvent("hello"));

    const persisted = lastAssistantPersisted();
    const providerMeta = jsonObjectSchema.parse(
      JSON.parse(capturedStringSchema.parse(persisted.metadata?.providerMeta)),
    );
    expect(providerMeta.source).toBe("slack");
    expect(providerMeta.eventKind).toBe("message");
    expect(providerMeta.conversationExternalId).toBe(channelId);
    expect(providerMeta.threadId).toBeUndefined();
    expect(providerMeta.messageId).toBeUndefined();
  });

  test("envelope resolves from the turn's actor when the slot has moved", async () => {
    // Provenance class and Slack routing must come from ONE actor: the turn's.
    // A queued Slack turn runs while the guardian has since written the live
    // slot; the assistant row must carry the sender's class AND the sender's
    // channel/thread, not a mixed envelope.
    const conversationId = "conv-slack-moved-slot";
    const deps = makeDeps(conversationId, {
      assistantMessageChannel: "slack",
      // Live slot: the guardian, on a different chat, no thread.
      requesterChatId: "C-GUARDIAN",
      currentTurnTrustContext: {
        sourceChannel: "slack",
        trustClass: "trusted_contact",
        requesterChatId: "C-CONTACT",
        sourceThreadId: "1723300000.000100",
      },
    });
    await handleLlmCallStarted(state, deps);
    await handleMessageComplete(
      state,
      deps,
      makeMessageCompleteEvent("reply to the contact"),
    );

    const persisted = lastAssistantPersisted();
    expect(persisted.metadata?.provenanceTrustClass).toBe("trusted_contact");
    const providerMeta = jsonObjectSchema.parse(
      JSON.parse(capturedStringSchema.parse(persisted.metadata?.providerMeta)),
    );
    expect(providerMeta.conversationExternalId).toBe("C-CONTACT");
    expect(providerMeta.threadId).toBe("1723300000.000100");
  });

  test("ignores a non-ts sourceThreadId", async () => {
    const conversationId = "conv-slack-bad-thread";
    const channelId = "C789BAD";
    // A malformed thread id must not be stamped as a thread (isSlackTs guard).
    const deps = makeDeps(conversationId, {
      assistantMessageChannel: "slack",
      requesterChatId: channelId,
      sourceThreadId: "not-a-ts",
    });
    await handleLlmCallStarted(state, deps);
    await handleMessageComplete(
      state,
      deps,
      makeMessageCompleteEvent("root reply"),
    );

    const persisted = lastAssistantPersisted();
    const providerMeta = jsonObjectSchema.parse(
      JSON.parse(capturedStringSchema.parse(persisted.metadata?.providerMeta)),
    );
    expect(providerMeta.threadId).toBeUndefined();
  });

  test("does NOT stamp slackMeta on non-Slack outbound assistant messages", async () => {
    const conversationId = "conv-cadet";
    const deps = makeDeps(conversationId, {
      assistantMessageChannel: "cadet",
    });
    await handleLlmCallStarted(state, deps);
    await handleMessageComplete(
      state,
      deps,
      makeMessageCompleteEvent("cadet reply"),
    );

    const persisted = lastAssistantPersisted();
    expect(persisted.metadata).toBeDefined();
    // Non-Slack channels must leave the existing metadata shape untouched,
    // and a cadet turn is not a provider message, so it gets no neutral
    // envelope either.
    expect(persisted.metadata?.slackMeta).toBeUndefined();
    expect(persisted.metadata?.providerMeta).toBeUndefined();
  });

  test("stamps a partial neutral envelope on non-Slack channel replies", async () => {
    const conversationId = "conv-discord-stamp";
    const deps = makeDeps(conversationId, {
      assistantMessageChannel: "discord",
      requesterChatId: "9990001112223334445",
    });
    await handleLlmCallStarted(state, deps);
    await handleMessageComplete(
      state,
      deps,
      makeMessageCompleteEvent("discord reply"),
    );

    const persisted = lastAssistantPersisted();
    const providerMetaRaw = persisted.metadata?.providerMeta;
    expect(typeof providerMetaRaw).toBe("string");
    const providerMeta = jsonObjectSchema.parse(
      JSON.parse(capturedStringSchema.parse(providerMetaRaw)),
    );
    expect(providerMeta.source).toBe("discord");
    expect(providerMeta.conversationExternalId).toBe("9990001112223334445");
    expect(providerMeta.eventKind).toBe("message");
    // Persistence runs BEFORE the transport posts the message, so the
    // provider-assigned id is not yet known; the post-send reconciliation in
    // `deliverReplyViaCallback` fills `messageId` once the transport returns
    // it. `threadId` is never stamped: a value there asserts a thread exists.
    expect(providerMeta.messageId).toBeUndefined();
    expect(providerMeta.threadId).toBeUndefined();
    expect(persisted.metadata?.slackMeta).toBeUndefined();
  });

  test("post-send reconciliation patches messageId into the neutral envelope", async () => {
    const conversationId = "conv-discord-reconcile";
    const chatId = "9990001112223334445";
    const deps = makeDeps(conversationId, {
      assistantMessageChannel: "discord",
      requesterChatId: chatId,
    });
    await handleLlmCallStarted(state, deps);
    await handleMessageComplete(
      state,
      deps,
      makeMessageCompleteEvent("discord reconciliation reply"),
    );

    const persisted = lastAssistantPersisted();
    nextDeliveryTs = "1234567890123456789";
    await deliverReplyViaCallback(
      conversationId,
      chatId,
      "http://gateway/deliver/discord",
      "assistant-1",
      { messageId: persisted.id },
    );

    const row = persistedRows.find(
      (candidate) => candidate.id === persisted.id,
    );
    expect(typeof row?.metadata).toBe("string");
    const envelope = jsonObjectSchema.parse(JSON.parse(row!.metadata!));
    const reconciled = jsonObjectSchema.parse(
      JSON.parse(capturedStringSchema.parse(envelope.providerMeta)),
    );
    expect(reconciled.messageId).toBe("1234567890123456789");
    expect(reconciled.source).toBe("discord");
    expect(reconciled.conversationExternalId).toBe(chatId);

    // A later report with a NEW id is another post of the same reply (a
    // split at a tool boundary): it lands in additionalMessageIds and the
    // first id keeps naming the row.
    nextDeliveryTs = "8888888888888888888";
    await deliverReplyViaCallback(
      conversationId,
      chatId,
      "http://gateway/deliver/discord",
      "assistant-1",
      { messageId: persisted.id },
    );
    const rowAfter = persistedRows.find(
      (candidate) => candidate.id === persisted.id,
    );
    const metaAfter = jsonObjectSchema.parse(
      JSON.parse(
        capturedStringSchema.parse(
          JSON.parse(rowAfter!.metadata!).providerMeta,
        ),
      ),
    );
    expect(metaAfter.messageId).toBe("1234567890123456789");
    expect(metaAfter.additionalMessageIds).toEqual(["8888888888888888888"]);
    // Both ids also land in the channel_outbound_posts resolution index,
    // written by the same reconciliation so envelope and index cannot drift.
    expect(recordedOutboundPosts.map((post) => post.providerMessageId)).toEqual(
      ["1234567890123456789", "8888888888888888888"],
    );
    expect(recordedOutboundPosts[0].messageId).toBe(persisted.id);

    // A redelivery reporting an already-recorded id changes nothing.
    nextDeliveryTs = "8888888888888888888";
    await deliverReplyViaCallback(
      conversationId,
      chatId,
      "http://gateway/deliver/discord",
      "assistant-1",
      { messageId: persisted.id },
    );
    const rowRedelivered = persistedRows.find(
      (candidate) => candidate.id === persisted.id,
    );
    const metaRedelivered = jsonObjectSchema.parse(
      JSON.parse(
        capturedStringSchema.parse(
          JSON.parse(rowRedelivered!.metadata!).providerMeta,
        ),
      ),
    );
    expect(metaRedelivered.additionalMessageIds).toEqual([
      "8888888888888888888",
    ]);
  });
});

const CONV = "conv-redact-test";

function makeRedactionDeps(): EventHandlerDeps {
  return {
    ctx: asConversation({
      conversationId: CONV,
      provider: createMockProvider([textResponse("")], "anthropic").provider,
      currentTurnSurfaces: [],
      trustContext: {
        sourceChannel: "cadet",
        trustClass: "guardian",
      },
    }),
    onEvent: () => {},
    reqId: "test-req",
    isFirstMessage: false,
    shouldGenerateTitle: false,
    rlog: pino({ enabled: false }),
    turnChannelContext: {
      userMessageChannel: "cadet",
      assistantMessageChannel: "cadet",
    },
    turnInterfaceContext: {
      userMessageInterface: "macos",
      assistantMessageInterface: "macos",
    },
    applyCompaction: async () => {},
  };
}

function persistedBlocks(content: string) {
  return contentBlockArraySchema.parse(JSON.parse(content));
}

function persistedToolResult(content: string) {
  const block = persistedBlocks(content)[0];
  if (block?.type !== "tool_result" || typeof block.content !== "string") {
    throw new Error("Expected a text tool result");
  }
  return block.content;
}

function lastPersisted(role: "assistant" | "user"): AddMessageCall {
  for (let i = addMessageCalls.length - 1; i >= 0; i--) {
    if (addMessageCalls[i].role === role) {
      return addMessageCalls[i];
    }
  }
  throw new Error(`No ${role} message was persisted`);
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("persistence-layer secret redaction", () => {
  let state: EventHandlerState;

  beforeEach(() => {
    updateContentFailuresRemaining = 0;
    addMessageCalls.length = 0;
    persistedRows.length = 0;
    state = createEventHandlerState();
    state.turnStartedAt = 1_700_000_000_000;
  });

  afterEach(() => {
    addMessageCalls.length = 0;
    persistedRows.length = 0;
  });

  // ── Tool result content ──────────────────────────────────────────────────

  test("redacts Anthropic API key in tool result content before persistence", async () => {
    // Pattern requires 80+ chars after "sk-ant-"
    const secret =
      "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz" +
      "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    state.pendingToolResults.set("tool-use-1", {
      content: `Here is the key: ${secret}`,
      isError: false,
    });

    await handleLlmCallStarted(state, makeRedactionDeps());
    await handleMessageComplete(
      state,
      makeRedactionDeps(),
      makeMessageCompleteEvent("done"),
    );

    const persisted = lastPersisted("user");
    const result = persistedToolResult(persisted.content);
    expect(result).not.toContain("sk-ant-api03-");
    expect(result).toContain("<redacted");
  });

  test("redacts GitHub PAT in tool result content before persistence", async () => {
    // Pattern requires 36+ chars after "ghp_"
    const secret = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmn";
    state.pendingToolResults.set("tool-use-2", {
      content: `token=${secret}`,
      isError: false,
    });

    await handleLlmCallStarted(state, makeRedactionDeps());
    await handleMessageComplete(
      state,
      makeRedactionDeps(),
      makeMessageCompleteEvent("done"),
    );

    const persisted = lastPersisted("user");
    const result = persistedToolResult(persisted.content);
    expect(result).not.toContain("ghp_");
    expect(result).toContain("<redacted");
  });

  test("does not redact non-secret content (UUID, hex hash) in tool result", async () => {
    const safe =
      "id=550e8400-e29b-41d4-a716-446655440000 sha=a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    state.pendingToolResults.set("tool-use-3", {
      content: safe,
      isError: false,
    });

    await handleLlmCallStarted(state, makeRedactionDeps());
    await handleMessageComplete(
      state,
      makeRedactionDeps(),
      makeMessageCompleteEvent("done"),
    );

    const persisted = lastPersisted("user");
    const result = persistedToolResult(persisted.content);
    expect(result).toBe(safe);
  });

  test("live model state (pendingToolResults) is not modified by persistence redaction", async () => {
    const secret =
      "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz" +
      "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const originalContent = `key=${secret}`;
    state.pendingToolResults.set("tool-use-4", {
      content: originalContent,
      isError: false,
    });

    // Capture the content before handleMessageComplete clears pendingToolResults
    const contentSnapshot = state.pendingToolResults.get("tool-use-4")!.content;

    await handleLlmCallStarted(state, makeRedactionDeps());
    await handleMessageComplete(
      state,
      makeRedactionDeps(),
      makeMessageCompleteEvent("done"),
    );

    // The snapshot taken from live state before the call must be unmodified
    expect(contentSnapshot).toBe(originalContent);
    expect(contentSnapshot).toContain("sk-ant-api03-");
  });

  // ── Assistant message text ───────────────────────────────────────────────

  test("redacts known-pattern secret quoted in assistant text before persistence", async () => {
    const secret =
      "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz" +
      "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const text = `Your API key is \`${secret}\`. Keep it safe.`;

    await handleLlmCallStarted(state, makeRedactionDeps());
    await handleMessageComplete(
      state,
      makeRedactionDeps(),
      makeMessageCompleteEvent(text),
    );

    const persisted = lastPersisted("assistant");
    const blocks = persistedBlocks(persisted.content);
    const textBlock = blocks.find((b) => b.type === "text");
    expect(textBlock?.text).not.toContain("sk-ant-api03-");
    expect(textBlock?.text).toContain("<redacted");
  });

  test("redacts OpenAI Project Key quoted in assistant text before persistence", async () => {
    // Pattern requires 40+ chars after "sk-proj-"
    const secret = "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrst";
    const text = `I found this key in the config: ${secret}`;

    await handleLlmCallStarted(state, makeRedactionDeps());
    await handleMessageComplete(
      state,
      makeRedactionDeps(),
      makeMessageCompleteEvent(text),
    );

    const persisted = lastPersisted("assistant");
    const blocks = persistedBlocks(persisted.content);
    const textBlock = blocks.find((b) => b.type === "text");
    expect(textBlock?.text).not.toContain("sk-proj-");
    expect(textBlock?.text).toContain("<redacted");
  });

  test("does not redact non-secret text in assistant message", async () => {
    const safe = "Here is the file list: index.ts, util.ts, main.ts";

    await handleLlmCallStarted(state, makeRedactionDeps());
    await handleMessageComplete(
      state,
      makeRedactionDeps(),
      makeMessageCompleteEvent(safe),
    );

    const persisted = lastPersisted("assistant");
    const blocks = persistedBlocks(persisted.content);
    const textBlock = blocks.find((b) => b.type === "text");
    expect(textBlock?.text).toBe(safe);
  });

  test("does not redact random-looking strings that lack known prefixes", async () => {
    // High-entropy but no known credential prefix — should NOT be redacted
    const text = "checksum: 8f14e45fceea167a5a36dedd4bea2543";

    await handleLlmCallStarted(state, makeRedactionDeps());
    await handleMessageComplete(
      state,
      makeRedactionDeps(),
      makeMessageCompleteEvent(text),
    );

    const persisted = lastPersisted("assistant");
    const blocks = persistedBlocks(persisted.content);
    const textBlock = blocks.find((b) => b.type === "text");
    expect(textBlock?.text).toBe(text);
  });
});

describe("thinking timing persistence", () => {
  let state: EventHandlerState;

  beforeEach(() => {
    updateContentFailuresRemaining = 0;
    addMessageCalls.length = 0;
    persistedRows.length = 0;
    state = createEventHandlerState();
    state.turnStartedAt = 1_700_000_000_000;
  });

  afterEach(() => {
    addMessageCalls.length = 0;
    persistedRows.length = 0;
  });

  function makeThinkingCompleteEvent(): Extract<
    AgentEvent,
    { type: "message_complete" }
  > {
    return {
      type: "message_complete",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "let me reason", signature: "sig" },
          { type: "text", text: "the answer" },
        ],
      },
    };
  }

  test("stamps per-block thinking timing onto the persisted thinking block", async () => {
    // GIVEN a turn whose row was reserved at llm_call_started
    await handleLlmCallStarted(state, makeRedactionDeps());

    // AND streaming then captured timing for one thinking block (startedAt when
    // it opened, completedAt at its last reasoning delta). The reserve resets
    // the accumulator, so deltas — and thus the timing — land after it.
    state.currentThinkingTimestamps = [{ startedAt: 1000, completedAt: 1750 }];

    // WHEN the message completes and content is persisted
    await handleMessageComplete(
      state,
      makeRedactionDeps(),
      makeThinkingCompleteEvent(),
    );

    // THEN the persisted thinking block carries the internal `_`-prefixed
    // timing so a history reload can surface the duration + "Started at" hover
    const persisted = lastPersisted("assistant");
    const blocks = persistedBlocks(persisted.content);
    const thinkingBlock = blocks.find((b) => b.type === "thinking");
    expect(thinkingBlock?._startedAt).toBe(1000);
    expect(thinkingBlock?._completedAt).toBe(1750);
  });

  test("persists no thinking timing when none was captured this turn", async () => {
    // GIVEN a turn that produced a thinking block but captured no timing
    // (thinking streaming disabled, so the timing list stays empty)
    expect(state.currentThinkingTimestamps).toEqual([]);

    // WHEN the message completes and content is persisted
    await handleLlmCallStarted(state, makeRedactionDeps());
    await handleMessageComplete(
      state,
      makeRedactionDeps(),
      makeThinkingCompleteEvent(),
    );

    // THEN the thinking block is persisted without timing, so the client hides
    // the duration exactly as a tool call with no timing
    const persisted = lastPersisted("assistant");
    const blocks = persistedBlocks(persisted.content);
    const thinkingBlock = blocks.find((b) => b.type === "thinking");
    expect(thinkingBlock).toBeDefined();
    expect(thinkingBlock?._startedAt).toBeUndefined();
    expect(thinkingBlock?._completedAt).toBeUndefined();
  });
});

describe("Streaming tool previews", () => {
  beforeAll(() => {
    mock.module("../persistence/conversation-crud.js", () => ({
      setConversationProcessingStartedAt: () => {},
      isConversationProcessing: () => false,
      getConversation: () => null,
      getMessageById: () => null,
      updateMessageContent: updateMessageContentMock,
      markMessageContentInflight: () => {},
      finalizeMessageContent: updateMessageContentMock,
      provenanceFromTrustContext: () => ({}),
      reserveMessage: reserveMessageMock,
    }));
  });

  // Reserve returns a role-distinct id so tests can tell the grouped tool-result
  // `user` row apart from the assistant row, and assert it is reserved exactly
  // once per batch. `updateMessageContent` is a spy so tests can inspect the
  // content written into the row on each arrival.
  // Widen the reservation window so concurrent tool-result handlers provably
  // overlap before the first `reserveMessage` resolves; defaults to no delay.
  let reserveMessageDelayMs = 0;
  const reserveMessageMock = mock(
    async (_conversationId: string, role: string) => {
      if (reserveMessageDelayMs > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, reserveMessageDelayMs),
        );
      }
      return { id: role === "user" ? "tool-result-row" : "assistant-row" };
    },
  );
  const updateMessageContentMock = mock((_id: string, _content: string) => {});

  type CapturedEvent = AssistantEvent & { seq?: number };

  function stampTestEvent(message: CapturedEvent): void {
    const envelope: AssistantEventEnvelope = {
      id: crypto.randomUUID(),
      emittedAt: new Date().toISOString(),
      message,
      conversationId:
        "conversationId" in message &&
        typeof message.conversationId === "string"
          ? message.conversationId
          : undefined,
    };
    stampAndBuffer(envelope);
    if (envelope.seq !== undefined) {
      message.seq = envelope.seq;
    }
  }

  function createMockDeps({
    ctx,
    ...overrides
  }: Omit<Partial<EventHandlerDeps>, "ctx"> & {
    ctx?: Partial<EventHandlerDeps["ctx"]>;
  } = {}): EventHandlerDeps {
    const emittedEvents: AssistantEvent[] = [];
    const emittedActivityStates: Array<{
      phase: string;
      reason: string;
      anchor?: string;
      requestId?: string;
      statusText?: string;
    }> = [];

    return {
      ctx: asConversation({
        conversationId: "test-session-id",
        provider: {
          name: "anthropic",
          async sendMessage() {
            throw new Error("Unexpected provider call");
          },
        },
        streamThinking: false,
        emitActivityState: (
          phase: string,
          reason: string,
          options?: {
            anchor?: string;
            requestId?: string;
            statusText?: string;
          },
        ) => {
          emittedActivityStates.push({
            phase,
            reason,
            anchor: options?.anchor,
            requestId: options?.requestId,
            statusText: options?.statusText,
          });
        },
        markWorkspaceTopLevelDirty: () => {},
        currentTurnSurfaces: [],
        ...ctx,
      }),
      onEvent: (msg: AssistantEvent) => {
        emittedEvents.push(msg);
      },
      reqId: "test-req-id",
      isFirstMessage: false,
      shouldGenerateTitle: false,
      rlog: pino({ enabled: false }),
      applyCompaction: async () => {},
      turnChannelContext: {
        userMessageChannel: "cadet",
        assistantMessageChannel: "cadet",
      },
      turnInterfaceContext: {
        userMessageInterface: "macos",
        assistantMessageInterface: "macos",
      },
      ...overrides,
    };
  }

  /** Collect events by wrapping onEvent. */
  function createEventCollector(): {
    events: CapturedEvent[];
    activityStates: Array<{
      phase: string;
      reason: string;
      anchor?: string;
      requestId?: string;
      statusText?: string;
    }>;
    onEvent: (msg: AssistantEvent) => void;
    emitActivityState: (
      phase: string,
      reason: string,
      options?: { anchor?: string; requestId?: string; statusText?: string },
    ) => void;
  } {
    const events: CapturedEvent[] = [];
    const activityStates: Array<{
      phase: string;
      reason: string;
      anchor?: string;
      requestId?: string;
      statusText?: string;
    }> = [];
    return {
      events,
      activityStates,
      onEvent: (msg: AssistantEvent) => events.push(msg),
      emitActivityState: (phase, reason, options) =>
        activityStates.push({
          phase,
          reason,
          anchor: options?.anchor,
          requestId: options?.requestId,
          statusText: options?.statusText,
        }),
    };
  }

  // ── Tests ─────────────────────────────────────────────────────────────────────

  describe("tool preview lifecycle", () => {
    let state: EventHandlerState;

    beforeEach(() => {
      state = createEventHandlerState();
    });

    describe("handleToolUsePreviewStart", () => {
      test("emits tool_use_preview_start message", () => {
        const collector = createEventCollector();
        const deps = createMockDeps({
          onEvent: collector.onEvent,
          ctx: {
            ...createMockDeps().ctx,
            emitActivityState: collector.emitActivityState,
          },
        });

        handleToolUsePreviewStart(state, deps, {
          type: "tool_use_preview_start",
          toolUseId: "toolu_abc123",
          toolName: "bash",
        });

        expect(collector.events).toHaveLength(1);
        const emitted = collector.events[0];
        expect(emitted.type).toBe("tool_use_preview_start");
        expect(emitted).toHaveProperty("toolUseId", "toolu_abc123");
        expect(emitted).toHaveProperty("toolName", "bash");
        expect(emitted).toHaveProperty("conversationId", "test-session-id");
      });

      test("stamps previewStartedAt on the event and stores it in state", () => {
        const collector = createEventCollector();
        const deps = createMockDeps({
          onEvent: collector.onEvent,
          ctx: {
            ...createMockDeps().ctx,
            emitActivityState: collector.emitActivityState,
          },
        });

        const before = Date.now();
        handleToolUsePreviewStart(state, deps, {
          type: "tool_use_preview_start",
          toolUseId: "toolu_preview_ts",
          toolName: "bash",
        });
        const after = Date.now();

        const emitted = collector.events.find(
          (event) => event.type === "tool_use_preview_start",
        )!;
        expect(typeof emitted.previewStartedAt).toBe("number");
        expect(emitted.previewStartedAt!).toBeGreaterThanOrEqual(before);
        expect(emitted.previewStartedAt!).toBeLessThanOrEqual(after);
        // The same first-byte timestamp is retained in state so tool_use_start
        // can carry it through.
        expect(state.toolPreviewStartedAt.get("toolu_preview_ts")).toBe(
          emitted.previewStartedAt,
        );
      });

      test("handleToolUse carries the stored previewStartedAt onto tool_use_start", () => {
        const collector = createEventCollector();
        const deps = createMockDeps({
          onEvent: collector.onEvent,
          ctx: {
            ...createMockDeps().ctx,
            emitActivityState: collector.emitActivityState,
          },
        });

        // GIVEN a preview was recognized first
        handleToolUsePreviewStart(state, deps, {
          type: "tool_use_preview_start",
          toolUseId: "toolu_carry",
          toolName: "bash",
        });
        const previewStartedAt = state.toolPreviewStartedAt.get("toolu_carry");

        // WHEN the tool actually begins executing
        handleToolUse(state, deps, {
          type: "tool_use",
          id: "toolu_carry",
          name: "bash",
          input: { command: "ls" },
        });

        // THEN the tool_use_start event carries the first-byte anchor alongside
        // its own (later) execution startedAt
        const toolUseStart = collector.events.find(
          (e) => e.type === "tool_use_start",
        )!;
        expect(toolUseStart).toBeDefined();
        expect(toolUseStart.previewStartedAt).toBe(previewStartedAt);
        expect(typeof toolUseStart.startedAt).toBe("number");
        expect(toolUseStart.startedAt!).toBeGreaterThanOrEqual(
          previewStartedAt!,
        );
      });

      test("emits activity state with tool_running phase and preview_start reason", () => {
        const collector = createEventCollector();
        const deps = createMockDeps({
          onEvent: collector.onEvent,
          ctx: {
            ...createMockDeps().ctx,
            emitActivityState: collector.emitActivityState,
          },
        });

        handleToolUsePreviewStart(state, deps, {
          type: "tool_use_preview_start",
          toolUseId: "toolu_abc123",
          toolName: "web_search",
        });

        expect(collector.activityStates).toHaveLength(1);
        const activity = collector.activityStates[0];
        expect(activity.phase).toBe("tool_running");
        expect(activity.reason).toBe("preview_start");
        expect(activity.statusText).toMatch(/^Preparing/);
      });

      test("handleInputJsonDelta includes toolUseId for app tools", () => {
        const collector = createEventCollector();
        const deps = createMockDeps({ onEvent: collector.onEvent });

        handleInputJsonDelta(state, deps, {
          type: "input_json_delta",
          toolName: "app_create",
          toolUseId: "toolu_delta456",
          accumulatedJson: '{"command": "ls"}',
        });

        expect(collector.events).toHaveLength(1);
        const emitted = collector.events[0];
        expect(emitted.type).toBe("tool_input_delta");
        expect(emitted).toHaveProperty("toolUseId", "toolu_delta456");
        expect(emitted).toHaveProperty("toolName", "app_create");
        expect(emitted).toHaveProperty("content", '{"command": "ls"}');
        expect(emitted).toHaveProperty("conversationId", "test-session-id");
      });

      test("caps cumulative app preview payloads and stops forwarding growth", () => {
        const collector = createEventCollector();
        const deps = createMockDeps({ onEvent: collector.onEvent });
        const accumulatedJson = '{"code":"' + "x".repeat(300_000);

        handleInputJsonDelta(state, deps, {
          type: "input_json_delta",
          toolName: "app_create",
          toolUseId: "toolu_large_app",
          accumulatedJson,
        });
        handleInputJsonDelta(state, deps, {
          type: "input_json_delta",
          toolName: "app_create",
          toolUseId: "toolu_large_app",
          accumulatedJson: accumulatedJson + "more",
        });

        expect(collector.events).toHaveLength(1);
        const emitted = collector.events.find(
          (event) => event.type === "tool_input_delta",
        )!;
        expect(emitted.content).toBe(accumulatedJson.slice(0, 256_000));
      });

      test("a streaming ui_show visual announces its surface exactly once", () => {
        const collector = createEventCollector();
        const deps = createMockDeps({ onEvent: collector.onEvent });

        for (const accumulatedJson of [
          '{"surface_type": "vis',
          '{"surface_type": "visual", "data": {"html": "<sv',
          '{"surface_type": "visual", "data": {"html": "<svg viewBox=',
        ]) {
          handleInputJsonDelta(state, deps, {
            type: "input_json_delta",
            toolName: "ui_show",
            toolUseId: "toolu_visual",
            accumulatedJson,
          });
        }

        expect(collector.events).toHaveLength(1);
        const emitted = collector.events.find(
          (event) => event.type === "ui_surface_pending",
        )!;
        expect(emitted.type).toBe("ui_surface_pending");
        expect(emitted.surfaceType).toBe("visual");
        expect(emitted.toolUseId).toBe("toolu_visual");
        expect(emitted.conversationId).toBe("test-session-id");
      });

      test("a ui_show for any other surface type announces nothing", () => {
        const collector = createEventCollector();
        const deps = createMockDeps({ onEvent: collector.onEvent });

        handleInputJsonDelta(state, deps, {
          type: "input_json_delta",
          toolName: "ui_show",
          toolUseId: "toolu_card",
          accumulatedJson:
            '{"surface_type": "card", "data": {"title": "Deploy", "body": "' +
            "x".repeat(600) +
            '"}}',
        });

        expect(collector.events).toEqual([]);
      });

      test("a ui_show never streams its input to the client", () => {
        const collector = createEventCollector();
        const deps = createMockDeps({ onEvent: collector.onEvent });

        handleInputJsonDelta(state, deps, {
          type: "input_json_delta",
          toolName: "ui_show",
          toolUseId: "toolu_visual_input",
          accumulatedJson:
            '{"surface_type": "visual", "data": {"html": "<svg"}}',
        });

        expect(
          collector.events.some((e) => e.type === "tool_input_delta"),
        ).toBe(false);
      });

      test("handleToolResult includes toolUseId", async () => {
        const collector = createEventCollector();
        const deps = createMockDeps({
          onEvent: collector.onEvent,
          ctx: {
            ...createMockDeps().ctx,
            emitActivityState: collector.emitActivityState,
          },
        });

        // Pre-register the tool name mapping (normally done by handleToolUse)
        state.toolUseIdToName.set("toolu_result789", "bash");
        state.toolCallTimestamps.set("toolu_result789", {
          startedAt: Date.now(),
        });
        state.currentTurnToolUseIds.push("toolu_result789");

        await handleToolResult(state, deps, {
          type: "tool_result",
          toolUseId: "toolu_result789",
          content: "file1.txt\nfile2.txt",
          isError: false,
        });

        const toolResultEvent = collector.events.find(
          (e) => e.type === "tool_result",
        );
        expect(toolResultEvent).toBeDefined();
        expect(toolResultEvent).toHaveProperty("toolUseId", "toolu_result789");
        expect(toolResultEvent).toHaveProperty(
          "conversationId",
          "test-session-id",
        );
      });
    });

    // ── Event ordering ────────────────────────────────────────────────────────

    describe("persisted seq advances on tool_use_start", () => {
      beforeEach(() => {
        _resetStreamStateForTesting();
        persistedSeqByConversation.clear();
      });

      test("advances the conversation's persisted seq to the tool_use_start seq", () => {
        /**
         * The assistant row (including tool_use blocks) is persisted at
         * message_complete, which precedes tool events. handleToolUse emits a
         * seq-stamped tool_use_start afterward, so the persisted seq must catch
         * up to that event -- otherwise /messages would advertise a seq below an
         * event it already reflects.
         */
        // GIVEN an onEvent that stamps conversation-scoped events like the hub
        const collector = createEventCollector();
        const conversationId = "test-session-id";
        const deps = createMockDeps({
          onEvent: (msg: AssistantEvent) => {
            collector.events.push(msg);
            stampTestEvent(msg);
          },
          ctx: {
            ...createMockDeps().ctx,
            conversationId,
            emitActivityState: collector.emitActivityState,
          },
        });

        // AND prior streamed text deltas have already advanced the global seq
        stampTestEvent({
          type: "assistant_text_delta",
          text: "hello",
          conversationId,
        });
        stampTestEvent({
          type: "assistant_text_delta",
          text: " world",
          conversationId,
        });

        // WHEN a tool_use is handled (its block is already durable)
        handleToolUse(state, deps, {
          type: "tool_use",
          id: "toolu_abc123",
          name: "bash",
          input: { command: "ls" },
        });

        // THEN the persisted seq equals the just-stamped tool_use_start seq
        const toolUseStart = collector.events.find(
          (e) => e.type === "tool_use_start",
        );
        expect(toolUseStart).toBeDefined();
        expect(getConversationPersistedSeq(conversationId)).toBe(
          getCurrentSeq(),
        );
        expect(getConversationPersistedSeq(conversationId)).toBe(
          toolUseStart?.seq ?? null,
        );
      });
    });

    describe("persisted seq advances at the turn boundary for all turn types", () => {
      const conversationId = "test-session-id";

      beforeEach(() => {
        _resetStreamStateForTesting();
        persistedSeqByConversation.clear();
      });

      /** onEvent that stamps conversation-scoped events like the runtime hub. */
      function makeStampingDeps(
        overrides: Partial<EventHandlerDeps["ctx"]> = {},
      ): { deps: EventHandlerDeps; events: CapturedEvent[] } {
        const events: CapturedEvent[] = [];
        const deps = createMockDeps({
          onEvent: (msg: AssistantEvent) => {
            events.push(msg);
            stampTestEvent(msg);
          },
          ctx: {
            ...createMockDeps().ctx,
            conversationId,
            ...overrides,
          },
        });
        return { deps, events };
      }

      test("a streamed thinking delta is mirrored for incremental persistence", async () => {
        /**
         * Thinking rides the same mirror-and-flush path as text, so a thinking
         * delta is appended to the running view and bumps the single persisted
         * seq field -- the debounced partial flush then writes it to the row,
         * letting long reasoning streams survive a refresh just like long
         * answers do.
         */
        // GIVEN a turn that streams thinking
        const { deps, events } = makeStampingDeps({ streamThinking: true });
        state.lastAssistantMessageId = "assistant-msg-1";

        // WHEN a thinking_delta is dispatched
        await dispatchAgentEvent(state, deps, {
          type: "thinking_delta",
          thinking: "Let me reason about this.",
        });

        // THEN it is mirrored into the running view and the streamed seq field
        // tracks the emitted delta
        const thinkingDelta = events.find(
          (e) => e.type === "assistant_thinking_delta",
        );
        expect(thinkingDelta).toBeDefined();
        expect(state.currentMessageContent).toEqual([
          {
            type: "thinking",
            thinking: "Let me reason about this.",
            signature: "",
          },
        ]);
        expect(state.lastStreamedContentSeq).toBe(
          thinkingDelta?.seq ?? undefined,
        );
      });

      test("a thinking-only turn advances the persisted seq to the thinking delta", async () => {
        /**
         * Reasoning-model turns can emit thinking with no text delta. Because
         * thinking is now mirrored and flushed like text, the persisted seq
         * advances to the streamed thinking_delta -- otherwise /messages would
         * advertise a seq behind content the snapshot already reflects.
         */
        // GIVEN a turn that streams thinking (no text delta)
        const { deps, events } = makeStampingDeps({ streamThinking: true });
        state.lastAssistantMessageId = "assistant-msg-1";

        // WHEN a thinking_delta is dispatched, then the turn completes
        await dispatchAgentEvent(state, deps, {
          type: "thinking_delta",
          thinking: "Let me reason about this.",
        });
        await handleMessageComplete(state, deps, {
          type: "message_complete",
          message: {
            role: "assistant",
            content: [
              {
                type: "thinking",
                thinking: "Let me reason about this.",
                signature: "",
              },
            ],
          },
        });

        // THEN the persisted seq equals the streamed thinking delta's seq
        const thinkingDelta = events.find(
          (e) => e.type === "assistant_thinking_delta",
        );
        expect(thinkingDelta).toBeDefined();
        expect(getConversationPersistedSeq(conversationId)).toBe(
          getCurrentSeq(),
        );
        expect(getConversationPersistedSeq(conversationId)).toBe(
          thinkingDelta?.seq ?? null,
        );
      });

      test("a tool result advances the persisted seq on arrival", async () => {
        /**
         * Tool results are persisted into their grouped row as they arrive (so a
         * long-running tool's output survives a refresh), advancing the persisted
         * seq to the just-stamped tool_result event rather than deferring to
         * message_complete.
         */
        // GIVEN a tool whose result is about to arrive
        const { deps, events } = makeStampingDeps({ streamThinking: true });
        state.lastAssistantMessageId = "assistant-msg-1";
        state.toolUseIdToName.set("toolu_result", "bash");
        state.toolCallTimestamps.set("toolu_result", { startedAt: Date.now() });
        state.currentTurnToolUseIds.push("toolu_result");

        // WHEN the tool result is handled
        await handleToolResult(state, deps, {
          type: "tool_result",
          toolUseId: "toolu_result",
          content: "file1.txt\nfile2.txt",
          isError: false,
        });

        // THEN the persisted seq equals the just-stamped tool_result seq
        const toolResult = events.find((e) => e.type === "tool_result");
        expect(toolResult).toBeDefined();
        expect(getConversationPersistedSeq(conversationId)).toBe(
          getCurrentSeq(),
        );
        expect(getConversationPersistedSeq(conversationId)).toBe(
          toolResult?.seq ?? null,
        );
      });

      test("thinking that is not streamed leaves the persisted seq unset", async () => {
        /**
         * When streamThinking is off, no thinking_delta SSE event is emitted, so
         * nothing is mirrored and there is no stamped event to anchor a seq to.
         * The turn must not invent a seq from unrelated global stream position.
         */
        // GIVEN a turn that does NOT stream thinking
        const { deps, events } = makeStampingDeps({ streamThinking: false });
        state.lastAssistantMessageId = "assistant-msg-1";

        // WHEN a thinking_delta is dispatched, then the turn completes
        await dispatchAgentEvent(state, deps, {
          type: "thinking_delta",
          thinking: "Internal reasoning.",
        });
        await handleMessageComplete(state, deps, {
          type: "message_complete",
          message: {
            role: "assistant",
            content: [
              {
                type: "thinking",
                thinking: "Internal reasoning.",
                signature: "",
              },
            ],
          },
        });

        // THEN no thinking_delta was emitted and the streamed seq stays unset
        expect(
          events.find((e) => e.type === "assistant_thinking_delta"),
        ).toBeUndefined();
        expect(state.lastStreamedContentSeq).toBeUndefined();
        expect(getConversationPersistedSeq(conversationId)).toBeNull();
      });
    });

    describe("tool results are persisted on arrival into a grouped row", () => {
      const conversationId = "test-session-id";

      beforeEach(() => {
        _resetStreamStateForTesting();
        persistedSeqByConversation.clear();
        reserveMessageMock.mockClear();
        updateMessageContentMock.mockClear();
      });

      /** onEvent that stamps conversation-scoped events like the runtime hub. */
      function makeStampingDeps(): {
        deps: EventHandlerDeps;
        events: CapturedEvent[];
      } {
        const events: CapturedEvent[] = [];
        const deps = createMockDeps({
          onEvent: (msg: AssistantEvent) => {
            events.push(msg);
            stampTestEvent(msg);
          },
          ctx: {
            ...createMockDeps().ctx,
            conversationId,
          },
        });
        return { deps, events };
      }

      /** Register a tool as started so its result can be handled. */
      function registerTool(toolUseId: string): void {
        state.toolUseIdToName.set(toolUseId, "bash");
        state.toolCallTimestamps.set(toolUseId, { startedAt: Date.now() });
        state.currentTurnToolUseIds.push(toolUseId);
      }

      /** Parse the content of the most recent updateMessageContent call. */
      function latestWrittenBlocks(): Array<Record<string, unknown>> {
        const calls = updateMessageContentMock.mock.calls;
        const last = calls[calls.length - 1];
        return JSON.parse(last[1]);
      }

      test("the first result reserves one user row and writes its block", async () => {
        /**
         * The grouped tool-result row is a `user` message reserved when the first
         * result of a batch arrives, then written via updateContent so the result
         * is durable immediately.
         */
        // GIVEN a started tool
        const { deps } = makeStampingDeps();
        state.lastAssistantMessageId = "assistant-msg-1";
        registerTool("toolu_a");

        // WHEN its result arrives
        await handleToolResult(state, deps, {
          type: "tool_result",
          toolUseId: "toolu_a",
          content: "result-a",
          isError: false,
        });

        // THEN a single user row was reserved and tracked, and its block written
        const userReserves = reserveMessageMock.mock.calls.filter(
          (call) => call[1] === "user",
        );
        expect(userReserves).toHaveLength(1);
        expect(await state.pendingToolResultRowReservation).toBe(
          "tool-result-row",
        );
        const blocks = latestWrittenBlocks();
        expect(blocks).toHaveLength(1);
        expect(blocks[0]).toMatchObject({
          type: "tool_result",
          tool_use_id: "toolu_a",
          content: "result-a",
          is_error: false,
        });
      });

      test("parallel results share one row, grouped as sibling blocks", async () => {
        /**
         * Results from parallel tool calls in the same turn must land in a single
         * `user` row (the tool_result-in-user-turn shape providers expect), so the
         * row is reserved once and rewritten in place as each result arrives.
         */
        // GIVEN two started tools
        const { deps } = makeStampingDeps();
        state.lastAssistantMessageId = "assistant-msg-1";
        registerTool("toolu_a");
        registerTool("toolu_b");

        // WHEN both results arrive
        await handleToolResult(state, deps, {
          type: "tool_result",
          toolUseId: "toolu_a",
          content: "result-a",
          isError: false,
        });
        await handleToolResult(state, deps, {
          type: "tool_result",
          toolUseId: "toolu_b",
          content: "result-b",
          isError: false,
        });

        // THEN the row was reserved exactly once and now holds both blocks
        const userReserves = reserveMessageMock.mock.calls.filter(
          (call) => call[1] === "user",
        );
        expect(userReserves).toHaveLength(1);
        const blocks = latestWrittenBlocks();
        expect(blocks.map((b) => b.tool_use_id)).toEqual([
          "toolu_a",
          "toolu_b",
        ]);
      });

      test("concurrent results race but reserve exactly one row", async () => {
        /**
         * `agent/loop.ts` dispatches each `tool_result` without awaiting, so two
         * handlers for one parallel batch can enter reservation before the first
         * `reserveMessage` resolves. A shared in-flight reservation promise must
         * collapse them onto a single row rather than reserving one per result.
         */
        // GIVEN two started tools AND a reservation slow enough to overlap them
        const { deps } = makeStampingDeps();
        state.lastAssistantMessageId = "assistant-msg-1";
        registerTool("toolu_a");
        registerTool("toolu_b");
        reserveMessageDelayMs = 10;

        // WHEN both results are handled concurrently (neither awaited first)
        try {
          await Promise.all([
            handleToolResult(state, deps, {
              type: "tool_result",
              toolUseId: "toolu_a",
              content: "result-a",
              isError: false,
            }),
            handleToolResult(state, deps, {
              type: "tool_result",
              toolUseId: "toolu_b",
              content: "result-b",
              isError: false,
            }),
          ]);
        } finally {
          reserveMessageDelayMs = 0;
        }

        // THEN exactly one user row was reserved and it holds both sibling blocks
        const userReserves = reserveMessageMock.mock.calls.filter(
          (call) => call[1] === "user",
        );
        expect(userReserves).toHaveLength(1);
        expect(await state.pendingToolResultRowReservation).toBe(
          "tool-result-row",
        );
        const blocks = latestWrittenBlocks();
        expect(blocks.map((b) => b.tool_use_id).sort()).toEqual([
          "toolu_a",
          "toolu_b",
        ]);
      });

      test("message_complete finalizes the on-arrival row without a second reserve", async () => {
        /**
         * Because the row already exists from the on-arrival write, the
         * message_complete drain finalizes it (rewrite + bookkeeping) instead of
         * inserting a second row, then clears the batch state.
         */
        // GIVEN a result already persisted on arrival
        const { deps } = makeStampingDeps();
        state.lastAssistantMessageId = "assistant-msg-1";
        registerTool("toolu_a");
        await handleToolResult(state, deps, {
          type: "tool_result",
          toolUseId: "toolu_a",
          content: "result-a",
          isError: false,
        });
        const reservesAfterArrival = reserveMessageMock.mock.calls.filter(
          (call) => call[1] === "user",
        ).length;

        // WHEN the next call completes, draining the buffered result
        await handleMessageComplete(state, deps, {
          type: "message_complete",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "ok" }],
          },
        });

        // THEN no additional user row was reserved and the batch state is cleared
        const reservesAfterDrain = reserveMessageMock.mock.calls.filter(
          (call) => call[1] === "user",
        ).length;
        expect(reservesAfterDrain).toBe(reservesAfterArrival);
        expect(state.pendingToolResults.size).toBe(0);
        expect(state.pendingToolResultRowReservation).toBeUndefined();
        expect(state.persistedToolUseIds.has("toolu_a")).toBe(true);
      });
    });

    describe("tool_result toolName resolution", () => {
      /** Deps wired to a fresh collector. */
      function makeCollectingDeps(): {
        deps: EventHandlerDeps;
        events: CapturedEvent[];
      } {
        const collector = createEventCollector();
        const deps = createMockDeps({
          onEvent: collector.onEvent,
          ctx: {
            ...createMockDeps().ctx,
            emitActivityState: collector.emitActivityState,
          },
        });
        return { deps, events: collector.events };
      }

      function emittedToolResult(events: CapturedEvent[]) {
        const toolResult = events.find((e) => e.type === "tool_result");
        expect(toolResult).toBeDefined();
        return toolResult!;
      }

      test("a result following its tool_use carries the resolved tool name", async () => {
        // GIVEN a tool whose tool_use event was observed
        const { deps, events } = makeCollectingDeps();
        handleToolUse(state, deps, {
          type: "tool_use",
          id: "toolu_named",
          name: "web_search",
          input: { query: "weather" },
        });

        // WHEN its result arrives
        await handleToolResult(state, deps, {
          type: "tool_result",
          toolUseId: "toolu_named",
          content: "sunny",
          isError: false,
        });

        // THEN the emitted event carries the name from the correlation map
        expect(emittedToolResult(events).toolName).toBe("web_search");
      });

      test("a result for a never-observed toolUseId carries an empty toolName", async () => {
        // GIVEN no tool_use event was ever observed for the id
        const { deps, events } = makeCollectingDeps();

        // WHEN a result arrives anyway
        await handleToolResult(state, deps, {
          type: "tool_result",
          toolUseId: "toolu_unobserved",
          content: "orphan",
          isError: false,
        });

        // THEN the emitted event falls back to the empty name
        expect(emittedToolResult(events).toolName).toBe("");
      });

      test("a cancelled synthesis resolves the name when its tool_use was observed", async () => {
        // GIVEN a tool whose tool_use event was observed
        const { deps, events } = makeCollectingDeps();
        handleToolUse(state, deps, {
          type: "tool_use",
          id: "toolu_cancelled",
          name: "bash",
          input: { command: "sleep 60" },
        });

        // WHEN a synthesized cancellation result arrives (the tool never ran)
        await handleToolResult(state, deps, {
          type: "tool_result",
          toolUseId: "toolu_cancelled",
          content: "cancelled by user",
          isError: true,
          cancelled: true,
        });

        // THEN the cancellation-path emit still resolves the real name
        expect(emittedToolResult(events).toolName).toBe("bash");
      });

      test("a cancelled synthesis for a never-observed toolUseId carries an empty toolName", async () => {
        // GIVEN no tool_use event was ever observed for the id
        const { deps, events } = makeCollectingDeps();

        // WHEN a synthesized cancellation result arrives
        await handleToolResult(state, deps, {
          type: "tool_result",
          toolUseId: "toolu_cancelled_unobserved",
          content: "cancelled by user",
          isError: true,
          cancelled: true,
        });

        // THEN the emitted event falls back to the empty name
        expect(emittedToolResult(events).toolName).toBe("");
      });
    });

    describe("event ordering", () => {
      test("events are emitted in correct order: tool_use_preview_start → tool_input_delta → tool_use", () => {
        const collector = createEventCollector();
        const deps = createMockDeps({
          onEvent: collector.onEvent,
          ctx: {
            ...createMockDeps().ctx,
            emitActivityState: collector.emitActivityState,
          },
        });

        const toolUseId = "toolu_ordering_test";
        // Use an app tool so input_json_delta is forwarded to the client
        const toolName = "app_create";

        // Step 1: tool_use_preview_start (emitted by provider on content_block_start)
        handleToolUsePreviewStart(state, deps, {
          type: "tool_use_preview_start",
          toolUseId,
          toolName,
        });

        // Step 2: input_json_delta (emitted during streaming of tool input)
        handleInputJsonDelta(state, deps, {
          type: "input_json_delta",
          toolName,
          toolUseId,
          accumulatedJson: '{"path": "/test"}',
        });

        // Step 3: tool_use (emitted when tool execution begins after finalMessage)
        handleToolUse(state, deps, {
          type: "tool_use",
          id: toolUseId,
          name: toolName,
          input: { path: "/test" },
        });

        // Verify ordering
        const eventTypes = collector.events.map((e) => e.type);
        expect(eventTypes).toEqual([
          "tool_use_preview_start",
          "tool_input_delta",
          "tool_use_start",
        ]);

        // Verify all events carry the same toolUseId
        for (const event of collector.events) {
          expect(event).toHaveProperty("toolUseId", toolUseId);
        }
      });

      test("non-app tool input_json_delta events are not forwarded to client", () => {
        const collector = createEventCollector();
        const deps = createMockDeps({
          onEvent: collector.onEvent,
          ctx: {
            ...createMockDeps().ctx,
            emitActivityState: collector.emitActivityState,
          },
        });

        const toolUseId = "toolu_non_app_delta";
        const toolName = "file_read";

        handleInputJsonDelta(state, deps, {
          type: "input_json_delta",
          toolName,
          toolUseId,
          accumulatedJson: '{"path": "/test"}',
        });

        // Non-app tools should not emit tool_input_delta to the client
        expect(collector.events).toEqual([]);
      });

      test("full lifecycle: preview_start → input_delta → tool_use → tool_result", () => {
        const collector = createEventCollector();
        const deps = createMockDeps({
          onEvent: collector.onEvent,
          ctx: {
            ...createMockDeps().ctx,
            emitActivityState: collector.emitActivityState,
          },
        });

        const toolUseId = "toolu_full_lifecycle";
        // Use an app tool so input_json_delta is forwarded to the client
        const toolName = "app_create";

        // 1. Preview start
        handleToolUsePreviewStart(state, deps, {
          type: "tool_use_preview_start",
          toolUseId,
          toolName,
        });

        // 2. Input streaming
        handleInputJsonDelta(state, deps, {
          type: "input_json_delta",
          toolName,
          toolUseId,
          accumulatedJson: '{"command": "echo hello"}',
        });

        // 3. Tool use start (after finalMessage)
        handleToolUse(state, deps, {
          type: "tool_use",
          id: toolUseId,
          name: toolName,
          input: { command: "echo hello" },
        });

        // 4. Tool result
        handleToolResult(state, deps, {
          type: "tool_result",
          toolUseId,
          content: "hello",
          isError: false,
        });

        const eventTypes = collector.events.map((e) => e.type);
        expect(eventTypes).toEqual([
          "tool_use_preview_start",
          "tool_input_delta",
          "tool_use_start",
          "tool_result",
        ]);

        // Verify toolUseId consistency across all events
        for (const event of collector.events) {
          expect(event).toHaveProperty("toolUseId", toolUseId);
        }

        // Verify activity state transitions
        const activityPhases = collector.activityStates.map((a) => a.phase);
        expect(activityPhases).toContain("tool_running");
        expect(activityPhases).toContain("thinking");

        // Verify reasons include preview_start and tool_use_start
        const activityReasons = collector.activityStates.map((a) => a.reason);
        expect(activityReasons).toContain("preview_start");
        expect(activityReasons).toContain("tool_use_start");
        expect(activityReasons).toContain("tool_result_received");
      });
    });
  });
});

describe("Tool start timestamps", () => {
  beforeAll(() => {
    mock.module("../persistence/conversation-crud.js", () => ({
      setConversationProcessingStartedAt: () => {},
      isConversationProcessing: () => false,
      addMessage: () => ({ id: "mock-msg-id" }),
      getMessageById: (id: string) =>
        mockedRowContent ? { id, content: JSON.parse(mockedRowContent) } : null,
      updateMessageContent: (id: string, content: string) => {
        updates.push({ id, content });
      },
      provenanceFromTrustContext: () => ({}),
      reserveMessage: mock(async () => ({ id: "msg-reserve" })),
      recordConversationPersistedSeq: () => {},
      getConversationPersistedSeq: () => null,
    }));
  });

  let mockedRowContent = "";
  const updates: Array<{ id: string; content: string }> = [];

  // ── Helpers ───────────────────────────────────────────────────────────────────

  function makeDeps(
    onEvent: (event: AssistantEvent) => void,
  ): EventHandlerDeps {
    return {
      ctx: asConversation({
        conversationId: "test-conv",
        provider: createMockProvider(
          [new Error("Unexpected provider call")],
          "anthropic",
        ).provider,
        streamThinking: false,
        emitActivityState: () => {},
        markWorkspaceTopLevelDirty: () => {},
        currentTurnSurfaces: [],
      }),
      onEvent,
      reqId: "test-req",
      isFirstMessage: false,
      shouldGenerateTitle: false,
      rlog: pino({ enabled: false }),
      turnChannelContext: {
        userMessageChannel: "cadet",
        assistantMessageChannel: "cadet",
      },
      turnInterfaceContext: {
        userMessageInterface: "web",
        assistantMessageInterface: "web",
      },
      applyCompaction: async () => {},
    };
  }

  function toolUseEvent(
    id: string,
    name: string,
  ): Extract<AgentEvent, { type: "tool_use" }> {
    return { type: "tool_use", id, name, input: { command: "ls" } };
  }

  function findBlockById(
    rawContent: string,
    id: string,
  ): Record<string, unknown> {
    const parsed = z.array(jsonObjectSchema).parse(JSON.parse(rawContent));
    const block = parsed.find((b) => b.id === id);
    if (!block) {
      throw new Error(`block ${id} not found`);
    }
    return block;
  }

  // ── Tests ─────────────────────────────────────────────────────────────────────

  describe("handleToolUse — tool start timestamp", () => {
    beforeEach(() => {
      updates.length = 0;
      mockedRowContent = "";
    });

    test("emits a numeric startedAt on the tool_use_start event and records it in state", () => {
      // GIVEN a fresh handler state with a persisted assistant message
      const toolUseId = "tu_bash";
      const state: EventHandlerState = createEventHandlerState();
      state.lastAssistantMessageId = "msg-1";
      mockedRowContent = JSON.stringify([
        {
          type: "tool_use",
          id: toolUseId,
          name: "bash",
          input: { command: "ls" },
        },
      ]);
      const events: AssistantEvent[] = [];
      const before = Date.now();

      // WHEN the tool begins
      handleToolUse(
        state,
        makeDeps((e) => events.push(e)),
        toolUseEvent(toolUseId, "bash"),
      );

      // THEN the emitted tool_use_start carries a numeric startedAt within the
      // execution window AND the same value is recorded in toolCallTimestamps
      const startEvent = events.find((e) => e.type === "tool_use_start");
      expect(startEvent?.type).toBe("tool_use_start");
      const startedAt =
        startEvent?.type === "tool_use_start"
          ? startEvent.startedAt
          : undefined;
      expect(typeof startedAt).toBe("number");
      expect(startedAt).toBeGreaterThanOrEqual(before);
      expect(startedAt).toBeLessThanOrEqual(Date.now());
      expect(state.toolCallTimestamps.get(toolUseId)?.startedAt).toBe(
        startedAt,
      );
    });

    test("stamps _startedAt onto the in-flight persisted tool_use block", () => {
      // GIVEN a durable tool_use block with no timing metadata yet
      const toolUseId = "tu_bash";
      const state: EventHandlerState = createEventHandlerState();
      state.lastAssistantMessageId = "msg-1";
      mockedRowContent = JSON.stringify([
        {
          type: "tool_use",
          id: toolUseId,
          name: "bash",
          input: { command: "ls" },
        },
      ]);
      const events: AssistantEvent[] = [];

      // WHEN the tool begins
      handleToolUse(
        state,
        makeDeps((e) => events.push(e)),
        toolUseEvent(toolUseId, "bash"),
      );

      // THEN the persisted block is updated with _startedAt matching the event,
      // so a mid-tool snapshot surfaces the start time via handlers/shared.ts
      expect(updates).toHaveLength(1);
      const block = findBlockById(updates[0].content, toolUseId);
      const startEvent = events.find((e) => e.type === "tool_use_start");
      const startedAt =
        startEvent?.type === "tool_use_start"
          ? startEvent.startedAt
          : undefined;
      expect(block._startedAt).toBe(startedAt);
    });

    test("stamps _previewStartedAt onto the persisted block when a preview start was recorded", () => {
      // GIVEN a durable tool_use block AND a recorded first-byte preview timestamp
      const toolUseId = "tu_bash";
      const previewStartedAt = 1_700_000_000_000;
      const state: EventHandlerState = createEventHandlerState();
      state.lastAssistantMessageId = "msg-1";
      state.toolPreviewStartedAt.set(toolUseId, previewStartedAt);
      mockedRowContent = JSON.stringify([
        {
          type: "tool_use",
          id: toolUseId,
          name: "bash",
          input: { command: "ls" },
        },
      ]);

      // WHEN the tool begins (the block now exists, unlike at preview-event time)
      handleToolUse(
        state,
        makeDeps(() => {}),
        toolUseEvent(toolUseId, "bash"),
      );

      // THEN a persisted write carries the first-byte anchor as _previewStartedAt,
      // so a mid-tool snapshot keeps the perceived-start rather than falling back
      // to execution start
      const previewWrite = updates.find(
        (u) =>
          findBlockById(u.content, toolUseId)._previewStartedAt ===
          previewStartedAt,
      );
      expect(previewWrite).toBeDefined();
    });

    test("does not stamp _previewStartedAt when no preview start was recorded", () => {
      // GIVEN a durable tool_use block and NO recorded preview timestamp
      const toolUseId = "tu_bash";
      const state: EventHandlerState = createEventHandlerState();
      state.lastAssistantMessageId = "msg-1";
      mockedRowContent = JSON.stringify([
        {
          type: "tool_use",
          id: toolUseId,
          name: "bash",
          input: { command: "ls" },
        },
      ]);

      // WHEN the tool begins
      handleToolUse(
        state,
        makeDeps(() => {}),
        toolUseEvent(toolUseId, "bash"),
      );

      // THEN no persisted write carries a _previewStartedAt (only _startedAt)
      for (const u of updates) {
        expect(
          findBlockById(u.content, toolUseId)._previewStartedAt,
        ).toBeUndefined();
      }
    });

    test("does not write when no persisted block matches the tool id", () => {
      // GIVEN a persisted message whose only block is unrelated to the tool
      const state: EventHandlerState = createEventHandlerState();
      state.lastAssistantMessageId = "msg-1";
      mockedRowContent = JSON.stringify([{ type: "text", text: "thinking" }]);

      // WHEN a tool begins
      handleToolUse(
        state,
        makeDeps(() => {}),
        toolUseEvent("tu_missing", "bash"),
      );

      // THEN no persisted-content write is attempted
      expect(updates).toHaveLength(0);
    });
  });
});

describe("inference-profile-change notification persistence", () => {
  beforeEach(() => {
    setConfig("memory", { enabled: false, v2: { enabled: false } });
    setLastNotifiedInferenceProfile.mockClear();
  });
  const CONVERSATION_ID = "conv-profile-notify";
  const PROFILE_KEY = "quality-optimized";

  function makeDeps(): EventHandlerDeps {
    return {
      ctx: asConversation({
        conversationId: CONVERSATION_ID,
        provider: {
          name: "mock-provider",
          sendMessage: async () => {
            throw new Error("Event-handler tests do not call the model");
          },
        },
        currentTurnSurfaces: [],
        trustContext: undefined,
      }),
      onEvent: () => {},
      reqId: "req-profile-notify",
      isFirstMessage: false,
      shouldGenerateTitle: false,
      rlog: pino({ enabled: false }),
      turnChannelContext: {
        userMessageChannel: "cadet",
        assistantMessageChannel: "cadet",
      },
      turnInterfaceContext: {
        userMessageInterface: "macos",
        assistantMessageInterface: "macos",
      },
      applyCompaction: async () => {},
    };
  }

  function messageCompleteEvent(): Extract<
    AgentEvent,
    { type: "message_complete" }
  > {
    const message: Message = {
      role: "assistant",
      content: [{ type: "text", text: "response" }],
    };
    return { type: "message_complete", message };
  }

  // A reserved assistant row id is the precondition `handleMessageComplete`
  // asserts before finalizing; the row reservation itself is exercised elsewhere.
  function readyState(): EventHandlerState {
    const state = createEventHandlerState();
    state.lastAssistantMessageId = "assistant-row-1";
    return state;
  }

  test("persists on the first message_complete and clears the pending slot", async () => {
    const state = readyState();
    state.pendingNotifiedInferenceProfile = PROFILE_KEY;

    await dispatchAgentEvent(state, makeDeps(), messageCompleteEvent());

    expect(setLastNotifiedInferenceProfile).toHaveBeenCalledTimes(1);
    expect(setLastNotifiedInferenceProfile).toHaveBeenCalledWith(
      CONVERSATION_ID,
      PROFILE_KEY,
    );
    expect(state.pendingNotifiedInferenceProfile).toBeNull();
  });

  test("does not persist when the turn carries no profile-change notice", async () => {
    const state = readyState();

    await dispatchAgentEvent(state, makeDeps(), messageCompleteEvent());

    expect(setLastNotifiedInferenceProfile).not.toHaveBeenCalled();
  });

  test("persists exactly once across a multi-call turn", async () => {
    const state = readyState();
    state.pendingNotifiedInferenceProfile = PROFILE_KEY;
    const deps = makeDeps();

    await dispatchAgentEvent(state, deps, messageCompleteEvent());
    await dispatchAgentEvent(state, deps, messageCompleteEvent());

    expect(setLastNotifiedInferenceProfile).toHaveBeenCalledTimes(1);
  });
});
interface ActivityStateCapture {
  phase: string;
  reason: string;
  anchor?: string;
  requestId?: string;
  statusText?: string;
}

function createCollectorDeps(): {
  deps: EventHandlerDeps;
  activityStates: ActivityStateCapture[];
} {
  const activityStates: ActivityStateCapture[] = [];
  const deps: EventHandlerDeps = {
    ctx: asConversation({
      conversationId: "conv-status-text",
      provider: {
        name: "anthropic",
        sendMessage: async () => {
          throw new Error("Event-handler tests do not call the model");
        },
      },
      streamThinking: false,
      emitActivityState: (
        phase: string,
        reason: string,
        options?: { anchor?: string; requestId?: string; statusText?: string },
      ) => {
        activityStates.push({
          phase,
          reason,
          anchor: options?.anchor,
          requestId: options?.requestId,
          statusText: options?.statusText,
        });
      },
      markWorkspaceTopLevelDirty: () => {},
      currentTurnSurfaces: [],
    }),
    onEvent: (_msg: AssistantEvent) => {},
    reqId: "req-status-text",
    isFirstMessage: false,
    shouldGenerateTitle: false,
    rlog: pino({ enabled: false }),
    turnChannelContext: {
      userMessageChannel: "cadet",
      assistantMessageChannel: "cadet",
    },
    turnInterfaceContext: {
      userMessageInterface: "macos",
      assistantMessageInterface: "macos",
    },
    applyCompaction: async () => {},
  };
  return { deps, activityStates };
}

// ── Pure helper tests ─────────────────────────────────────────────────────────

describe("formatSearchStatusText", () => {
  test("surfaces the query in quotes", () => {
    expect(formatSearchStatusText("web_search", "foo")).toBe('Searching "foo"');
  });

  test("truncates queries longer than 60 chars with an ellipsis", () => {
    const longQuery = "a".repeat(120);
    const result = formatSearchStatusText("web_search", longQuery);
    // 57 chars + "..." = 60 char body, wrapped in 'Searching "..."'
    expect(result).toBe(`Searching "${"a".repeat(57)}..."`);
  });

  test("preserves 60-char queries as-is (no truncation at the boundary)", () => {
    const sixty = "a".repeat(60);
    expect(formatSearchStatusText("web_search", sixty)).toBe(
      `Searching "${sixty}"`,
    );
  });

  test("falls back to the generic phrasing when the query is empty", () => {
    expect(formatSearchStatusText("web_search", "")).toBe("Searching the web");
    expect(formatSearchStatusText("web_search", "   ")).toBe(
      "Searching the web",
    );
  });

  test("emits 'Running <tool>' for non-web_search tools", () => {
    expect(formatSearchStatusText("other_tool", "x")).toBe(
      "Running other_tool",
    );
  });
});

describe("formatFetchStatusText", () => {
  test("returns the domain when given a parseable URL", () => {
    expect(formatFetchStatusText("https://example.com/path")).toBe(
      "Reading example.com",
    );
  });

  test("lowercases the host", () => {
    expect(formatFetchStatusText("https://EXAMPLE.COM/x")).toBe(
      "Reading example.com",
    );
  });

  test("falls back when the URL is unparseable or missing", () => {
    expect(formatFetchStatusText("not a url")).toBe("Reading a page");
    expect(formatFetchStatusText(undefined)).toBe("Reading a page");
    expect(formatFetchStatusText(42)).toBe("Reading a page");
  });
});

// ── Dispatch-path tests ───────────────────────────────────────────────────────

describe("server_tool_start status text", () => {
  let state: EventHandlerState;

  beforeEach(() => {
    state = createEventHandlerState();
  });

  test("native web_search emits 'Searching \"<query>\"'", async () => {
    const { deps, activityStates } = createCollectorDeps();

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_start",
      name: "web_search",
      toolUseId: "tu_native_q",
      input: { query: "foo" },
    });

    const toolStart = activityStates.find((s) => s.reason === "tool_use_start");
    expect(toolStart?.statusText).toBe('Searching "foo"');
  });

  test("native web_search with long query truncates", async () => {
    const { deps, activityStates } = createCollectorDeps();
    const longQuery = "a".repeat(120);

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_start",
      name: "web_search",
      toolUseId: "tu_native_long",
      input: { query: longQuery },
    });

    const toolStart = activityStates.find((s) => s.reason === "tool_use_start");
    expect(toolStart?.statusText).toBe(`Searching "${"a".repeat(57)}..."`);
  });

  test("native web_search with missing query falls back to the generic phrasing", async () => {
    const { deps, activityStates } = createCollectorDeps();

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_start",
      name: "web_search",
      toolUseId: "tu_native_empty",
      input: {},
    });

    const toolStart = activityStates.find((s) => s.reason === "tool_use_start");
    expect(toolStart?.statusText).toBe("Searching the web");
  });
});

describe("tool_use status text (non-native)", () => {
  let state: EventHandlerState;

  beforeEach(() => {
    state = createEventHandlerState();
  });

  test("web_search emits 'Searching \"<query>\"'", async () => {
    const { deps, activityStates } = createCollectorDeps();

    await dispatchAgentEvent(state, deps, {
      type: "tool_use",
      id: "tu_ws",
      name: "web_search",
      input: { query: "bar" },
    });

    const toolStart = activityStates.find((s) => s.reason === "tool_use_start");
    expect(toolStart?.statusText).toBe('Searching "bar"');
  });

  test("web_fetch emits 'Reading <domain>'", async () => {
    const { deps, activityStates } = createCollectorDeps();

    await dispatchAgentEvent(state, deps, {
      type: "tool_use",
      id: "tu_wf",
      name: "web_fetch",
      input: { url: "https://www.nytimes.com/article" },
    });

    const toolStart = activityStates.find((s) => s.reason === "tool_use_start");
    expect(toolStart?.statusText).toBe("Reading www.nytimes.com");
  });

  test("web_fetch with malformed url falls back to a generic phrase", async () => {
    const { deps, activityStates } = createCollectorDeps();

    await dispatchAgentEvent(state, deps, {
      type: "tool_use",
      id: "tu_wf_bad",
      name: "web_fetch",
      input: { url: "not-a-url" },
    });

    const toolStart = activityStates.find((s) => s.reason === "tool_use_start");
    expect(toolStart?.statusText).toBe("Reading a page");
  });

  test("unrelated tools keep the existing 'Running <friendly>' fallback", async () => {
    const { deps, activityStates } = createCollectorDeps();

    await dispatchAgentEvent(state, deps, {
      type: "tool_use",
      id: "tu_bash",
      name: "bash",
      input: { command: "ls" },
    });

    const toolStart = activityStates.find((s) => s.reason === "tool_use_start");
    expect(toolStart?.statusText).toBe("Running command");
  });
});
