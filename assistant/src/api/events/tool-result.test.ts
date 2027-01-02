/**
 * Tests that `ToolExecutionResult.activityMetadata` plumbs through to the
 * emitted `tool_result` server event via `handleToolResult`. The forward path
 * is: ToolExecutionResult (set by the tool executor) → AgentEvent tool_result
 * (emitted by the agent loop) → tool_result server message (emitted by
 * handleToolResult to the SSE sink).
 *
 * Mirrors the mocked-dependency pattern used in daemon/conversation-agent-loop-handlers.test.ts
 * and annotate-risk-options.test.ts.
 */
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";

import pino from "pino";

import { createMockProvider } from "../../__tests__/helpers/mock-provider.js";
import { ensureConversationExists } from "../../persistence/conversation-crud.js";
import { initializeDb } from "../../persistence/db-init.js";
beforeAll(async () => {
  await initializeDb();
  // handleToolResult persists the tool_result row against this conversation.
  ensureConversationExists("conv-meta", "cadet");
});

// ── Imports ───────────────────────────────────────────────────────────────────
import { asConversation } from "../../__tests__/helpers/mock-conversation.js";
import {
  backendFailureLogs,
  completeNativeWebSearch,
  createHandlerDeps,
  lastToolResult,
} from "../../__tests__/helpers/native-web-search-harness.js";
import { toolImageFilename } from "../../daemon/assistant-attachments.js";
import type {
  EventHandlerDeps,
  EventHandlerState,
} from "../../daemon/conversation-agent-loop-handlers.js";
import {
  createEventHandlerState,
  handleToolResult,
  handleToolUse,
  selectFinalComputerUseScreenshotCandidate,
} from "../../daemon/conversation-agent-loop-handlers.js";
import { dispatchAgentEvent } from "../../daemon/conversation-agent-loop-handlers.js";
import { WEB_SEARCH_BACKEND_FAILURE_MESSAGE } from "../../tools/network/web-search-error.js";
import type { AssistantEvent } from "../index.js";
import type { ToolActivityMetadata } from "./tool-result.js";

type ToolResultEvent = Extract<AssistantEvent, { type: "tool_result" }>;

// ── Helpers ───────────────────────────────────────────────────────────────────

function createCollectorDeps(): {
  deps: EventHandlerDeps;
  events: AssistantEvent[];
} {
  const events: AssistantEvent[] = [];
  const deps: EventHandlerDeps = {
    ctx: asConversation({
      conversationId: "conv-meta",
      provider: createMockProvider(
        [new Error("Unexpected provider call")],
        "anthropic",
      ).provider,
      streamThinking: false,
      emitActivityState: () => {},
      markWorkspaceTopLevelDirty: () => {},
      currentTurnSurfaces: [],
    }),
    onEvent: (msg: AssistantEvent) => events.push(msg),
    reqId: "req-meta",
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

function primeState(state: EventHandlerState, toolUseId: string): void {
  state.toolUseIdToName.set(toolUseId, "web_search");
  state.toolCallTimestamps.set(toolUseId, { startedAt: Date.now() });
  state.currentTurnToolUseIds.push(toolUseId);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("tool_result activityMetadata plumbing", () => {
  let state: EventHandlerState;

  beforeEach(() => {
    state = createEventHandlerState();
  });

  test("forwards activityMetadata to the emitted tool_result event", () => {
    const { deps, events } = createCollectorDeps();
    const toolUseId = "toolu_meta_present";
    primeState(state, toolUseId);

    const activityMetadata: ToolActivityMetadata = {
      webSearch: {
        query: "x",
        provider: "tavily",
        resultCount: 0,
        durationMs: 1,
        results: [],
      },
    };

    handleToolResult(state, deps, {
      type: "tool_result",
      toolUseId,
      content: "",
      isError: false,
      activityMetadata,
    });

    const toolResultEvent = events.find(
      (e): e is ToolResultEvent => e.type === "tool_result",
    );
    expect(toolResultEvent).toBeDefined();
    expect(toolResultEvent?.activityMetadata).toEqual(activityMetadata);
  });

  test("omits activityMetadata when the executor did not populate it", () => {
    const { deps, events } = createCollectorDeps();
    const toolUseId = "toolu_meta_absent";
    primeState(state, toolUseId);

    handleToolResult(state, deps, {
      type: "tool_result",
      toolUseId,
      content: "ok",
      isError: false,
    });

    const toolResultEvent = events.find(
      (e): e is ToolResultEvent => e.type === "tool_result",
    );
    expect(toolResultEvent).toBeDefined();
    expect(toolResultEvent?.activityMetadata).toBeUndefined();
  });
});

describe("computer-use screenshot capture", () => {
  test("Bash desktop images stay private and retain invocation order", async () => {
    const state = createEventHandlerState();
    const { deps } = createCollectorDeps();
    for (const id of ["first", "last"]) {
      handleToolUse(state, deps, {
        type: "tool_use",
        id,
        name: "bash",
        input: { command: "assistant clients exec default observe" },
      });
    }
    for (const toolUseId of ["last", "first"]) {
      await handleToolResult(state, deps, {
        type: "tool_result",
        toolUseId,
        computerUseToolName: "computer_use_observe",
        content: "tree",
        isError: false,
        contentBlocks: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "c2NyZWVuc2hvdA==",
            },
          },
        ],
      });
    }
    expect(state.accumulatedToolContentBlocks).toHaveLength(0);
    expect(state.computerUseScreenshotBlocks.size).toBe(2);
    expect(selectFinalComputerUseScreenshotCandidate(state)?.block).toBe(
      state.computerUseScreenshotBlocks.get("last"),
    );
  });
  test("tracks direct and wrapped invocations but excludes their images from ordinary promotion", () => {
    const state = createEventHandlerState();
    const { deps } = createCollectorDeps();

    handleToolUse(state, deps, {
      type: "tool_use",
      id: "direct-call",
      name: "computer_use_click",
      input: { x: 10, y: 20 },
    });
    handleToolUse(state, deps, {
      type: "tool_use",
      id: "wrapped-call",
      name: "skill_execute",
      input: { tool: "computer_use_scroll" },
    });
    handleToolUse(state, deps, {
      type: "tool_use",
      id: "ordinary-call",
      name: "browser_screenshot",
      input: {},
    });
    handleToolResult(state, deps, {
      type: "tool_result",
      toolUseId: "wrapped-call",
      content: "scrolled",
      isError: false,
      contentBlocks: [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: "c2NyZWVuc2hvdA==",
          },
        },
      ],
    });

    expect([...state.computerUseToolNames.keys()]).toEqual([
      "direct-call",
      "wrapped-call",
    ]);
    expect(state.computerUseToolNames).toEqual(
      new Map([
        ["direct-call", "computer_use_click"],
        ["wrapped-call", "computer_use_scroll"],
      ]),
    );
    expect(
      toolImageFilename(
        "image/png",
        state.computerUseToolNames.get("wrapped-call"),
      ),
    ).toBe("computer-use-scroll.png");
    expect(state.computerUseScreenshotBlocks.has("wrapped-call")).toBe(true);
    expect(state.accumulatedToolContentBlocks).toEqual([]);
  });
});

// End-to-end integration coverage for the centralized web_search
// backend-failure normalization layer (ATL-727).
//
// PRs 1-4 built the layer in three places:
//   - `tools/network/web-search-error.ts` — `classifyWebSearchFailure` +
//     `WEB_SEARCH_BACKEND_FAILURE_MESSAGE` + the structured
//     `web_search_backend_failure` log helper.
//   - `daemon/conversation-agent-loop-handlers.ts` — the native
//     `server_tool_complete` handler maps Anthropic backend failures to the
//     friendly copy, dedups per turn (`webSearchBackendFailureNotified`), and
//     gates telemetry on `classification.isBackendFailure`.
//   - `tools/network/web-search.ts` — the app-side `backendFailureResult`
//     helper routes 5xx/network/429 to the same copy.
//
// The single-layer native-handler invariants (friendly copy + isError + empty
// results, raw-detail-logged-not-shown, per-turn dedup, successful-empty
// search) are owned by `native-web-search.test.ts`. This file locks the
// cross-cutting acceptance criteria that file does not cover:
//   - honest continuation (the failure is a recoverable tool_result, not a
//     thrown provider error; the search is never marked successful),
//   - web_fetch DNS failures are NOT conflated with the search backend copy.
//
// It genuinely reuses the shared handler harness in
// `helpers/native-web-search-harness.ts` (the same harness driven by
// `native-web-search.test.ts`); the web_fetch invariant is exercised through
// the same `handleToolResult` path an app-executed fetch tool drives.

beforeAll(async () => {
  await initializeDb();
  // The handler persists tool_result rows against the harness conversation.
  ensureConversationExists("conv-web-search", "cadet");
});

describe("web_search backend-failure end-to-end (ATL-727)", () => {
  let state: EventHandlerState;

  beforeEach(() => {
    state = createEventHandlerState();
  });

  test("backend failure stays an honest, recoverable tool result (not a thrown provider error, never marked successful)", async () => {
    const { deps, events } = createHandlerDeps("req-honesty");

    // A recoverable backend failure flows as a tool_result, so dispatch must
    // resolve without throwing.
    await expect(
      completeNativeWebSearch(state, deps, "tu_honesty", {
        isError: true,
        errorCode: "unavailable",
      }),
    ).resolves.toBeUndefined();

    const result = lastToolResult(events);
    // The search is never silently upgraded to a success.
    expect(result?.isError).toBe(true);
    expect(result?.activityMetadata?.webSearch?.resultCount).toBe(0);
    expect(result?.activityMetadata?.webSearch?.results).toEqual([]);
  });

  test("web_fetch DNS failure is NOT conflated with the web_search backend copy", async () => {
    // The normalization layer keys exclusively on web_search (the native
    // `server_tool_complete` handler and `web-search.ts`). It never inspects
    // `webFetch` metadata. handleToolResult forwards an app-executed tool's
    // `activityMetadata` verbatim, so a web_fetch DNS failure must reach the
    // client with its own copy and acquire NO `webSearch` metadata. Drive that
    // path directly with a DNS-failure fetch result for grimgoods.io.
    const { deps, events, warnings } = createHandlerDeps("req-web-fetch");

    const dnsError =
      'Error: Unable to resolve host "grimgoods.io" (DNS lookup failed)';
    const fetchMetadata: ToolActivityMetadata = {
      webFetch: {
        url: "https://grimgoods.io",
        finalUrl: "https://grimgoods.io",
        status: 0,
        byteCount: 0,
        charCount: 0,
        truncated: false,
        domain: "grimgoods.io",
        redirectCount: 0,
        durationMs: 12,
        errorMessage: dnsError,
      },
    };

    await dispatchAgentEvent(state, deps, {
      type: "tool_use",
      id: "tu_fetch",
      name: "web_fetch",
      input: { url: "https://grimgoods.io" },
    });
    await dispatchAgentEvent(state, deps, {
      type: "tool_result",
      toolUseId: "tu_fetch",
      content: dnsError,
      isError: true,
      activityMetadata: fetchMetadata,
    });

    const result = lastToolResult(events);
    expect(result?.isError).toBe(true);

    // The DNS error keeps its own webFetch copy untouched...
    expect(result?.activityMetadata?.webFetch?.errorMessage).toBe(dnsError);
    // ...and is never rewritten to the search backend copy.
    expect(result?.activityMetadata?.webFetch?.errorMessage).not.toBe(
      WEB_SEARCH_BACKEND_FAILURE_MESSAGE,
    );
    // No webSearch metadata is fabricated for a fetch failure.
    expect(result?.activityMetadata?.webSearch).toBeUndefined();
    // And the web_search backend-failure telemetry never fires for a fetch.
    expect(backendFailureLogs(warnings)).toHaveLength(0);
  });
});
