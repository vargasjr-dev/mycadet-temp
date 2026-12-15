import assert from "node:assert/strict";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { REDACTED_SENTINEL_OPEN } from "@mycadet/service-contracts/redacted-credential";
import pino from "pino";
import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { asConversation } from "../../__tests__/helpers/mock-conversation.js";
import { createMockProvider } from "../../__tests__/helpers/mock-provider.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import {
  OPENAI_PROJECT_KEY_REDACTION_MARKER,
  SYNTHETIC_OPAQUE_CREDENTIAL,
  SYNTHETIC_OPENAI_PROJECT_KEY,
} from "../../__tests__/secret-fixtures.js";
import type { AnsweredQuestion } from "../../api/events/question-answered.js";
import type {
  ToolActivityMetadata,
  WebFetchMetadata,
} from "../../api/events/tool-result.js";
import type { AssistantEvent } from "../../api/index.js";
import {
  getAttachmentsForMessage,
  linkAttachmentToMessage,
  uploadAttachment,
} from "../../persistence/attachments-store.js";
import {
  addMessage,
  createConversation,
  ensureConversationExists,
  getMessageById,
} from "../../persistence/conversation-crud.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import type { ContentBlock } from "../../providers/types.js";
import { setBroadcastOverrideForTesting } from "../../runtime/assistant-event-hub.js";
import type { ResolvedRevealCandidate } from "../chat-credential-redaction.js";
import type {
  EventHandlerDeps,
  EventHandlerState,
} from "../conversation-agent-loop-handlers.js";
import {
  buildPersistedAssistantContent,
  createEventHandlerState,
  handleToolResult,
  stampThinkingTiming,
} from "../conversation-agent-loop-handlers.js";
import {
  compareSemver,
  renderHistoryContent,
  requestSecretStandalone,
} from "./shared.js";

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
 * reopen. The renderHistoryContent tests below cover the read path.
 */

// ── Imports (after mocks) ─────────────────────────────────────────────────────

beforeAll(async () => {
  await initializeDb();
});

const nativeWebSearchActivity: ToolActivityMetadata = {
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

function findBlockParsed(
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
    activity.set(nativeId, nativeWebSearchActivity);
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
    const block = findBlockParsed(built, nativeId);
    expect(block._activityMetadata).toEqual(nativeWebSearchActivity);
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
    const block = findBlockParsed(built, nativeId);
    expect(block._activityMetadata).toBeUndefined();
  });

  test("does not stamp external tool_use blocks (handled by the annotate pass)", () => {
    // GIVEN an external tool_use block whose id happens to have captured
    // activity (external activity is stamped later in handleToolResult, not here)
    const externalId = "tu_external_search";
    activity.set(externalId, nativeWebSearchActivity);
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
    const block = findBlockParsed(built, externalId);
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
    const block = findBlockParsed(built, nativeId);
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

/**
 * Verifies the channel gate in `requestSecretStandalone`: a prompt scoped to
 * a conversation whose channel cannot render dynamic UI (slack, telegram, …)
 * must resolve immediately with `unsupported_channel` instead of broadcasting
 * a `secret_request` that no surface can render — which would otherwise sit
 * pending until it times out and get misreported as a user cancellation.
 */

describe("requestSecretStandalone channel gate", () => {
  afterAll(() => setBroadcastOverrideForTesting());
  let broadcastMessages: AssistantEvent[] = [];
  const _piStore = new Map<string, { rpcResolve?: (value: unknown) => void }>();
  // Controls the gateway mint result for the collection-link fallback.
  let gatewayMintResult: unknown;
  let gatewayMintCalls: Array<{ method: string; params: unknown }> = [];
  // Controls what the conversation registry returns for the test conversation.
  // The shape only needs the capability fields `conversationSupportsDynamicUi`
  // projects — the real projection is a dependency-free leaf and runs unmocked.
  let registeredConversation:
    | {
        currentTurnChannelCapabilities?: { supportsDynamicUi: boolean };
        channelCapabilities?: { supportsDynamicUi: boolean };
      }
    | undefined;
  beforeAll(async () => {
    // A short permission timeout keeps a leaked prompt from lingering; the default
    // `secretDetection.allowOneTimeSend` (false) drives the broadcast field.
    setConfig("timeouts", { secretPromptTimeoutSec: 0.01 });

    setBroadcastOverrideForTesting((msg: AssistantEvent) =>
      broadcastMessages.push(msg),
    );

    const pendingInteractions =
      await import("../../runtime/pending-interactions.js");
    mock.module("../../runtime/pending-interactions.js", () => ({
      ...pendingInteractions,
      register: (id: string, entry: object) => _piStore.set(id, entry),
      resolvePendingInteraction: (id: string) => {
        const e = _piStore.get(id);
        _piStore.delete(id);
        return e;
      },
      get: (id: string) => _piStore.get(id),
      getAll: () => [..._piStore.values()],
      getByConversation: () => [],
      getByKind: () => [],
      removeByConversation: () => {},
      clear: () => _piStore.clear(),
    }));

    mock.module("../../ipc/gateway-client.js", () => ({
      ipcCall: async (method: string, params?: unknown) => {
        gatewayMintCalls.push({ method, params });
        return gatewayMintResult;
      },
    }));

    mock.module("../conversation-registry.js", () => ({
      findConversation: (conversationId: string | undefined) =>
        conversationId === "conv-1" ? registeredConversation : undefined,
    }));
  });
  beforeEach(() => {
    broadcastMessages = [];
    _piStore.clear();
    registeredConversation = undefined;
    gatewayMintResult = undefined;
    gatewayMintCalls = [];
  });

  test("short-circuits with unsupported_channel for a non-dynamic-UI conversation", async () => {
    // GIVEN the target conversation's channel cannot render dynamic UI and
    // the gateway cannot mint a collection link (unreachable)
    registeredConversation = {
      channelCapabilities: { supportsDynamicUi: false },
    };

    // WHEN a standalone prompt is scoped to that conversation
    const result = await requestSecretStandalone({
      service: "stripe",
      field: "api_key",
      label: "Stripe API Key",
      conversationId: "conv-1",
    });

    // THEN it fails fast without broadcasting or registering anything
    expect(result.value).toBeNull();
    expect(result.error).toBe("unsupported_channel");
    expect(result.collectionUrl).toBeUndefined();
    expect(broadcastMessages).toHaveLength(0);
    expect(_piStore.size).toBe(0);
  });

  test("returns a one-time collection link when the gateway can mint one", async () => {
    // GIVEN a non-dynamic-UI conversation and a gateway that mints links
    registeredConversation = {
      channelCapabilities: { supportsDynamicUi: false },
    };
    gatewayMintResult = {
      ok: true,
      token: "tok",
      url: "https://x.test/assistant/credentials/enter?token=tok",
      expiresAt: 1234,
    };

    // WHEN a standalone prompt is scoped to that conversation
    const result = await requestSecretStandalone({
      service: "stripe",
      field: "api_key",
      label: "Stripe API Key",
      conversationId: "conv-1",
    });

    // THEN the result carries the link (still no broadcast, nothing pending)
    expect(result.value).toBeNull();
    expect(result.error).toBe("unsupported_channel");
    expect(result.collectionUrl).toBe(
      "https://x.test/assistant/credentials/enter?token=tok",
    );
    expect(result.collectionExpiresAt).toBe(1234);
    expect(broadcastMessages).toHaveLength(0);
    expect(_piStore.size).toBe(0);
    expect(gatewayMintCalls).toEqual([
      {
        method: "create_credential_request",
        params: {
          service: "stripe",
          field: "api_key",
          label: "Stripe API Key",
        },
      },
    ]);
  });

  test("carries the credential policy onto the gateway row at mint time", async () => {
    // GIVEN a non-dynamic-UI conversation and a prompt carrying policy
    registeredConversation = {
      channelCapabilities: { supportsDynamicUi: false },
    };
    gatewayMintResult = {
      ok: true,
      token: "tok",
      url: "https://x.test/assistant/credentials/enter#token=tok",
      expiresAt: 1234,
    };

    // WHEN the standalone prompt carries policy fields
    await requestSecretStandalone({
      service: "stripe",
      field: "api_key",
      label: "Stripe API Key",
      purpose: "Billing lookups",
      allowedTools: ["make_authenticated_request"],
      allowedDomains: ["api.stripe.com"],
      injectionTemplates: [
        { hostPattern: "api.stripe.com", injectionType: "header" },
      ],
      conversationId: "conv-1",
    });

    // THEN the mint call carries the policy as JSON for the gateway row
    expect(gatewayMintCalls).toHaveLength(1);
    const params = z
      .looseObject({ policyJson: z.string().optional() })
      .parse(gatewayMintCalls[0]!.params);
    expect(JSON.parse(params.policyJson ?? "{}")).toEqual({
      usageDescription: "Billing lookups",
      allowedTools: ["make_authenticated_request"],
      allowedDomains: ["api.stripe.com"],
      injectionTemplates: [
        { hostPattern: "api.stripe.com", injectionType: "header" },
      ],
    });
  });

  test("falls back to a plain unsupported_channel when minting is refused", async () => {
    // GIVEN the gateway refuses to mint (no public URL)
    registeredConversation = {
      channelCapabilities: { supportsDynamicUi: false },
    };
    gatewayMintResult = { ok: false, error: "no_public_base_url" };

    // WHEN a standalone prompt is scoped to that conversation
    const result = await requestSecretStandalone({
      service: "stripe",
      field: "api_key",
      label: "Stripe API Key",
      conversationId: "conv-1",
    });

    // THEN the plain unsupported_channel failure stands
    expect(result.error).toBe("unsupported_channel");
    expect(result.collectionUrl).toBeUndefined();
  });

  test("broadcasts for a conversation whose channel supports dynamic UI", async () => {
    // GIVEN the target conversation's channel renders dynamic UI
    registeredConversation = {
      channelCapabilities: { supportsDynamicUi: true },
    };

    // WHEN a standalone prompt is scoped to that conversation
    const promise = requestSecretStandalone({
      service: "stripe",
      field: "api_key",
      label: "Stripe API Key",
      conversationId: "conv-1",
    });

    // THEN the secret_request is broadcast
    expect(broadcastMessages).toHaveLength(1);
    expect(broadcastMessages[0]!.type).toBe("secret_request");

    // Settle the pending prompt so the test does not leak a timer.
    const entry = [..._piStore.values()][0];
    entry?.rpcResolve?.({ value: "v", delivery: "store" });
    await promise;
  });

  test("mints a collection link for a conversation-less prompt (headless exec)", async () => {
    /**
     * A prompt with no conversationId (Doctor's `run_assistant_cli`, a bare
     * shell) has no surface that can render it: clients drop
     * conversation-scoped events without a conversationId and
     * `/v1/pending-interactions` is keyed by conversation. Broadcasting would
     * only sit until the permission timeout, so it must fail fast into the
     * collection-link fallback.
     */
    gatewayMintResult = {
      ok: true,
      token: "tok",
      url: "https://x.test/assistant/credentials/enter#token=tok",
      expiresAt: 1234,
    };

    // WHEN a standalone prompt carries no conversationId
    const result = await requestSecretStandalone({
      service: "stripe",
      field: "api_key",
      label: "Stripe API Key",
    });

    // THEN nothing is broadcast or registered and the link is returned
    expect(broadcastMessages).toHaveLength(0);
    expect(_piStore.size).toBe(0);
    expect(result.error).toBe("unsupported_channel");
    expect(result.collectionUrl).toBe(
      "https://x.test/assistant/credentials/enter#token=tok",
    );
    expect(gatewayMintCalls).toHaveLength(1);
  });

  test("broadcasts when the conversation is not loaded in the registry", async () => {
    /**
     * A conversationId that resolves to no live conversation (e.g. the daemon
     * restarted between the CLI reading __CONVERSATION_ID and the prompt) must
     * not be treated as unsupported — the broadcast still reaches any
     * connected desktop/web client.
     */
    // GIVEN no conversation is registered for the id
    registeredConversation = undefined;

    // WHEN a standalone prompt is scoped to the unknown conversation
    const promise = requestSecretStandalone({
      service: "stripe",
      field: "api_key",
      label: "Stripe API Key",
      conversationId: "conv-1",
    });

    // THEN the secret_request is broadcast
    expect(broadcastMessages).toHaveLength(1);

    const entry = [..._piStore.values()][0];
    entry?.rpcResolve?.({ value: "v", delivery: "store" });
    await promise;
  });
});

describe("renderHistoryContent sentinel forgery guard", () => {
  const FORGED = "\u3014redacted:GitHub Token:github-app:pem\u3015";

  test("neutralizes sentinel-shaped text in blocks without the redaction rider (pre-feature rows)", () => {
    const output = renderHistoryContent([
      { type: "text", text: `quoted: ${FORGED}` },
    ]);
    // The word joiner breaks the chip regex; text is otherwise unchanged.
    expect(output.textSegments[0]).toBe(
      `quoted: \u3014\u2060redacted:GitHub Token:github-app:pem\u3015`,
    );
  });

  test("passes sentinels through verbatim when the block carries the redaction rider", () => {
    const output = renderHistoryContent([
      { type: "text", text: `key: ${FORGED}`, _redactionVersion: 2 },
    ]);
    expect(output.textSegments[0]).toBe(`key: ${FORGED}`);
  });

  test("rider-less text without sentinels is untouched", () => {
    const output = renderHistoryContent([
      { type: "text", text: "ordinary history text" },
    ]);
    expect(output.textSegments[0]).toBe("ordinary history text");
  });
});

describe("renderHistoryContent", () => {
  test("renders text-only content unchanged", () => {
    const output = renderHistoryContent([
      { type: "text", text: "hello " },
      { type: "text", text: "world" },
    ]);
    expect(output.text).toBe("hello world");
    expect(output.toolCalls).toEqual([]);
  });

  test("renders file attachments for attachment-only turns", () => {
    const output = renderHistoryContent([
      {
        type: "file",
        source: {
          type: "base64",
          media_type: "application/pdf",
          filename: "spec.pdf",
          data: Buffer.from("hello").toString("base64"),
        },
        extracted_text: "Important requirement from the attachment.",
      },
    ]);

    expect(output.text).toContain("[File attachment] spec.pdf");
    expect(output.text).toContain("type=application/pdf");
    expect(output.text).toContain("size=5 B");
    expect(output.text).toContain(
      "Attachment text: Important requirement from the attachment.",
    );
  });

  test("skips image attachment placeholder text (images sent as separate attachments)", () => {
    const output = renderHistoryContent([
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: Buffer.from("hello").toString("base64"),
        },
      },
    ]);

    expect(output.text).toBe("");
  });

  test("appends attachment lines after text content", () => {
    const output = renderHistoryContent([
      { type: "text", text: "please review the file" },
      {
        type: "file",
        source: {
          type: "base64",
          media_type: "text/plain",
          filename: "notes.txt",
          data: Buffer.from("hello").toString("base64"),
        },
      },
    ]);

    expect(output.text).toContain(
      "please review the file\n[File attachment] notes.txt",
    );
  });

  test("emits attachment:N entries in contentOrder for interleaved file blocks", () => {
    const output = renderHistoryContent([
      { type: "text", text: "first paragraph" },
      {
        type: "file",
        source: {
          type: "base64",
          media_type: "text/markdown",
          filename: "dream-015.md",
          data: Buffer.from("a").toString("base64"),
        },
        _attachmentId: "att-015",
      },
      {
        type: "file",
        source: {
          type: "base64",
          media_type: "text/markdown",
          filename: "dream-016.md",
          data: Buffer.from("b").toString("base64"),
        },
        _attachmentId: "att-016",
      },
      { type: "text", text: "trailing paragraph" },
    ]);

    expect(output.contentOrder).toEqual([
      "text:0",
      "attachment:0",
      "attachment:1",
      "text:1",
    ]);
    expect(output.attachments).toEqual([
      {
        attachmentId: "att-015",
        filename: "dream-015.md",
        mimeType: "text/markdown",
        sizeBytes: 1,
      },
      {
        attachmentId: "att-016",
        filename: "dream-016.md",
        mimeType: "text/markdown",
        sizeBytes: 1,
      },
    ]);
    // Trailing-segment summary is preserved for legacy channel-reply
    // delivery (Slack/Telegram outbound text) and iOS rehydrate.
    expect(output.textSegments[1]).toContain("[File attachment] dream-015.md");
  });

  test("an image block's _attachmentId contributes no attachment ref", () => {
    // Chip positioning joins DB attachment rows against the refs collected
    // here, and only `file` blocks are collected. An image carrying the same
    // internal id must stay out of that join, or a user upload would gain a
    // second, duplicate chip.
    const output = renderHistoryContent([
      { type: "text", text: "what is this" },
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/jpeg",
          data: Buffer.from("img").toString("base64"),
        },
        _attachmentId: "att-image-1",
      },
    ]);

    expect(output.attachments).toEqual([]);
    expect(output.contentOrder).toEqual(["text:0"]);
  });

  test("omits attachmentId when file block has no _attachmentId", () => {
    const output = renderHistoryContent([
      {
        type: "file",
        source: {
          type: "base64",
          media_type: "application/pdf",
          filename: "legacy.pdf",
          data: Buffer.from("x").toString("base64"),
        },
      },
    ]);

    // attachment:0 marks the file's inline position; text:0 follows because
    // the legacy summary append (for Slack/iOS) opens a trailing segment.
    expect(output.contentOrder).toEqual(["attachment:0", "text:0"]);
    expect(output.attachments).toEqual([
      {
        filename: "legacy.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1,
      },
    ]);
  });

  test("falls back to string conversion for non-array content", () => {
    expect(renderHistoryContent("raw string").text).toBe("raw string");
    expect(renderHistoryContent(null).text).toBe("");
    expect(renderHistoryContent(undefined).text).toBe("");
    expect(renderHistoryContent(42).text).toBe("42");
  });

  test("unwraps complete legacy external_content envelopes for plain string content", () => {
    const output = renderHistoryContent(
      '<external_content source="slack">\nVisible Slack text\n</external_content>',
    );

    expect(output.text).toBe("Visible Slack text");
    expect(output.textSegments).toEqual(["Visible Slack text"]);
    expect(output.contentOrder).toEqual(["text:0"]);
  });

  test("unwraps complete legacy external_content envelopes in text blocks", () => {
    const output = renderHistoryContent([
      {
        type: "text",
        text: '<external_content source="slack">\nVisible block text\n</external_content>',
      },
      { type: "text", text: "Plain follow-up." },
    ]);

    expect(output.text).toBe("Visible block text Plain follow-up.");
    expect(output.textSegments).toEqual([
      "Visible block text Plain follow-up.",
    ]);
    expect(output.contentOrder).toEqual(["text:0"]);
  });

  test("leaves malformed or mixed external_content text unchanged", () => {
    const malformed =
      '<external_content source="slack">Visible text</external_content>';
    const mixed =
      'prefix <external_content source="slack">\nVisible text\n</external_content>';

    const malformedOutput = renderHistoryContent([
      { type: "text", text: malformed },
    ]);
    expect(malformedOutput.text).toBe(malformed);
    expect(malformedOutput.textSegments).toEqual([malformed]);

    const mixedOutput = renderHistoryContent(mixed);
    expect(mixedOutput.text).toBe(mixed);
    expect(mixedOutput.textSegments).toEqual([mixed]);
  });

  test("preserves JSON object content as JSON string", () => {
    expect(renderHistoryContent({ foo: "bar" }).text).toBe('{"foo":"bar"}');
  });

  test("extracts tool_use blocks into toolCalls", () => {
    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_1",
        name: "web_fetch",
        input: { url: "https://example.com" },
      },
    ]);

    expect(output.text).toBe("");
    expect(output.toolCalls).toEqual([
      { id: "tu_1", name: "web_fetch", input: { url: "https://example.com" } },
    ]);
    expect(output.toolCallsBeforeText).toBe(true);
  });

  test("pairs tool_result with matching tool_use by id", () => {
    const output = renderHistoryContent([
      { type: "tool_use", id: "tu_1", name: "bash", input: { command: "ls" } },
      {
        type: "tool_result",
        tool_use_id: "tu_1",
        content: "file1.txt\nfile2.txt",
        is_error: false,
      },
    ]);

    expect(output.toolCalls).toEqual([
      {
        id: "tu_1",
        name: "bash",
        input: { command: "ls" },
        result: "file1.txt\nfile2.txt",
        isError: false,
      },
    ]);
  });

  test("projects a persisted errorCode onto the paired tool call", () => {
    // The daemon persists `errorCode` on the stored tool_result block so a
    // reopened history row can re-derive an error-specific surface (e.g. the
    // inline Connect Claude card from `acp_claude_oauth_missing`) instead of it
    // living only on the transient live event.
    const output = renderHistoryContent([
      { type: "tool_use", id: "tu_1", name: "acp_spawn", input: {} },
      {
        type: "tool_result",
        tool_use_id: "tu_1",
        content: "claude-agent-acp needs a Claude OAuth token",
        is_error: true,
        errorCode: "acp_claude_oauth_missing",
      },
    ]);

    expect(output.toolCalls[0].isError).toBe(true);
    expect(output.toolCalls[0].errorCode).toBe("acp_claude_oauth_missing");
  });

  test("emits the attachment id for a workspace_ref tool-result image", async () => {
    // "aGVsbG8=" = "hello" — a stand-in for screenshot bytes.
    const stored = await uploadAttachment("shot.png", "image/png", "aGVsbG8=");
    const output = renderHistoryContent([
      { type: "tool_use", id: "tu_1", name: "browser_screenshot", input: {} },
      {
        type: "tool_result",
        tool_use_id: "tu_1",
        content: "captured",
        is_error: false,
        contentBlocks: [
          {
            type: "image",
            source: {
              type: "workspace_ref",
              media_type: "image/png",
              attachmentId: stored.id,
              sizeBytes: 5,
            },
          },
        ],
      },
    ]);

    // Referenced media emits its attachment id so clients fetch the bytes by
    // id on render instead of inlining base64 into the history wire; the
    // base64 fields stay empty for referenced images.
    expect(output.toolCalls[0].imageAttachmentIds).toEqual([stored.id]);
    expect(output.toolCalls[0].imageDataList).toBeUndefined();
    expect(output.toolCalls[0].imageData).toBeUndefined();
  });

  test("resolves an inline base64 tool-result image without an id", () => {
    const output = renderHistoryContent([
      { type: "tool_use", id: "tu_1", name: "browser_screenshot", input: {} },
      {
        type: "tool_result",
        tool_use_id: "tu_1",
        content: "captured",
        is_error: false,
        contentBlocks: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "aGVsbG8=",
            },
          },
        ],
      },
    ]);

    // Legacy inline base64 (no workspace reference) still resolves to the
    // base64 wire fields and carries no attachment id.
    expect(output.toolCalls[0].imageDataList).toEqual(["aGVsbG8="]);
    expect(output.toolCalls[0].imageData).toBe("aGVsbG8=");
    expect(output.toolCalls[0].imageAttachmentIds).toBeUndefined();
  });

  test("marks error tool results", () => {
    const output = renderHistoryContent([
      { type: "tool_use", id: "tu_1", name: "bash", input: { command: "bad" } },
      {
        type: "tool_result",
        tool_use_id: "tu_1",
        content: "command not found",
        is_error: true,
      },
    ]);

    expect(output.toolCalls).toEqual([
      {
        id: "tu_1",
        name: "bash",
        input: { command: "bad" },
        result: "command not found",
        isError: true,
      },
    ]);
  });

  test("omits id when the tool_use block carries none", () => {
    const output = renderHistoryContent([
      { type: "tool_use", name: "bash", input: { command: "ls" } },
    ]);

    // No provider id on the block — emit the entry without an `id` rather than
    // materializing an empty string, so clients fall back to a synthesized id.
    expect(output.toolCalls).toEqual([
      { name: "bash", input: { command: "ls" } },
    ]);
    expect(output.toolCalls[0]).not.toHaveProperty("id");
  });

  test("carries the provider id for server_tool_use blocks", () => {
    const output = renderHistoryContent([
      {
        type: "server_tool_use",
        id: "srvtu_1",
        name: "web_search",
        input: { query: "cadet" },
      },
    ]);

    expect(output.toolCalls).toEqual([
      { id: "srvtu_1", name: "web_search", input: { query: "cadet" } },
    ]);
  });

  test("synthesizes a positional id when a tool_use lacks a provider id", () => {
    const output = renderHistoryContent(
      [
        { type: "tool_use", name: "bash", input: { command: "ls" } },
        { type: "tool_use", name: "bash", input: { command: "pwd" } },
      ],
      undefined,
      "msg-1",
    );

    // Same positional scheme the web client used to synthesize, so snapshot and
    // stream tool calls stay keyed consistently and the client can drop its own
    // fallback once it no longer skews ahead of the daemon.
    expect(output.toolCalls.map((tc) => tc.id)).toEqual([
      "tool-history-msg-1-0",
      "tool-history-msg-1-1",
    ]);
  });

  test("keeps the provider id and only synthesizes for blocks missing one", () => {
    const output = renderHistoryContent(
      [
        {
          type: "tool_use",
          id: "tu_1",
          name: "bash",
          input: { command: "ls" },
        },
        { type: "tool_use", name: "bash", input: { command: "pwd" } },
      ],
      undefined,
      "msg-1",
    );

    expect(output.toolCalls.map((tc) => tc.id)).toEqual([
      "tu_1",
      "tool-history-msg-1-1",
    ]);
  });

  // ── Persisted risk-option ladders (Phase B of conflation track) ─────────────

  test("hydrates persisted _risk*Options annotations onto tool calls", () => {
    // Mirrors what `annotatePersistedAssistantMessage` writes to the DB so the
    // rule editor's chip ladder survives chat-history reload. Without these,
    // hydrated chips fall back to the synthesized `*` allowlist (see web's
    // `synthesizeFallbackOption` in RuleEditorModal.tsx).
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

    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_1",
        name: "bash",
        input: { command: "rm -rf /tmp" },
        _riskLevel: "high",
        _matchedTrustRuleId: "rule_42",
        _riskScopeOptions: scopeOptions,
        _riskAllowlistOptions: allowlistOptions,
        _riskDirectoryScopeOptions: directoryScopeOptions,
      },
    ]);

    const [entry] = output.toolCalls;
    expect(entry.riskLevel).toBe("high");
    expect(entry.matchedTrustRuleId).toBe("rule_42");
    expect(entry.riskScopeOptions).toEqual(scopeOptions);
    expect(entry.riskAllowlistOptions).toEqual(allowlistOptions);
    expect(entry.riskDirectoryScopeOptions).toEqual(directoryScopeOptions);
  });

  // ── Persisted tool activity (web_search / web_fetch) ────────────────────────

  test("hydrates persisted _activityMetadata onto a tool_use block", () => {
    // Mirrors what `annotatePersistedAssistantMessage` writes so the activity
    // card survives a history reopen instead of degrading to plain text.
    const activityMetadata: ToolActivityMetadata = {
      webSearch: {
        query: "cadet docs",
        provider: "brave",
        resultCount: 1,
        durationMs: 120,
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

    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_1",
        name: "web_search",
        input: { query: "cadet docs" },
        _activityMetadata: activityMetadata,
      },
    ]);

    expect(output.toolCalls[0].activityMetadata).toEqual(activityMetadata);
  });

  test("hydrates persisted _activityMetadata onto a server_tool_use block", () => {
    const activityMetadata: ToolActivityMetadata = {
      webSearch: {
        query: "native search",
        provider: "anthropic-native",
        resultCount: 0,
        durationMs: 80,
        results: [],
      },
    };

    const output = renderHistoryContent([
      {
        type: "server_tool_use",
        id: "srvtu_1",
        name: "web_search",
        input: { query: "native search" },
        _activityMetadata: activityMetadata,
      },
    ]);

    expect(output.toolCalls[0].activityMetadata).toEqual(activityMetadata);
  });

  // ── Persisted answered ask_question ────────────────────────────────────────

  test("hydrates a persisted _answeredQuestion onto its tool_use block", () => {
    // Mirrors what the daemon stamps when an `ask_question` prompt settles, so
    // the answered card rehydrates on a reopened conversation instead of the
    // user's decision disappearing with the interactive prompt.
    const answeredQuestion: AnsweredQuestion = {
      requestId: "req-1",
      questions: [
        {
          id: "q1",
          question: "Which Alice?",
          options: [
            { id: "alice_work", label: "Alice (work)" },
            { id: "alice_personal", label: "Alice (personal)" },
          ],
        },
      ],
      responses: [
        { questionId: "q1", decision: "option", optionId: "alice_work" },
      ],
      overall: "completed",
    };

    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_q",
        name: "ask_question",
        input: { questions: [{ question: "Which Alice?" }] },
        _answeredQuestion: answeredQuestion,
      },
    ]);

    expect(output.toolCalls[0].answeredQuestion).toEqual(answeredQuestion);
  });

  test("hydrates a free-text answer verbatim", () => {
    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_q",
        name: "ask_question",
        input: {},
        _answeredQuestion: {
          requestId: "req-2",
          questions: [{ id: "q1", question: "Which fruit?", options: [] }],
          responses: [
            { questionId: "q1", decision: "free_text", text: "Cherry" },
          ],
          overall: "completed",
        },
      },
    ]);

    expect(output.toolCalls[0].answeredQuestion?.responses).toEqual([
      { questionId: "q1", decision: "free_text", text: "Cherry" },
    ]);
  });

  test("leaves answeredQuestion absent on rows that predate the annotation", () => {
    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_q",
        name: "ask_question",
        input: { questions: [{ question: "Which Alice?" }] },
      },
    ]);

    expect(output.toolCalls[0].answeredQuestion).toBeUndefined();
  });

  test("ignores a malformed _answeredQuestion annotation", () => {
    // The card renders these contents directly, so a rider that does not match
    // the schema must degrade to no card rather than a crashing render.
    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_q",
        name: "ask_question",
        input: {},
        _answeredQuestion: { requestId: "req-3", overall: "sideways" },
      },
    ]);

    expect(output.toolCalls[0].answeredQuestion).toBeUndefined();
  });

  test("ignores non-object _activityMetadata annotations", () => {
    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_1",
        name: "web_search",
        input: { query: "x" },
        _activityMetadata: "not an object",
      },
    ]);

    expect(output.toolCalls[0].activityMetadata).toBeUndefined();
  });

  test("hydrates persisted recall and remember activity", () => {
    const recall: ToolActivityMetadata = {
      recall: {
        query: "launch plan",
        depth: "standard",
        sources: ["memory", "workspace"],
        answer: "The launch moved to Friday.",
        evidence: [
          {
            source: "workspace",
            title: "notes/launch.md",
            locator: "notes/launch.md:4",
            excerpt: "Launch moves to Friday.",
          },
        ],
        searchedSources: [
          { source: "memory", status: "searched", evidenceCount: 0 },
          {
            source: "workspace",
            status: "degraded",
            evidenceCount: 1,
            error: "index stale",
          },
        ],
      },
    };
    const remember: ToolActivityMetadata = {
      remember: { facts: ["Prefers window seats"] },
    };

    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_1",
        name: "recall",
        input: { query: "launch plan" },
        _activityMetadata: recall,
      },
      {
        type: "tool_use",
        id: "tu_2",
        name: "remember",
        input: { content: "Prefers window seats" },
        _activityMetadata: remember,
      },
    ]);

    expect(output.toolCalls[0].activityMetadata).toEqual(recall);
    expect(output.toolCalls[1].activityMetadata).toEqual(remember);
  });

  test("drops a malformed activity entry and keeps a valid sibling", () => {
    const webFetch: WebFetchMetadata = {
      url: "https://example.com",
      finalUrl: "https://example.com",
      status: 200,
      byteCount: 1024,
      charCount: 900,
      truncated: false,
      domain: "example.com",
      redirectCount: 0,
      durationMs: 40,
    };
    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_1",
        name: "web_fetch",
        input: { url: "https://example.com" },
        _activityMetadata: {
          webSearch: { query: "x", results: "not a list" },
          webFetch,
        },
      },
      {
        type: "server_tool_use",
        id: "tu_2",
        name: "web_search",
        input: { query: "x" },
        _activityMetadata: { webSearch: { query: 42 } },
      },
    ]);

    expect(output.toolCalls[0].activityMetadata).toEqual({ webFetch });
    expect(output.toolCalls[1].activityMetadata).toBeUndefined();
  });

  test("ignores non-array _risk*Options annotations", () => {
    // Defensive: a malformed persisted block should not throw or coerce.
    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_1",
        name: "bash",
        input: { command: "ls" },
        _riskLevel: "low",
        _riskScopeOptions: "not an array",
        _riskAllowlistOptions: { not: "an array" },
        _riskDirectoryScopeOptions: 42,
      },
    ]);

    const [entry] = output.toolCalls;
    expect(entry.riskLevel).toBe("low");
    expect(entry.riskScopeOptions).toBeUndefined();
    expect(entry.riskAllowlistOptions).toBeUndefined();
    expect(entry.riskDirectoryScopeOptions).toBeUndefined();
  });

  test("omits absent _risk*Options annotations", () => {
    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_1",
        name: "bash",
        input: { command: "ls" },
        _riskLevel: "low",
      },
    ]);

    const [entry] = output.toolCalls;
    expect(entry.riskLevel).toBe("low");
    expect(entry.riskScopeOptions).toBeUndefined();
    expect(entry.riskAllowlistOptions).toBeUndefined();
    expect(entry.riskDirectoryScopeOptions).toBeUndefined();
  });

  test("reads back a persisted confirmation decision from the closed enum", () => {
    // GIVEN a persisted tool_use block stamped with a recorded decision
    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_1",
        name: "bash",
        input: { command: "rm file" },
        _confirmationDecision: "denied",
        _confirmationLabel: "Run Command",
      },
    ]);

    // WHEN it is rendered into a history tool call
    const [entry] = output.toolCalls;

    // THEN the decision survives verbatim alongside its label
    expect(entry.confirmationDecision).toBe("denied");
    expect(entry.confirmationLabel).toBe("Run Command");
  });

  test("drops a _confirmationDecision outside the closed enum", () => {
    // GIVEN a malformed persisted decision the daemon never writes
    const output = renderHistoryContent([
      {
        type: "tool_use",
        id: "tu_1",
        name: "bash",
        input: { command: "ls" },
        _confirmationDecision: "bogus",
      },
    ]);

    // WHEN it is rendered into a history tool call
    const [entry] = output.toolCalls;

    // THEN the unknown value is not surfaced on the wire
    expect(entry.confirmationDecision).toBeUndefined();
  });

  test("handles mixed text and tool blocks", () => {
    const output = renderHistoryContent([
      { type: "text", text: "Let me look that up." },
      {
        type: "tool_use",
        id: "tu_1",
        name: "web_fetch",
        input: { url: "https://example.com" },
      },
      {
        type: "tool_result",
        tool_use_id: "tu_1",
        content: "page content here",
      },
    ]);

    expect(output.text).toBe("Let me look that up.");
    expect(output.toolCalls).toHaveLength(1);
    expect(output.toolCalls[0].name).toBe("web_fetch");
    expect(output.toolCalls[0].result).toBe("page content here");
    expect(output.toolCallsBeforeText).toBe(false);
  });

  test("sets toolCallsBeforeText true when tool_use precedes text", () => {
    const output = renderHistoryContent([
      { type: "tool_use", id: "tu_1", name: "bash", input: { command: "ls" } },
      { type: "tool_result", tool_use_id: "tu_1", content: "file.txt" },
      { type: "text", text: "Here are the files." },
    ]);

    expect(output.toolCallsBeforeText).toBe(true);
    expect(output.text).toBe("Here are the files.");
    expect(output.toolCalls).toHaveLength(1);
  });

  test("sets toolCallsBeforeText false when no tool calls exist", () => {
    const output = renderHistoryContent([{ type: "text", text: "Just text." }]);

    expect(output.toolCallsBeforeText).toBe(false);
  });

  test("drops orphan tool_result without matching tool_use", () => {
    const output = renderHistoryContent([
      { type: "tool_result", tool_use_id: "missing", content: "some result" },
    ]);

    // Orphans are dropped — without the parent tool_use we can't tell the user
    // what tool ran, so the result is meaningless. See shared.ts comment.
    expect(output.toolCalls).toEqual([]);
    expect(output.text).toBe("");
    expect(output.textSegments).toEqual([]);
    expect(output.contentOrder).toEqual([]);
  });

  test("produces textSegments for text-tool-text interleaving", () => {
    const output = renderHistoryContent([
      { type: "text", text: "What are you working on?" },
      {
        type: "tool_use",
        id: "tu_1",
        name: "memory_manage",
        input: { key: "task" },
      },
      { type: "tool_result", tool_use_id: "tu_1", content: "saved" },
      { type: "text", text: "Saved that to memory." },
    ]);

    expect(output.textSegments).toEqual([
      "What are you working on?",
      "Saved that to memory.",
    ]);
    expect(output.contentOrder).toEqual(["text:0", "tool:0", "text:1"]);
  });

  test("produces single segment for text-only content", () => {
    const output = renderHistoryContent([
      { type: "text", text: "Hello " },
      { type: "text", text: "world" },
    ]);

    expect(output.textSegments).toEqual(["Hello world"]);
    expect(output.contentOrder).toEqual(["text:0"]);
  });

  test("produces tool-only contentOrder for tool-only messages", () => {
    const output = renderHistoryContent([
      { type: "tool_use", id: "tu_1", name: "bash", input: { command: "ls" } },
    ]);

    expect(output.textSegments).toEqual([]);
    expect(output.contentOrder).toEqual(["tool:0"]);
  });

  test("produces segments for tool-text pattern", () => {
    const output = renderHistoryContent([
      { type: "tool_use", id: "tu_1", name: "bash", input: { command: "ls" } },
      { type: "tool_result", tool_use_id: "tu_1", content: "file.txt" },
      { type: "text", text: "Here are the files." },
    ]);

    expect(output.textSegments).toEqual(["Here are the files."]);
    expect(output.contentOrder).toEqual(["tool:0", "text:0"]);
  });

  test("produces segments for text-tool-tool-text pattern", () => {
    const output = renderHistoryContent([
      { type: "text", text: "Let me check." },
      { type: "tool_use", id: "tu_1", name: "bash", input: { command: "ls" } },
      { type: "tool_result", tool_use_id: "tu_1", content: "file.txt" },
      { type: "tool_use", id: "tu_2", name: "bash", input: { command: "pwd" } },
      { type: "tool_result", tool_use_id: "tu_2", content: "/home" },
      { type: "text", text: "Done." },
    ]);

    expect(output.textSegments).toEqual(["Let me check.", "Done."]);
    expect(output.contentOrder).toEqual([
      "text:0",
      "tool:0",
      "tool:1",
      "text:1",
    ]);
  });

  test("produces empty segments for non-array content", () => {
    const output = renderHistoryContent(null);
    expect(output.textSegments).toEqual([]);
    expect(output.contentOrder).toEqual([]);

    const output2 = renderHistoryContent("raw string");
    expect(output2.textSegments).toEqual(["raw string"]);
    expect(output2.contentOrder).toEqual(["text:0"]);
  });

  test("skips empty text blocks between consecutive tool_use blocks (consolidated message scenario)", () => {
    // Simulates message consolidation where empty text blocks from intermediate
    // API turns end up between tool_use blocks. Without the fix, these create
    // phantom text segments that break tool-call grouping in the UI.
    const output = renderHistoryContent([
      { type: "text", text: "Let me check." },
      { type: "tool_use", id: "tu_1", name: "bash", input: { command: "ls" } },
      { type: "tool_result", tool_use_id: "tu_1", content: "file.txt" },
      { type: "text", text: "" },
      { type: "tool_use", id: "tu_2", name: "bash", input: { command: "pwd" } },
      { type: "tool_result", tool_use_id: "tu_2", content: "/home" },
      { type: "text", text: "Done." },
    ]);

    expect(output.textSegments).toEqual(["Let me check.", "Done."]);
    expect(output.contentOrder).toEqual([
      "text:0",
      "tool:0",
      "tool:1",
      "text:1",
    ]);
  });

  test("skips whitespace-only text blocks between consecutive tool_use blocks", () => {
    const output = renderHistoryContent([
      { type: "tool_use", id: "tu_1", name: "bash", input: { command: "ls" } },
      { type: "tool_result", tool_use_id: "tu_1", content: "file.txt" },
      { type: "text", text: "   \n  " },
      { type: "tool_use", id: "tu_2", name: "bash", input: { command: "pwd" } },
      { type: "tool_result", tool_use_id: "tu_2", content: "/home" },
    ]);

    expect(output.textSegments).toEqual([]);
    expect(output.contentOrder).toEqual(["tool:0", "tool:1"]);
  });

  test("preserves non-empty text blocks between tool_use blocks", () => {
    const output = renderHistoryContent([
      { type: "tool_use", id: "tu_1", name: "bash", input: { command: "ls" } },
      { type: "tool_result", tool_use_id: "tu_1", content: "file.txt" },
      { type: "text", text: "Now let me try something else." },
      { type: "tool_use", id: "tu_2", name: "bash", input: { command: "pwd" } },
      { type: "tool_result", tool_use_id: "tu_2", content: "/home" },
    ]);

    expect(output.textSegments).toEqual(["Now let me try something else."]);
    expect(output.contentOrder).toEqual(["tool:0", "text:0", "tool:1"]);
  });

  test("drops Anthropic placeholder sentinel text blocks from history", () => {
    // Sentinels are injected into outbound API requests for role alternation
    // and must never render to the UI. Guards against any leak path that
    // bypasses cleanAssistantContent (bug-prone stored rows, historical
    // data predating migration 222, future regressions).
    const output = renderHistoryContent([
      { type: "text", text: "Real response before." },
      { type: "text", text: "\x00__PLACEHOLDER__[empty assistant turn]" },
      { type: "text", text: "__PLACEHOLDER__[empty assistant turn]" },
      { type: "text", text: "\x00__PLACEHOLDER__[internal blocks omitted]" },
      { type: "text", text: "__PLACEHOLDER__[internal blocks omitted]" },
      { type: "text", text: "Real response after." },
    ]);

    expect(output.text).toBe("Real response before. Real response after.");
    expect(output.textSegments).toEqual([
      "Real response before. Real response after.",
    ]);
    expect(output.contentOrder).toEqual(["text:0"]);
  });

  test("yields empty output when content is only a placeholder sentinel", () => {
    const output = renderHistoryContent([
      { type: "text", text: "\x00__PLACEHOLDER__[empty assistant turn]" },
    ]);

    expect(output.text).toBe("");
    expect(output.textSegments).toEqual([]);
    expect(output.contentOrder).toEqual([]);
  });

  test("keeps a flagged surface-fallback text block in .text but out of blocks/segments", () => {
    // The approval-card builder emits [ui_surface, text(_surfaceFallback)]. The
    // surface renders the card for rich clients; the flagged fallback must stay
    // in the flat `.text` body (CLI/search) but NOT appear as a text segment or
    // content block, or the card would render twice.
    const output = renderHistoryContent([
      {
        type: "ui_surface",
        surfaceId: "tool-approval-1",
        surfaceType: "card",
        title: "Tool Approval",
        data: { title: "Bob" },
      },
      { type: "text", text: "Bob wants to use bash", _surfaceFallback: true },
    ]);

    expect(output.text).toBe("Bob wants to use bash");
    expect(output.textSegments).toEqual([]);
    expect(output.surfaces).toHaveLength(1);
    expect(output.contentOrder).toEqual(["surface:0"]);
    expect(output.contentBlocks.map((b) => b.type)).toEqual(["surface"]);
  });

  test("renders an unflagged text block after a surface (legacy [ui_surface, text])", () => {
    // Pre-flag rows carry no `_surfaceFallback`, so the sibling text still
    // renders as its own block — legacy cards keep their duplicate text until
    // re-seeded. New rows carry the flag and de-dupe.
    const output = renderHistoryContent([
      { type: "ui_surface", surfaceId: "s1", surfaceType: "card", data: {} },
      { type: "text", text: "legacy fallback" },
    ]);

    expect(output.contentBlocks.map((b) => b.type)).toEqual([
      "surface",
      "text",
    ]);
    expect(output.text).toBe("legacy fallback");
  });
});

describe("renderHistoryContent contentBlocks", () => {
  test("builds an ordered block array while walking interleaved content", () => {
    // GIVEN a turn that interleaves text, reasoning, a tool call, a surface,
    // and trailing text in the raw model content
    const output = renderHistoryContent([
      { type: "text", text: "before tool" },
      { type: "thinking", thinking: "reasoning", signature: "sig" },
      { type: "tool_use", id: "t1", name: "run_command", input: { cmd: "ls" } },
      { type: "tool_result", tool_use_id: "t1", content: "file.txt" },
      {
        type: "ui_surface",
        surfaceId: "s1",
        surfaceType: "ui_card",
        data: {},
      },
      { type: "text", text: "after tool" },
    ]);

    // THEN contentBlocks mirrors the walk order
    expect(output.contentBlocks.map((b) => b.type)).toEqual([
      "text",
      "thinking",
      "tool_use",
      "surface",
      "text",
    ]);
    expect(output.contentBlocks[0]).toEqual({
      type: "text",
      text: "before tool",
    });
    expect(output.contentBlocks[1]).toEqual({
      type: "thinking",
      thinking: "reasoning",
    });
    expect(output.contentBlocks[4]).toEqual({
      type: "text",
      text: "after tool",
    });
    // AND the tool_use / surface blocks reuse the same objects the positional
    // arrays hold, so the tool result paired in later is reflected here too
    const toolBlock = output.contentBlocks[2];
    expect(toolBlock.type === "tool_use" && toolBlock.toolCall).toBe(
      output.toolCalls[0],
    );
    expect(output.toolCalls[0].result).toBe("file.txt");
    const surfaceBlock = output.contentBlocks[3];
    expect(surfaceBlock.type === "surface" && surfaceBlock.surface).toBe(
      output.surfaces[0],
    );
    // AND no attachment block appears (this turn has no file blocks)
    expect(output.contentBlocks.some((b) => b.type === "attachment")).toBe(
      false,
    );
  });

  test("surfaces persisted thinking timing onto the thinking block", () => {
    // GIVEN a thinking block the daemon stamped with internal `_startedAt` /
    // `_completedAt` timing at message_complete
    const output = renderHistoryContent([
      {
        type: "thinking",
        thinking: "reasoning",
        signature: "sig",
        _startedAt: 1000,
        _completedAt: 1500,
      },
    ]);

    // THEN the rendered block exposes them as the wire schema's
    // startedAt/completedAt so the client can show the duration + hover state
    expect(output.contentBlocks).toEqual([
      {
        type: "thinking",
        thinking: "reasoning",
        startedAt: 1000,
        completedAt: 1500,
      },
    ]);
  });

  test("omits thinking timing when the block carries none", () => {
    // GIVEN a thinking block with no persisted timing (older daemon / thinking
    // streaming disabled)
    const output = renderHistoryContent([
      { type: "thinking", thinking: "reasoning", signature: "sig" },
    ]);

    // THEN the rendered block has no startedAt/completedAt and the client hides
    // the duration, exactly as a tool call with no timing
    expect(output.contentBlocks).toEqual([
      { type: "thinking", thinking: "reasoning" },
    ]);
  });

  const pdfBlock = {
    type: "file",
    source: {
      type: "base64",
      media_type: "application/pdf",
      filename: "spec.pdf",
      data: Buffer.from("hi").toString("base64"),
    },
  } as const;
  const pdfAttachment = {
    id: "att-1",
    filename: "spec.pdf",
    mimeType: "application/pdf",
    sizeBytes: 2,
    kind: "file",
  } as const;

  test("inlines an attachment block when hydrated metadata is supplied", () => {
    // GIVEN a turn with text, a file attachment, then more text, and the
    // caller supplies the DB-hydrated metadata for that file block
    const output = renderHistoryContent(
      [
        { type: "text", text: "see file" },
        pdfBlock,
        { type: "text", text: "thanks" },
      ],
      [pdfAttachment],
    );

    // THEN the attachment block is placed inline between the two text blocks
    expect(output.contentBlocks).toEqual([
      { type: "text", text: "see file" },
      { type: "attachment", attachment: pdfAttachment },
      { type: "text", text: "thanks" },
    ]);
  });

  test("omits the file block from contentBlocks when no metadata is supplied", () => {
    // GIVEN the same turn but no hydrated metadata (the file still ships via
    // the positional attachments array, just not as an inline block)
    const output = renderHistoryContent([
      { type: "text", text: "see file" },
      pdfBlock,
      { type: "text", text: "thanks" },
    ]);

    expect(output.contentBlocks).toEqual([
      { type: "text", text: "see file" },
      { type: "text", text: "thanks" },
    ]);
    expect(output.attachments.length).toBe(1);
  });

  test("excludes the trailing attachment-description segment from blocks", () => {
    // GIVEN an attachment-only turn (the legacy text body carries a synthetic
    // attachment description segment for clients without attachment UI)
    const output = renderHistoryContent([pdfBlock], [pdfAttachment]);

    // THEN the only block is the inlined attachment — the synthetic text
    // segment stays in textSegments but never pollutes contentBlocks
    expect(output.contentBlocks).toEqual([
      { type: "attachment", attachment: pdfAttachment },
    ]);
    expect(output.textSegments.length).toBe(1);
  });

  test("emits a single text block for the non-array fallback", () => {
    expect(renderHistoryContent("raw string").contentBlocks).toEqual([
      { type: "text", text: "raw string" },
    ]);
    expect(renderHistoryContent(null).contentBlocks).toEqual([]);
  });
});

describe("getAttachmentsForMessage", () => {
  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM message_attachments");
    db.run("DELETE FROM attachments");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
  });

  async function createMessage(
    role: "user" | "assistant" | "system",
    content: string,
  ): Promise<string> {
    const conv = createConversation("test");
    const msg = await addMessage(conv.id, role, content);
    return msg.id;
  }

  test("returns attachments linked to a message", async () => {
    const msgId = await createMessage("assistant", "Here is a chart");
    const stored = await uploadAttachment("chart.png", "image/png", "iVBORw==");
    linkAttachmentToMessage(msgId, stored.id, 0);

    const result = getAttachmentsForMessage(msgId);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe(stored.id);
    expect(result[0].originalFilename).toBe("chart.png");
    expect(result[0].mimeType).toBe("image/png");
    expect(result[0].dataBase64).toBe("iVBORw==");
  });

  test("returns empty array when no attachments are linked", () => {
    expect(getAttachmentsForMessage("msg-nonexistent")).toEqual([]);
  });

  test("returns multiple attachments in position order", async () => {
    const msgId = await createMessage("assistant", "Two files");
    const a1 = await uploadAttachment("first.txt", "text/plain", "AAAA");
    const a2 = await uploadAttachment("second.txt", "text/plain", "BBBB");

    linkAttachmentToMessage(msgId, a2.id, 1);
    linkAttachmentToMessage(msgId, a1.id, 0);

    const result = getAttachmentsForMessage(msgId);
    expect(result).toHaveLength(2);
    expect(result[0].originalFilename).toBe("first.txt");
    expect(result[1].originalFilename).toBe("second.txt");
  });

  test("returns all attachments linked to a message", async () => {
    const msgId = await createMessage("assistant", "Mixed");
    const a1 = await uploadAttachment("a.png", "image/png", "AAAA");
    const a2 = await uploadAttachment("b.png", "image/png", "BBBB");

    linkAttachmentToMessage(msgId, a1.id, 0);
    linkAttachmentToMessage(msgId, a2.id, 1);

    const result = getAttachmentsForMessage(msgId);
    expect(result).toHaveLength(2);
  });
});
