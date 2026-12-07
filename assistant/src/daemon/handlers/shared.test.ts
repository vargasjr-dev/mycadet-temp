import { describe, expect, test } from "bun:test";
import { beforeAll } from "bun:test";

import pino from "pino";
import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { asConversation } from "../../__tests__/helpers/mock-conversation.js";
import { createMockProvider } from "../../__tests__/helpers/mock-provider.js";
import type { ToolActivityMetadata } from "../../api/events/tool-result.js";
import {
  addMessage,
  ensureConversationExists,
  getMessageById,
} from "../../persistence/conversation-crud.js";
import { initializeDb } from "../../persistence/db-init.js";
import type { ContentBlock } from "../../providers/types.js";
import type {
  EventHandlerDeps,
  EventHandlerState,
} from "../conversation-agent-loop-handlers.js";
import {
  createEventHandlerState,
  handleToolResult,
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
