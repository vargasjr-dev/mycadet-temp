import assert from "node:assert/strict";
import { describe, expect, test } from "bun:test";
import { beforeAll } from "bun:test";
import { beforeEach } from "bun:test";

import { REDACTED_SENTINEL_OPEN } from "@mycadet/service-contracts/redacted-credential";
import pino from "pino";
import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { asConversation } from "../../__tests__/helpers/mock-conversation.js";
import { createMockProvider } from "../../__tests__/helpers/mock-provider.js";
import {
  OPENAI_PROJECT_KEY_REDACTION_MARKER,
  SYNTHETIC_OPAQUE_CREDENTIAL,
  SYNTHETIC_OPENAI_PROJECT_KEY,
} from "../../__tests__/secret-fixtures.js";
import type { ToolActivityMetadata } from "../../api/events/tool-result.js";
import {
  addMessage,
  ensureConversationExists,
  getMessageById,
} from "../../persistence/conversation-crud.js";
import { initializeDb } from "../../persistence/db-init.js";
import type { ContentBlock } from "../../providers/types.js";
import type { ResolvedRevealCandidate } from "../chat-credential-redaction.js";
import type {
  EventHandlerDeps,
  EventHandlerState,
} from "../conversation-agent-loop-handlers.js";
import {
  createEventHandlerState,
  handleToolResult,
} from "../conversation-agent-loop-handlers.js";
import {
  buildPersistedAssistantContent,
  stampThinkingTiming,
} from "../conversation-agent-loop-handlers.js";
import { compareSemver } from "./shared.js";

describe("compareSemver", () => {
  // ── Basic numeric comparison ──────────────────────────────────────
  test("equal versions return 0", () => {
    expect(compareSemver("1.2.3", "1.2.3")).toBe(0);
  });

  test("higher major returns positive", () => {
    expect(compareSemver("2.0.0", "1.0.0")).toBeGreaterThan(0);
  });

  test("lower major returns negative", () => {
    expect(compareSemver("1.0.0", "2.0.0")).toBeLessThan(0);
  });

  test("higher minor returns positive", () => {
    expect(compareSemver("1.3.0", "1.2.0")).toBeGreaterThan(0);
  });

  test("higher patch returns positive", () => {
    expect(compareSemver("1.2.4", "1.2.3")).toBeGreaterThan(0);
  });

  // ── v/V prefix handling ───────────────────────────────────────────
  test("strips v prefix", () => {
    expect(compareSemver("v1.2.3", "1.2.3")).toBe(0);
  });

  test("strips V prefix", () => {
    expect(compareSemver("V1.2.3", "1.2.3")).toBe(0);
  });

  test("compares with mixed v prefix", () => {
    expect(compareSemver("v2.0.0", "1.0.0")).toBeGreaterThan(0);
  });

  // ── Pre-release vs release ────────────────────────────────────────
  test("pre-release sorts lower than release", () => {
    expect(compareSemver("0.6.0-staging.1", "0.6.0")).toBeLessThan(0);
  });

  test("release sorts higher than pre-release", () => {
    expect(compareSemver("0.6.0", "0.6.0-staging.1")).toBeGreaterThan(0);
  });

  test("both without pre-release and same version return 0", () => {
    expect(compareSemver("0.6.0", "0.6.0")).toBe(0);
  });

  // ── Pre-release numeric comparison ────────────────────────────────
  test("staging.1 < staging.2", () => {
    expect(compareSemver("0.6.0-staging.1", "0.6.0-staging.2")).toBeLessThan(0);
  });

  test("staging.10 > staging.2 (numeric, not lexical)", () => {
    expect(
      compareSemver("0.6.0-staging.10", "0.6.0-staging.2"),
    ).toBeGreaterThan(0);
  });

  test("equal pre-release returns 0", () => {
    expect(compareSemver("0.6.0-staging.5", "0.6.0-staging.5")).toBe(0);
  });

  // ── Pre-release lexical comparison ────────────────────────────────
  test("alpha < beta (lexical)", () => {
    expect(compareSemver("1.0.0-alpha", "1.0.0-beta")).toBeLessThan(0);
  });

  test("rc < staging (lexical)", () => {
    expect(compareSemver("1.0.0-rc", "1.0.0-staging")).toBeLessThan(0);
  });

  // ── Pre-release fewer identifiers sorts earlier ───────────────────
  test("fewer pre-release identifiers sorts earlier", () => {
    expect(compareSemver("1.0.0-alpha", "1.0.0-alpha.1")).toBeLessThan(0);
  });

  // ── Mixed numeric vs non-numeric per §11.4.4 ─────────────────────
  test("numeric identifier sorts lower than non-numeric", () => {
    expect(compareSemver("1.0.0-1", "1.0.0-alpha")).toBeLessThan(0);
  });

  test("non-numeric identifier sorts higher than numeric", () => {
    expect(compareSemver("1.0.0-alpha", "1.0.0-1")).toBeGreaterThan(0);
  });

  // ── Multi-segment pre-release ─────────────────────────────────────
  test("multi-segment pre-release comparison", () => {
    expect(
      compareSemver("1.0.0-alpha.beta.1", "1.0.0-alpha.beta.2"),
    ).toBeLessThan(0);
  });

  // ── Hyphenated pre-release identifiers ────────────────────────────
  test("pre-release with multiple hyphens", () => {
    expect(
      compareSemver("1.0.0-pre-release-1", "1.0.0-pre-release-2"),
    ).toBeLessThan(0);
  });

  // ── Different major.minor.patch trumps pre-release ────────────────
  test("higher patch wins regardless of pre-release", () => {
    expect(compareSemver("0.6.1", "0.6.0-staging.99")).toBeGreaterThan(0);
  });

  test("lower patch loses regardless of pre-release absence", () => {
    expect(compareSemver("0.5.9", "0.6.0-staging.1")).toBeLessThan(0);
  });

  // ── Edge cases ────────────────────────────────────────────────────
  test("missing segments default to 0", () => {
    expect(compareSemver("1", "1.0.0")).toBe(0);
  });

  test("two-segment version", () => {
    expect(compareSemver("1.2", "1.2.0")).toBe(0);
  });

  // ── Sort integration ──────────────────────────────────────────────
  test("Array.sort produces correct semver order", () => {
    const versions = [
      "0.6.0",
      "0.6.0-staging.2",
      "0.5.9",
      "0.6.0-staging.10",
      "v0.6.0-staging.1",
      "0.6.1",
    ];
    const sorted = [...versions].sort(compareSemver);
    expect(sorted).toEqual([
      "0.5.9",
      "v0.6.0-staging.1",
      "0.6.0-staging.2",
      "0.6.0-staging.10",
      "0.6.0",
      "0.6.1",
    ]);
  });
});

beforeAll(async () => {
  await initializeDb();
});

let convSeq = 0;
/** Create a real conversation + assistant row carrying `blocks` as content. */
async function seedAssistantMessage(blocks: unknown): Promise<string> {
  const conversationId = `conv-annotate-${++convSeq}`;
  ensureConversationExists(conversationId, undefined);
  const row = await addMessage(
    conversationId,
    "assistant",
    JSON.stringify(blocks),
  );
  return row.id;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeDeps(): EventHandlerDeps {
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
      userMessageInterface: "web",
      assistantMessageInterface: "web",
    },
    applyCompaction: async () => {},
  };
}

function setupState(toolUseId: string): EventHandlerState {
  const state = createEventHandlerState();
  state.lastAssistantMessageId = "msg-1";
  state.toolUseIdToName.set(toolUseId, "web_search");
  state.toolCallTimestamps.set(toolUseId, { startedAt: Date.now() });
  state.currentTurnToolUseIds.push(toolUseId);
  return state;
}

function findBlockById(
  rawContent: ContentBlock[] | string,
  id: string,
): Record<string, unknown> {
  const parsed = z
    .array(jsonObjectSchema)
    .parse(
      typeof rawContent === "string" ? JSON.parse(rawContent) : rawContent,
    );
  const block = parsed.find((b) => b.id === id);
  if (!block) {
    throw new Error(`block ${id} not found`);
  }
  return block;
}

const webSearchActivity: ToolActivityMetadata = {
  webSearch: {
    query: "cadet docs",
    provider: "brave",
    resultCount: 2,
    durationMs: 142,
    results: [
      {
        rank: 1,
        title: "Cadet",
        url: "https://mycadet.ai",
        domain: "mycadet.ai",
      },
      {
        rank: 2,
        title: "Docs",
        url: "https://docs.mycadet.ai",
        domain: "docs.mycadet.ai",
      },
    ],
  },
};

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("annotatePersistedAssistantMessage — activityMetadata", () => {
  test("persists activityMetadata from the live tool_result event onto the tool_use block", async () => {
    // GIVEN a persisted tool_use block for an external web_search tool
    const toolUseId = "tu_web_search";
    const state = setupState(toolUseId);
    state.lastAssistantMessageId = await seedAssistantMessage([
      {
        type: "tool_use",
        id: toolUseId,
        name: "web_search",
        input: { query: "cadet docs" },
      },
    ]);

    // WHEN the tool result lands carrying activityMetadata
    handleToolResult(state, makeDeps(), {
      type: "tool_result",
      toolUseId,
      content: "results",
      isError: false,
      activityMetadata: webSearchActivity,
    });

    // THEN the metadata is stamped on the persisted block verbatim
    const row = getMessageById(state.lastAssistantMessageId!);
    const block = findBlockById(row!.content, toolUseId);
    expect(block._activityMetadata).toEqual(webSearchActivity);
  });

  test("leaves native server_tool_use blocks untouched (stamped at persist time)", async () => {
    // GIVEN an external tool completes (to trigger annotation) AND a native
    // server_tool_use block whose activity was captured at server_tool_complete
    const externalId = "tu_external";
    const nativeId = "srvtu_native_search";
    const state = setupState(externalId);
    state.toolActivityMetadata.set(nativeId, webSearchActivity);
    state.lastAssistantMessageId = await seedAssistantMessage([
      {
        type: "server_tool_use",
        id: nativeId,
        name: "web_search",
        input: { query: "cadet docs" },
      },
      {
        type: "tool_use",
        id: externalId,
        name: "bash",
        input: { command: "ls" },
      },
    ]);

    // WHEN the external tool result lands (no activity of its own)
    handleToolResult(state, makeDeps(), {
      type: "tool_result",
      toolUseId: externalId,
      content: "ok",
      isError: false,
    });

    // THEN the annotate pass does not stamp the server_tool_use block — native
    // activity is stamped earlier by `buildPersistedAssistantContent` (covered
    // in build-persisted-content.test.ts), and the unrelated external tool_use
    // block carries no activity of its own
    const row = getMessageById(state.lastAssistantMessageId!);
    const nativeBlock = findBlockById(row!.content, nativeId);
    expect(nativeBlock._activityMetadata).toBeUndefined();
    const externalBlock = findBlockById(row!.content, externalId);
    expect(externalBlock._activityMetadata).toBeUndefined();
  });

  test("omits activityMetadata when the tool produced none", async () => {
    // GIVEN a non-activity tool
    const toolUseId = "tu_plain";
    const state = setupState(toolUseId);
    state.toolUseIdToName.set(toolUseId, "bash");
    state.lastAssistantMessageId = await seedAssistantMessage([
      {
        type: "tool_use",
        id: toolUseId,
        name: "bash",
        input: { command: "ls" },
      },
    ]);

    // WHEN the result lands with no activityMetadata
    handleToolResult(state, makeDeps(), {
      type: "tool_result",
      toolUseId,
      content: "ok",
      isError: false,
    });

    // THEN no _activityMetadata is written
    const row = getMessageById(state.lastAssistantMessageId!);
    const block = findBlockById(row!.content, toolUseId);
    expect(block._activityMetadata).toBeUndefined();
  });
});

beforeAll(async () => {
  await initializeDb();
});

/** Create a real conversation + assistant row carrying `blocks` as content. */
async function seedRiskAssistantMessage(blocks: unknown): Promise<string> {
  const conversationId = `conv-risk-${++convSeq}`;
  ensureConversationExists(conversationId, undefined);
  const row = await addMessage(
    conversationId,
    "assistant",
    JSON.stringify(blocks),
  );
  return row.id;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function setupRiskState(toolUseId: string): EventHandlerState {
  const state = createEventHandlerState();
  state.lastAssistantMessageId = "msg-1";
  state.toolUseIdToName.set(toolUseId, "bash");
  state.toolCallTimestamps.set(toolUseId, { startedAt: Date.now() });
  state.currentTurnToolUseIds.push(toolUseId);
  return state;
}

function findPersistedToolUse(
  rawContent: ContentBlock[] | string,
  toolUseId: string,
): Record<string, unknown> {
  const parsed = z
    .array(jsonObjectSchema)
    .parse(
      typeof rawContent === "string" ? JSON.parse(rawContent) : rawContent,
    );
  const block = parsed.find((b) => b.type === "tool_use" && b.id === toolUseId);
  if (!block) {
    throw new Error(`tool_use block ${toolUseId} not found`);
  }
  return block;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("annotatePersistedAssistantMessage — risk-option arrays (Phase B)", () => {
  test("persists all 3 risk-option arrays from the live tool_result event", async () => {
    const toolUseId = "tu_persist_full";
    const state = setupRiskState(toolUseId);

    state.lastAssistantMessageId = await seedRiskAssistantMessage([
      {
        type: "tool_use",
        id: toolUseId,
        name: "bash",
        input: { command: "rm -rf /tmp" },
      },
    ]);

    const scopeOptions = [
      { pattern: "exact", label: "exact: rm -rf /tmp" },
      { pattern: "by-program", label: "All rm" },
    ];
    const allowlistOptions = [
      { label: "exact", description: "exact match", pattern: "rm -rf /tmp" },
      { label: "All rm", description: "All rm commands", pattern: "rm *" },
    ];
    const directoryScopeOptions = [
      { scope: "/Users/me/code", label: "in code/" },
      { scope: "everywhere", label: "Everywhere" },
    ];

    handleToolResult(state, makeDeps(), {
      type: "tool_result",
      toolUseId,
      content: "ok",
      isError: false,
      riskLevel: "high",
      riskReason: "Modifies state",
      matchedTrustRuleId: "rule_42",
      riskScopeOptions: scopeOptions,
      riskAllowlistOptions: allowlistOptions,
      riskDirectoryScopeOptions: directoryScopeOptions,
      approvalMode: "prompted",
      approvalReason: "user_approved",
      riskThreshold: "relaxed",
    });

    const row = getMessageById(state.lastAssistantMessageId!);
    const block = findPersistedToolUse(row!.content, toolUseId);
    // Existing scalars still flow through.
    expect(block._riskLevel).toBe("high");
    expect(block._riskReason).toBe("Modifies state");
    expect(block._matchedTrustRuleId).toBe("rule_42");
    expect(block._approvalMode).toBe("prompted");
    expect(block._approvalReason).toBe("user_approved");
    expect(block._riskThreshold).toBe("relaxed");
    // New: 3 risk-option arrays persisted verbatim.
    expect(block._riskScopeOptions).toEqual(scopeOptions);
    expect(block._riskAllowlistOptions).toEqual(allowlistOptions);
    expect(block._riskDirectoryScopeOptions).toEqual(directoryScopeOptions);
  });

  test("omits empty arrays from the persisted block (saves DB space)", async () => {
    const toolUseId = "tu_persist_empty";
    const state = setupRiskState(toolUseId);

    state.lastAssistantMessageId = await seedRiskAssistantMessage([
      {
        type: "tool_use",
        id: toolUseId,
        name: "bash",
        input: { command: "ls" },
      },
    ]);

    handleToolResult(state, makeDeps(), {
      type: "tool_result",
      toolUseId,
      content: "ok",
      isError: false,
      riskLevel: "low",
      riskScopeOptions: [],
      riskAllowlistOptions: [],
      riskDirectoryScopeOptions: [],
    });

    const row = getMessageById(state.lastAssistantMessageId!);
    const block = findPersistedToolUse(row!.content, toolUseId);
    expect(block._riskLevel).toBe("low");
    expect(block._riskScopeOptions).toBeUndefined();
    expect(block._riskAllowlistOptions).toBeUndefined();
    expect(block._riskDirectoryScopeOptions).toBeUndefined();
  });

  test("omits absent (undefined) arrays from the persisted block", async () => {
    // Mirrors classic bash/file tools that don't always emit all 3 arrays —
    // e.g. recall, file_read with riskLevel=low and no allowlist coverage.
    const toolUseId = "tu_persist_absent";
    const state = setupRiskState(toolUseId);

    state.lastAssistantMessageId = await seedRiskAssistantMessage([
      {
        type: "tool_use",
        id: toolUseId,
        name: "recall",
        input: { query: "anything" },
      },
    ]);

    handleToolResult(state, makeDeps(), {
      type: "tool_result",
      toolUseId,
      content: "ok",
      isError: false,
      riskLevel: "low",
      // No risk-option arrays passed at all.
    });

    const row = getMessageById(state.lastAssistantMessageId!);
    const block = findPersistedToolUse(row!.content, toolUseId);
    expect(block._riskLevel).toBe("low");
    expect(block._riskScopeOptions).toBeUndefined();
    expect(block._riskAllowlistOptions).toBeUndefined();
    expect(block._riskDirectoryScopeOptions).toBeUndefined();
  });

  test("partial coverage — only allowlist options present (e.g. tools with classifier but no scope ladder)", async () => {
    const toolUseId = "tu_partial";
    const state = setupRiskState(toolUseId);

    state.lastAssistantMessageId = await seedRiskAssistantMessage([
      {
        type: "tool_use",
        id: toolUseId,
        name: "file_write",
        input: { path: "/tmp/foo.txt" },
      },
    ]);

    const allowlistOptions = [
      { label: "exact", description: "exact match", pattern: "/tmp/foo.txt" },
    ];

    handleToolResult(state, makeDeps(), {
      type: "tool_result",
      toolUseId,
      content: "ok",
      isError: false,
      riskLevel: "medium",
      riskAllowlistOptions: allowlistOptions,
    });

    const row = getMessageById(state.lastAssistantMessageId!);
    const block = findPersistedToolUse(row!.content, toolUseId);
    expect(block._riskLevel).toBe("medium");
    expect(block._riskAllowlistOptions).toEqual(allowlistOptions);
    expect(block._riskScopeOptions).toBeUndefined();
    expect(block._riskDirectoryScopeOptions).toBeUndefined();
  });
});

/**
 * Tests for `buildPersistedAssistantContent` stamping native web-search
 * activity (`_activityMetadata`) onto `server_tool_use` blocks at persist time.
 *
 * Native Anthropic web_search resolves mid-stream — `server_tool_complete`
 * fires before `message_complete` — so the captured activity is available when
 * the content is persisted. Unlike external provider tools, a pure-native turn
 * has no `tool_result` and never runs `annotatePersistedAssistantMessage`, so
 * stamping must happen here or the WebSearchProgressCard is lost on a history
 * reopen. Read-side coverage lives in server-history-render.test.ts.
 */

// ── Imports (after mocks) ─────────────────────────────────────────────────────

beforeAll(async () => {
  await initializeDb();
});

const webSearchActivity__m6: ToolActivityMetadata = {
  webSearch: {
    query: "cadet docs",
    provider: "anthropic-native",
    resultCount: 1,
    durationMs: 88,
    results: [
      {
        rank: 1,
        title: "Cadet",
        url: "https://mycadet.ai",
        domain: "mycadet.ai",
      },
    ],
  },
};

function findBlockById__m7(
  blocks: ContentBlock[],
  id: string,
): Record<string, unknown> {
  const block = blocks.find((b) => "id" in b && b.id === id);
  if (!block) {
    throw new Error(`block ${id} not found`);
  }
  return jsonObjectSchema.parse(block);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("buildPersistedAssistantContent — native activityMetadata", () => {
  let activity: Map<string, ToolActivityMetadata>;

  beforeEach(() => {
    activity = new Map();
  });

  test("stamps captured activity onto a pure-native server_tool_use block", () => {
    // GIVEN a turn whose only tool is a native server_tool_use whose activity
    // was captured at server_tool_complete (no external tool_result, so the
    // annotate pass never runs for this turn)
    const nativeId = "srvtu_native_search";
    activity.set(nativeId, webSearchActivity__m6);
    const rawBlocks: ContentBlock[] = [
      { type: "text", text: "Let me search." },
      {
        type: "server_tool_use",
        id: nativeId,
        name: "web_search",
        input: { query: "cadet docs" },
      },
    ];

    // WHEN the content is built for persistence
    const built = buildPersistedAssistantContent(rawBlocks, [], activity);

    // THEN the server_tool_use block carries the native activity verbatim so it
    // survives a history reopen
    const block = findBlockById__m7(built, nativeId);
    expect(block._activityMetadata).toEqual(webSearchActivity__m6);
  });

  test("leaves a server_tool_use block untouched when no activity was captured", () => {
    // GIVEN a native server_tool_use with no entry in the activity map
    const nativeId = "srvtu_no_activity";
    const rawBlocks: ContentBlock[] = [
      {
        type: "server_tool_use",
        id: nativeId,
        name: "web_search",
        input: { query: "cadet docs" },
      },
    ];

    // WHEN the content is built for persistence
    const built = buildPersistedAssistantContent(rawBlocks, [], activity);

    // THEN no _activityMetadata is written
    const block = findBlockById__m7(built, nativeId);
    expect(block._activityMetadata).toBeUndefined();
  });

  test("does not stamp external tool_use blocks (handled by the annotate pass)", () => {
    // GIVEN an external tool_use block whose id happens to have captured
    // activity (external activity is stamped later in handleToolResult, not here)
    const externalId = "tu_external_search";
    activity.set(externalId, webSearchActivity__m6);
    const rawBlocks: ContentBlock[] = [
      {
        type: "tool_use",
        id: externalId,
        name: "web_search",
        input: { query: "cadet docs" },
      },
    ];

    // WHEN the content is built for persistence
    const built = buildPersistedAssistantContent(rawBlocks, [], activity);

    // THEN the tool_use block is left untouched by this function
    const block = findBlockById__m7(built, externalId);
    expect(block._activityMetadata).toBeUndefined();
  });

  test("does not stamp when no activity map is provided", () => {
    // GIVEN a native server_tool_use block AND no activity map argument
    const nativeId = "srvtu_no_map";
    const rawBlocks: ContentBlock[] = [
      {
        type: "server_tool_use",
        id: nativeId,
        name: "web_search",
        input: { query: "cadet docs" },
      },
    ];

    // WHEN the content is built for persistence without the optional map
    const built = buildPersistedAssistantContent(rawBlocks, []);

    // THEN no _activityMetadata is written
    const block = findBlockById__m7(built, nativeId);
    expect(block._activityMetadata).toBeUndefined();
  });
});

describe("stampThinkingTiming", () => {
  test("stamps internal timing onto thinking blocks by position", () => {
    // GIVEN a turn that interleaves text and two thinking blocks AND the
    // per-block timing captured while streaming (one entry per thinking block,
    // in stream order)
    const content: ContentBlock[] = [
      { type: "thinking", thinking: "first", signature: "s1" },
      { type: "text", text: "answer" },
      { type: "thinking", thinking: "second", signature: "s2" },
    ];
    const timings = [
      { startedAt: 100, completedAt: 250 },
      { startedAt: 400, completedAt: 480 },
    ];

    // WHEN the content is stamped before persistence
    const stamped = stampThinkingTiming(content, timings);

    // THEN each thinking block carries the `_`-prefixed timing for its position
    expect(stamped[0]).toMatchObject({
      type: "thinking",
      _startedAt: 100,
      _completedAt: 250,
    });
    expect(stamped[2]).toMatchObject({
      type: "thinking",
      _startedAt: 400,
      _completedAt: 480,
    });
    // AND the interleaved text block is left untouched
    expect(stamped[1]).toEqual({ type: "text", text: "answer" });
  });

  test("leaves thinking blocks unstamped when no timing was captured", () => {
    // GIVEN thinking content but an empty timing list (thinking streaming was
    // disabled, so no per-block timing was recorded this turn)
    const content: ContentBlock[] = [
      { type: "thinking", thinking: "first", signature: "s1" },
    ];

    // WHEN the content is stamped with no timing
    const stamped = stampThinkingTiming(content, []);

    // THEN the original content is returned unchanged so the UI hides duration,
    // exactly as a tool call with no timing
    expect(stamped).toBe(content);
    expect(stamped[0]).not.toHaveProperty("_startedAt");
  });

  test("stamps only the thinking blocks that have a matching timing entry", () => {
    // GIVEN two thinking blocks but only one captured timing entry (e.g. the
    // second block opened after the timing array was already finalized)
    const content: ContentBlock[] = [
      { type: "thinking", thinking: "first", signature: "s1" },
      { type: "thinking", thinking: "second", signature: "s2" },
    ];
    const timings = [{ startedAt: 100, completedAt: 250 }];

    // WHEN the content is stamped
    const stamped = stampThinkingTiming(content, timings);

    // THEN the first block is stamped and the unmatched second block is left as-is
    expect(stamped[0]).toMatchObject({ _startedAt: 100, _completedAt: 250 });
    expect(stamped[1]).not.toHaveProperty("_startedAt");
  });
});

/**
 * Redaction is unconditional: a route-proven reveal plaintext must stay out
 * of the persisted row, via the `legacyFallbackCandidates` seam.
 */
describe("buildPersistedAssistantContent — persisted-text redaction", () => {
  const openaiCandidate: ResolvedRevealCandidate = {
    service: "openai",
    field: "api_key",
    value: SYNTHETIC_OPENAI_PROJECT_KEY,
  };
  const opaqueCandidate: ResolvedRevealCandidate = {
    service: "acme",
    field: "token",
    value: SYNTHETIC_OPAQUE_CREDENTIAL,
  };

  function persistText(
    text: string,
    legacyFallbackCandidates: readonly ResolvedRevealCandidate[] = [],
  ): string {
    const built = buildPersistedAssistantContent(
      [{ type: "text", text }],
      [],
      undefined,
      legacyFallbackCandidates,
    );
    const [first] = built;
    assert(first?.type === "text", "Expected a text content block");
    return first.text;
  }

  test("emits the legacy marker for a scanner match, never sentinel glyphs", () => {
    const out = persistText(`key: ${SYNTHETIC_OPENAI_PROJECT_KEY}`);

    expect(out).toBe(`key: ${OPENAI_PROJECT_KEY_REDACTION_MARKER}`);
    expect(out).not.toContain(SYNTHETIC_OPENAI_PROJECT_KEY);
    expect(out).not.toContain(REDACTED_SENTINEL_OPEN);
  });

  test("redacts a proven candidate the scanner cannot classify", () => {
    // The opaque value has no scanner-recognizable shape, so the fallback is
    // the only thing standing between it and a raw persisted row.
    const out = persistText(`token: ${SYNTHETIC_OPAQUE_CREDENTIAL}`, [
      opaqueCandidate,
    ]);

    expect(out).not.toContain(SYNTHETIC_OPAQUE_CREDENTIAL);
    expect(out).toContain("<redacted");
    expect(out).not.toContain(REDACTED_SENTINEL_OPEN);
  });

  test("marks the block neutralization-aware in legacy mode too", () => {
    // `renderHistoryContent` neutralizes any block lacking the rider, so a
    // legacy-mode row must still carry it or its own text gets re-scanned.
    const built = buildPersistedAssistantContent(
      [{ type: "text", text: "no secrets here" }],
      [],
    );

    expect(built[0]).toHaveProperty("_redactionVersion", 2);
  });

  test("a proven candidate the scanner CAN classify flattens to the generic marker", () => {
    // The legacy marker never carries a vault identity — no chips.
    const out = persistText(`key: ${SYNTHETIC_OPENAI_PROJECT_KEY}`, [
      openaiCandidate,
    ]);

    expect(out).toBe('key: <redacted type="Credential" />');
  });
});

/**
 * A `send_user_message` call carries text a user reads, so it is redacted at
 * persist time like any other. Redacting only on the read-side projection
 * would leave the secret in SQLite and in every reader that walks the raw row.
 */
