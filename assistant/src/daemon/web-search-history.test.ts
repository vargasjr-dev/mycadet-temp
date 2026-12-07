/**
 * Tests that the native Anthropic `server_tool_complete` agent event produces
 * a structured `WebSearchMetadata` payload on the emitted `tool_result` server
 * message while keeping the back-compat `result: string` byte-identical.
 *
 * Mirrors the mocked-dependency collector pattern used in
 * tool-result-metadata-plumbing.test.ts.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";

import pino from "pino";

import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { setConfig } from "../__tests__/helpers/set-config.js";

// The finalize path indexes tool-result messages into memory; keep it inert
// (the old partial mock omitted memory, leaving it disabled) so no real
// embedding backend is touched.
setConfig("memory", { enabled: false, v2: { enabled: false } });

mock.module("../persistence/llm-request-log-store.js", () => ({
  recordRequestLog: () => {},
  backfillMessageIdOnLogs: () => {},
}));

// ── Imports (after mocks) ─────────────────────────────────────────────────────
import { z } from "zod";

import type { AssistantEvent } from "../api/index.js";
import type { Message } from "../providers/types.js";
import { WEB_SEARCH_BACKEND_FAILURE_MESSAGE } from "../tools/network/web-search-error.js";
import type {
  EventHandlerDeps,
  EventHandlerState,
} from "./conversation-agent-loop-handlers.js";
import {
  createEventHandlerState,
  dispatchAgentEvent,
} from "./conversation-agent-loop-handlers.js";
import { stripHistoricalWebSearchResults } from "./web-search-history.js";

type ToolResultEvent = Extract<AssistantEvent, { type: "tool_result" }>;

// ── Helpers ───────────────────────────────────────────────────────────────────

function createCollectorDeps(providerName = "anthropic"): {
  deps: EventHandlerDeps;
  events: AssistantEvent[];
} {
  const events: AssistantEvent[] = [];
  const deps: EventHandlerDeps = {
    ctx: asConversation({
      conversationId: "conv-native-meta",
      provider: {
        name: providerName,
        sendMessage: async () => {
          throw new Error("Event-handler tests do not call the model");
        },
      },
      streamThinking: false,
      emitActivityState: () => {},
      markWorkspaceTopLevelDirty: () => {},
      currentTurnSurfaces: [],
    }),
    onEvent: (msg: AssistantEvent) => events.push(msg),
    reqId: "req-native-meta",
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
  return { deps, events };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("native server_tool_complete metadata", () => {
  let state: EventHandlerState;

  beforeEach(() => {
    state = createEventHandlerState();
  });

  test("builds structured WebSearchMetadata and keeps result text byte-identical", async () => {
    const { deps, events } = createCollectorDeps();
    const toolUseId = "tu1";

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_start",
      name: "web_search",
      toolUseId,
      input: { query: "Air Jordan auction" },
    });

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_complete",
      toolUseId,
      isError: false,
      content: [
        {
          type: "web_search_result",
          title: "X",
          url: "https://www.cnn.com/a",
        },
        {
          type: "web_search_result",
          title: "Y",
          url: "https://www.nbcnews.com/b",
        },
      ],
    });

    const toolResultEvent = events.find(
      (e): e is ToolResultEvent => e.type === "tool_result",
    );
    expect(toolResultEvent).toBeDefined();

    const meta = toolResultEvent?.activityMetadata?.webSearch;
    expect(meta).toBeDefined();
    expect(meta?.query).toBe("Air Jordan auction");
    expect(meta?.provider).toBe("anthropic-native");
    expect(meta?.resultCount).toBe(2);
    expect(meta?.results[0]?.domain).toBe("www.cnn.com");
    expect(meta?.results[1]?.domain).toBe("www.nbcnews.com");
    expect(meta?.results[0]?.rank).toBe(1);
    expect(meta?.results[1]?.rank).toBe(2);
    expect(meta?.durationMs).toBeGreaterThanOrEqual(0);

    // Favicons are synthesized from the result domain so clients can render
    // a per-result icon without an extra round-trip.
    expect(meta?.results[0]?.faviconUrl).toContain("google.com/s2/favicons");
    expect(meta?.results[1]?.faviconUrl).toContain("google.com/s2/favicons");

    // Back-compat: result text must be byte-identical to the legacy format.
    expect(toolResultEvent?.result).toBe(
      "X\nhttps://www.cnn.com/a\n\nY\nhttps://www.nbcnews.com/b",
    );

    // Per-toolUseId scratch maps must be cleaned up after completion.
    expect(state.serverToolStartedAt.has(toolUseId)).toBe(false);
    expect(state.serverToolInputs.has(toolUseId)).toBe(false);
  });

  test("prefers `resolvedInput.query` over the input captured at server_tool_start", async () => {
    // Mirrors the live Anthropic flow: server_tool_start fires with `input: {}`
    // because the SDK streams server-tool input via `input_json_delta`, then
    // the provider populates `resolvedInput` on `server_tool_complete` from
    // the accumulated JSON. Without this plumb-through, `meta.query` is empty.
    const { deps, events } = createCollectorDeps();
    const toolUseId = "tu_resolved";

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_start",
      name: "web_search",
      toolUseId,
      input: {},
    });

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_complete",
      toolUseId,
      isError: false,
      resolvedInput: { query: "OpenAI Dev Day recap" },
      content: [
        {
          type: "web_search_result",
          title: "Recap",
          url: "https://example.com/a",
        },
      ],
    });

    const toolResultEvent = events.find(
      (e): e is ToolResultEvent => e.type === "tool_result",
    );
    expect(toolResultEvent?.activityMetadata?.webSearch?.query).toBe(
      "OpenAI Dev Day recap",
    );
  });

  test("fires per-toolUseId for parallel server tool calls with independent queries and timings", async () => {
    const { deps, events } = createCollectorDeps();

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_start",
      name: "web_search",
      toolUseId: "tu_a",
      input: { query: "alpha" },
    });
    await dispatchAgentEvent(state, deps, {
      type: "server_tool_start",
      name: "web_search",
      toolUseId: "tu_b",
      input: { query: "beta" },
    });

    // Hold long enough that the two completions can't share a duration.
    await new Promise((r) => setTimeout(r, 20));

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_complete",
      toolUseId: "tu_a",
      isError: false,
      content: [
        {
          type: "web_search_result",
          title: "A1",
          url: "https://a.example.com/1",
        },
      ],
    });

    await new Promise((r) => setTimeout(r, 20));

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_complete",
      toolUseId: "tu_b",
      isError: false,
      content: [
        {
          type: "web_search_result",
          title: "B1",
          url: "https://b.example.com/1",
        },
      ],
    });

    const toolResults = events.filter(
      (e): e is ToolResultEvent => e.type === "tool_result",
    );
    expect(toolResults).toHaveLength(2);

    const byId = new Map(toolResults.map((r) => [r.toolUseId, r] as const));
    expect(byId.get("tu_a")?.activityMetadata?.webSearch?.query).toBe("alpha");
    expect(byId.get("tu_b")?.activityMetadata?.webSearch?.query).toBe("beta");

    const durA = byId.get("tu_a")?.activityMetadata?.webSearch?.durationMs ?? 0;
    const durB = byId.get("tu_b")?.activityMetadata?.webSearch?.durationMs ?? 0;
    // Each duration is computed against its own startedAt — tu_b should run
    // longer because we slept once more between its start and its complete.
    expect(durB).toBeGreaterThanOrEqual(durA);
  });

  test("maps recoverable error codes to friendly copy, not the raw code", async () => {
    const { deps, events } = createCollectorDeps();
    const toolUseId = "tu_err_code";

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_start",
      name: "web_search",
      toolUseId,
      input: { query: "over the limit" },
    });

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_complete",
      toolUseId,
      isError: true,
      errorCode: "max_uses_exceeded",
      content: [],
    });

    const toolResultEvent = events.find(
      (e): e is ToolResultEvent => e.type === "tool_result",
    );
    const errorMessage =
      toolResultEvent?.activityMetadata?.webSearch?.errorMessage;
    // The raw provider code is never user-visible.
    expect(errorMessage).not.toBe("max_uses_exceeded");
    expect(errorMessage).toContain("web-search limit");
  });

  test("does NOT emit activityMetadata for non-Anthropic providers", async () => {
    // OpenAI's responses provider shares `server_tool_start`/`server_tool_complete`
    // for `web_search_call`, but its results live inside the assistant text
    // stream — emitting "anthropic-native" metadata for an OpenAI search would
    // mis-label the provider and ship an empty `results` array.
    const { deps, events } = createCollectorDeps("openai");
    const toolUseId = "tu_openai";

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_start",
      name: "web_search",
      toolUseId,
      input: {},
    });

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_complete",
      toolUseId,
      isError: false,
    });

    const toolResultEvent = events.find(
      (e): e is ToolResultEvent => e.type === "tool_result",
    );
    expect(toolResultEvent).toBeDefined();
    expect(toolResultEvent?.activityMetadata).toBeUndefined();
    // The back-compat `result: string` channel still fires (empty for OpenAI
    // since the results are woven into the text stream, not structured).
    expect(toolResultEvent?.result).toBe("");
  });

  test("sets errorMessage when the search errored", async () => {
    const { deps, events } = createCollectorDeps();
    const toolUseId = "tu_err";

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_start",
      name: "web_search",
      toolUseId,
      input: { query: "broken" },
    });

    await dispatchAgentEvent(state, deps, {
      type: "server_tool_complete",
      toolUseId,
      isError: true,
      content: [],
    });

    const toolResultEvent = events.find(
      (e): e is ToolResultEvent => e.type === "tool_result",
    );
    const meta = toolResultEvent?.activityMetadata?.webSearch;
    expect(meta?.errorMessage).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
    expect(meta?.resultCount).toBe(0);
    expect(meta?.results).toEqual([]);
    expect(toolResultEvent?.isError).toBe(true);
  });
});

describe("stripHistoricalWebSearchResults", () => {
  test("no-op when there are no web_search_tool_result blocks", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
    ];

    const { messages: result, stats } =
      stripHistoricalWebSearchResults(messages);

    expect(result).toEqual(messages);
    expect(stats.blocksStripped).toBe(0);
    expect(stats.serverToolUsesDropped).toBe(0);
    expect(stats.messagesModified).toBe(0);
  });

  test("replaces historical web_search_tool_result with text summary including title+url", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Search cats" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me look" },
          {
            type: "server_tool_use",
            id: "stu_1",
            name: "web_search",
            input: { query: "cats" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_1",
            content: [
              {
                type: "web_search_result",
                url: "https://cats.com",
                title: "Cats!",
                encrypted_content: "expired_token_1",
              },
              {
                type: "web_search_result",
                url: "https://felines.org",
                title: "Feline facts",
                encrypted_content: "expired_token_2",
              },
            ],
          },
          { type: "text", text: "Here's what I found." },
        ],
      },
    ];

    const { messages: result, stats } =
      stripHistoricalWebSearchResults(messages);

    expect(stats.blocksStripped).toBe(1);
    expect(stats.serverToolUsesDropped).toBe(1);
    expect(stats.messagesModified).toBe(1);

    const assistantMsg = result[1];
    const types = assistantMsg.content.map((b) => b.type);
    expect(types).toEqual(["text", "text", "text"]);

    const summary = assistantMsg.content[1];
    expect(summary.type).toBe("text");
    if (summary.type === "text") {
      expect(summary.text).toContain("cats");
      expect(summary.text).toContain("Cats!");
      expect(summary.text).toContain("https://cats.com");
      expect(summary.text).toContain("Feline facts");
      expect(summary.text).toContain("https://felines.org");
      expect(summary.text).not.toContain("expired_token_1");
    }
  });

  test("drops server_tool_use paired with converted results", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "stu_A",
            name: "web_search",
            input: { query: "alpha" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_A",
            content: [
              {
                type: "web_search_result",
                url: "https://a.example",
                title: "A",
                encrypted_content: "tok_A",
              },
            ],
          },
        ],
      },
    ];

    const { messages: result, stats } =
      stripHistoricalWebSearchResults(messages);

    expect(stats.blocksStripped).toBe(1);
    expect(stats.serverToolUsesDropped).toBe(1);
    expect(result[0].content).toHaveLength(1);
    expect(result[0].content[0].type).toBe("text");
  });

  test("preserves unrelated server_tool_use blocks when other searches stripped", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "stu_A",
            name: "web_search",
            input: { query: "alpha" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_A",
            content: [
              {
                type: "web_search_result",
                url: "https://a.example",
                title: "A",
                encrypted_content: "tok_A",
              },
            ],
          },
          {
            type: "server_tool_use",
            id: "stu_B",
            name: "web_search",
            input: { query: "beta" },
          },
        ],
      },
    ];

    const { messages: result, stats } =
      stripHistoricalWebSearchResults(messages);

    expect(stats.serverToolUsesDropped).toBe(1);
    const types = result[0].content.map((b) => b.type);
    expect(types).toEqual(["text", "server_tool_use"]);
    const preserved = result[0].content[1];
    expect(preserved.type).toBe("server_tool_use");
    if (preserved.type === "server_tool_use") {
      expect(preserved.id).toBe("stu_B");
    }
  });

  test("handles web_search_tool_result with error content gracefully", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "stu_1",
            name: "web_search",
            input: { query: "x" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_1",
            content: {
              type: "web_search_tool_result_error",
              error_code: "unavailable",
            },
          },
        ],
      },
    ];

    const { messages: result, stats } =
      stripHistoricalWebSearchResults(messages);

    expect(stats.blocksStripped).toBe(1);
    expect(result[0].content).toHaveLength(1);
    const summary = result[0].content[0];
    expect(summary.type).toBe("text");
    if (summary.type === "text") {
      expect(summary.text).toContain("unavailable");
    }
  });

  test("falls back when query cannot be found", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_missing",
            content: [
              {
                type: "web_search_result",
                url: "https://x.example",
                title: "X",
                encrypted_content: "tok",
              },
            ],
          },
        ],
      },
    ];

    const { messages: result, stats } =
      stripHistoricalWebSearchResults(messages);

    expect(stats.blocksStripped).toBe(1);
    expect(stats.serverToolUsesDropped).toBe(0);
    const summary = result[0].content[0];
    expect(summary.type).toBe("text");
    if (summary.type === "text") {
      expect(summary.text).toContain("Prior web_search results");
      expect(summary.text).toContain("https://x.example");
    }
  });

  test("handles multiple searches in one assistant message", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "stu_1",
            name: "web_search",
            input: { query: "first" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_1",
            content: [
              {
                type: "web_search_result",
                url: "https://first.example",
                title: "First",
                encrypted_content: "tok_1",
              },
            ],
          },
          { type: "text", text: "interlude" },
          {
            type: "server_tool_use",
            id: "stu_2",
            name: "web_search",
            input: { query: "second" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_2",
            content: [
              {
                type: "web_search_result",
                url: "https://second.example",
                title: "Second",
                encrypted_content: "tok_2",
              },
            ],
          },
        ],
      },
    ];

    const { messages: result, stats } =
      stripHistoricalWebSearchResults(messages);

    expect(stats.blocksStripped).toBe(2);
    expect(stats.serverToolUsesDropped).toBe(2);
    expect(stats.messagesModified).toBe(1);

    const types = result[0].content.map((b) => b.type);
    expect(types).toEqual(["text", "text", "text"]);

    const first = result[0].content[0];
    const second = result[0].content[2];
    if (first.type === "text") {
      expect(first.text).toContain("first");
    }
    if (second.type === "text") {
      expect(second.text).toContain("second");
    }
  });

  test("does not mutate the input messages array", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "stu_1",
            name: "web_search",
            input: { query: "q" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_1",
            content: [
              {
                type: "web_search_result",
                url: "https://example.com",
                title: "E",
                encrypted_content: "tok",
              },
            ],
          },
        ],
      },
    ];
    const beforeTypes = messages[0].content.map((b) => b.type);

    stripHistoricalWebSearchResults(messages);

    const afterTypes = messages[0].content.map((b) => b.type);
    expect(afterTypes).toEqual(beforeTypes);
  });

  test("drops the server_tool_use of a cross-message pair from a deferred execution", () => {
    // Deferred execution places the web_search_tool_result at the head of the
    // assistant message after the client tool round-trip. Both sides of the
    // pair must go together, or the leftover server_tool_use reads as an
    // orphan and gets a synthetic error result downstream.
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Check both" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "On it" },
          { type: "tool_use", id: "tu_read", name: "file_read", input: {} },
          {
            type: "server_tool_use",
            id: "stu_deferred",
            name: "web_search",
            input: { query: "deferred query" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_read", content: "file" },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "web_search_tool_result",
            tool_use_id: "stu_deferred",
            content: [
              {
                type: "web_search_result",
                url: "https://example.com",
                title: "Deferred",
                encrypted_content: "tok",
              },
            ],
          },
          { type: "text", text: "Found it." },
        ],
      },
    ];

    const { messages: result, stats } =
      stripHistoricalWebSearchResults(messages);

    // The use in the earlier assistant message is dropped with its result
    expect(result[1].content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    const summarized = result[3].content[0];
    expect(summarized.type).toBe("text");
    expect(
      z.looseObject({ text: z.string() }).parse(summarized).text,
    ).toContain("deferred query");
    expect(
      z.looseObject({ text: z.string() }).parse(summarized).text,
    ).toContain("https://example.com");
    expect(stats.serverToolUsesDropped).toBe(1);
    expect(stats.blocksStripped).toBe(1);
    expect(stats.messagesModified).toBe(2);
  });

  test("leaves a pending server_tool_use with no result anywhere untouched", () => {
    // A resultless use at the tail is a deferred search the provider executes
    // on this request; stripping it would cancel the search.
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Check both" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_read", name: "file_read", input: {} },
          {
            type: "server_tool_use",
            id: "stu_pending",
            name: "web_search",
            input: { query: "pending" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_read", content: "file" },
        ],
      },
    ];

    const { messages: result, stats } =
      stripHistoricalWebSearchResults(messages);

    expect(result).toEqual(messages);
    expect(stats.serverToolUsesDropped).toBe(0);
    expect(stats.blocksStripped).toBe(0);
    expect(stats.messagesModified).toBe(0);
  });
});
