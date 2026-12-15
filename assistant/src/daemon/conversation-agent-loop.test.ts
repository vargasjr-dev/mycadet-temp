import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import {
  createMockProvider,
  type RecordedProviderCall,
  textResponse,
} from "../__tests__/helpers/mock-provider.js";
import { AgentLoop } from "../agent/loop.js";
import { mergeMessageMetadata } from "../persistence/message-metadata.js";
import { resetPluginRegistryAndRegisterDefaults } from "../plugins/defaults/index.js";
import {
  MEMORY_POINTER_PREFIX,
  wrapMemoryPointerBlock,
} from "../plugins/defaults/memory/memory-marker.js";
import { MEMORY_V3_POINTER_BLOCK_ID } from "../plugins/defaults/memory/v3/types.js";
import { registerPluginInjectors } from "../plugins/injector-registry.js";
import { AnthropicProvider } from "../providers/anthropic/client.js";
import { OpenAIResponsesProvider } from "../providers/openai/responses-provider.js";
import type {
  ContentBlock,
  Message,
  ProviderResponse,
} from "../providers/types.js";
import { Conversation } from "./conversation.js";
import {
  clearConversations,
  setConversation,
} from "./conversation-registry.js";

/**
 * Cross-turn prompt-cache stability, end to end.
 *
 * Prompt caching only pays off when the bytes a provider marks in turn N are
 * still there, at the same position, in turn N+1. That invariant spans three
 * layers that are otherwise tested in isolation: the render pipeline decides
 * which injected blocks persist into history, the agent loop decides whether to
 * flag the latest user message as volatile, and each provider decides where to
 * put its cache breakpoints. A regression in any one of them is invisible to
 * the others' unit tests.
 *
 * So this file drives two consecutive turns through the REAL render path (a
 * live `Conversation` + `AgentLoop`, with only the provider HTTP boundary
 * mocked), captures what the provider actually received, and then replays those
 * exact histories through the real Anthropic and OpenAI transports to assert on
 * the wire: turn 1's payload recurs byte-identically as a prefix of turn 2's,
 * and every boundary marked in turn 1 is marked again in turn 2 so its written
 * prefix stays readable.
 */

// ---------------------------------------------------------------------------
// Capture the requests emitted by the real provider transports.
// ---------------------------------------------------------------------------

interface AnthropicWireParams {
  messages?: AnthropicWireMessage[];
}
interface OpenAIWireParams {
  prompt_cache_options?: unknown;
  input?: WireItem[];
}

let lastAnthropicParams: AnthropicWireParams | null = null;

mock.module("@anthropic-ai/sdk", () => {
  const streamImpl = (params: AnthropicWireParams) => {
    lastAnthropicParams = JSON.parse(JSON.stringify(params));
    return {
      on() {
        return this;
      },
      async finalMessage() {
        return {
          content: [{ type: "text", text: "ok" }],
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 100, output_tokens: 20 },
          stop_reason: "end_turn",
        };
      },
    };
  };
  return {
    default: class MockAnthropic {
      static APIError = class extends Error {};
      messages = { stream: streamImpl };
      beta = { messages: { stream: streamImpl } };
    },
  };
});

interface FakeStreamEvent {
  type: string;
  [key: string]: unknown;
}

let lastOpenAIParams: OpenAIWireParams | null = null;

mock.module("openai", () => ({
  default: class MockOpenAI {
    responses = {
      create: async (params: OpenAIWireParams) => {
        lastOpenAIParams = JSON.parse(JSON.stringify(params));
        const events: FakeStreamEvent[] = [
          { type: "response.output_text.delta", delta: "ok" },
          {
            type: "response.completed",
            response: {
              model: "gpt-5.6-sol",
              status: "completed",
              output: [],
              usage: { input_tokens: 10, output_tokens: 5 },
            },
          },
        ];
        return {
          [Symbol.asyncIterator]: async function* () {
            for (const event of events) {
              yield event;
            }
          },
        };
      },
    };
  },
}));

// ---------------------------------------------------------------------------
// Daemon-surface mocks: keep a real turn hermetic and fast. The agent loop is
// deliberately NOT mocked: it is part of what this test exercises.
// ---------------------------------------------------------------------------

mock.module("../providers/registry.js", () => ({
  getProvider: () => ({ name: "mock-provider" }),
  initializeProviders: async () => {},
}));

mock.module("../prompts/system-prompt.js", () => ({
  buildSystemPrompt: () => "system prompt",
}));
mock.module("../config/skills.js", () => ({
  loadSkillCatalog: () => [],
  loadSkillBySelector: () => ({ skill: null }),
  ensureSkillIcon: async () => null,
}));
mock.module("../config/skill-state.js", () => ({
  resolveSkillStates: () => [],
}));

// Rows written for restart and abort tests, so a fresh `Conversation` can
// `loadFromDb` what the live one persisted. Other conversations persist
// nothing.
const RESTART_CONVERSATION_ID = "conv-restart";
interface StoredRow {
  id: string;
  conversationId: string;
  role: string;
  content: unknown[];
  createdAt: number;
  metadata: string | null;
  clientMessageId: string | null;
  finalized: number;
}
const storedRows: StoredRow[] = [];
function storeRow(
  conversationId: string,
  role: string,
  content: unknown[],
  metadata: Record<string, unknown> | undefined,
): { id: string } {
  const id = `row-${storedRows.length + 1}`;
  storedRows.push({
    id,
    conversationId,
    role,
    content,
    createdAt: Date.parse("2026-03-19T12:00:00.000Z") + storedRows.length,
    metadata: metadata ? JSON.stringify(metadata) : null,
    clientMessageId: null,
    finalized: 1,
  });
  return { id };
}
function findStoredRow(id: string): StoredRow | undefined {
  return storedRows.find((row) => row.id === id);
}
function writeStoredContent(
  messageId: string,
  newContent: string,
  metadataUpdates?: Record<string, unknown>,
): void {
  const row = findStoredRow(messageId);
  if (!row) {
    return;
  }
  row.content = JSON.parse(newContent);
  if (metadataUpdates) {
    row.metadata = mergeMessageMetadata(row.metadata, metadataUpdates);
  }
}

mock.module("../persistence/conversation-crud.js", () => ({
  setConversationProcessingStartedAt: () => {},
  isConversationProcessing: () => false,
  setConversationOriginChannelIfUnset: () => {},
  setConversationHistoryStrippedAt: () => {},
  provenanceFromTrustContext: () => ({
    source: "user",
    trustContext: undefined,
  }),
  getConversationOriginInterface: () => null,
  getConversationOriginChannel: () => null,
  getMessages: (conversationId: string) =>
    storedRows.filter((row) => row.conversationId === conversationId),
  getConversation: () => ({
    id: "conv-1",
    createdAt: Date.parse("2026-03-19T12:00:00.000Z"),
    contextSummary: null,
    contextCompactedMessageCount: 0,
    contextCompactedAt: null,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalEstimatedCost: 0,
  }),
  addMessage: (
    conversationId: string,
    role: string,
    content: string,
    options?: { metadata?: Record<string, unknown> },
  ) =>
    conversationId === RESTART_CONVERSATION_ID ||
    conversationId === "conv-abort"
      ? storeRow(conversationId, role, JSON.parse(content), options?.metadata)
      : { id: "msg-1" },
  updateConversationUsage: () => {},
  updateConversationTitle: () => {},
  updateConversationContextWindow: () => {},
  deleteMessageById: () => ({ segmentIds: [], deletedSummaryIds: [] }),
  deleteLastExchange: () => 0,
  getMessageById: () => null,
  getLastUserTimestampBefore: () => 0,
  setLastNotifiedInferenceProfile: () => {},
  resolveOverrideProfile: () => undefined,
  updateMessageMetadata: (
    messageId: string,
    updates: Record<string, unknown>,
  ) => {
    const row = findStoredRow(messageId);
    if (row) {
      row.metadata = mergeMessageMetadata(row.metadata, updates);
    }
  },
  reserveMessage: mock(
    async (
      conversationId: string,
      role: string,
      metadata?: Record<string, unknown>,
    ) =>
      conversationId === RESTART_CONVERSATION_ID ||
      conversationId === "conv-abort"
        ? storeRow(conversationId, role, [], metadata)
        : { id: "msg-reserve" },
  ),
  updateMessageContent: mock(writeStoredContent),
  finalizeMessageContent: writeStoredContent,
}));

mock.module("../persistence/conversation-queries.js", () => ({
  isLastUserMessageToolResult: () => false,
}));

mock.module("../persistence/attachments-store.js", () => ({
  uploadAttachment: () => ({ id: "att-1" }),
  linkAttachmentToMessage: () => {},
}));
mock.module("../memory/query-builder.js", () => ({
  buildMemoryQuery: () => "",
}));
mock.module("../plugins/defaults/compaction/window-manager.js", () => ({
  ContextWindowManager: class {
    estimateInputTokens() {
      return 0;
    }
    get tokenCountInputs() {
      return { systemPrompt: "", tools: undefined };
    }
    updateConfig() {}
    shouldCompact() {
      return { needed: false, estimatedTokens: 0 };
    }
    async maybeCompact() {
      return { compacted: false };
    }
    resetOverflowRecovery() {}
  },
  createContextSummaryMessage: () => ({
    role: "user",
    content: [{ type: "text", text: "summary" }],
  }),
  getSummaryFromContextMessage: () => null,
}));
mock.module("../persistence/llm-usage-store.js", () => ({
  recordUsageEvent: () => ({ id: "usage-1", createdAt: Date.now() }),
}));

mock.module("../workspace/top-level-scanner.js", () => ({
  MAX_TOP_LEVEL_ENTRIES: 120,
  scanTopLevelDirectories: (rootPath: string) => ({
    rootPath,
    directories: ["src", "tests", "docs"],
    files: ["README.md", "package.json"],
    truncated: false,
  }),
}));

// Avoid real workspace-git initialization on /tmp: `git add -A` there hits
// permission errors on CI runners' systemd-private dirs.
mock.module("../workspace/git-service.js", () => ({
  getWorkspaceGitService: () => ({
    ensureInitialized: async () => {},
  }),
}));

mock.module("../workspace/turn-commit.js", () => ({
  commitTurnChanges: async () => {},
}));

// A GPT-5.6 model id from `PROMPT_CACHE_BREAKPOINT_MODEL_IDS`: explicit
// prompt-cache mode only engages for those.
const EXPLICIT_CACHE_MODEL = "gpt-5.6-sol";

// ---------------------------------------------------------------------------
// Wire helpers
// ---------------------------------------------------------------------------

type WireItem = {
  type?: string;
  role?: string;
  content?: Array<Record<string, unknown>>;
};

/** A Responses input item with every cache marker removed. */
function withoutOpenAIMarkers(item: WireItem): WireItem {
  const clone = structuredClone(item);
  for (const part of clone.content ?? []) {
    delete part.prompt_cache_breakpoint;
  }
  return clone;
}

/** Indexes of Responses input items carrying a cache marker. */
function openAIMarkedIndexes(params: OpenAIWireParams | null): number[] {
  const input = params?.input ?? [];
  const marked: number[] = [];
  input.forEach((item, idx) => {
    if (item.content?.some((p) => p.prompt_cache_breakpoint !== undefined)) {
      marked.push(idx);
    }
  });
  return marked;
}

type AnthropicWireMessage = {
  role: string;
  content: Array<
    Record<string, unknown> & { cache_control?: { ttl?: string } }
  >;
};

/** An Anthropic message with every `cache_control` block marker removed. */
function withoutAnthropicMarkers(
  message: AnthropicWireMessage,
): AnthropicWireMessage {
  const clone = structuredClone(message);
  for (const block of clone.content ?? []) {
    delete block.cache_control;
  }
  return clone;
}

/** Indexes of Anthropic messages carrying a `cache_control` marker. */
function anthropicMarkedIndexes(params: AnthropicWireParams | null): number[] {
  const messages = params?.messages ?? [];
  const marked: number[] = [];
  messages.forEach((message, idx) => {
    if (message.content?.some((b) => b.cache_control !== undefined)) {
      marked.push(idx);
    }
  });
  return marked;
}

/**
 * TTLs marked on the turn-starting user message, the last user message
 * carrying text, which is the boundary the Anthropic client anchors on.
 */
function anthropicTurnStartTtls(params: AnthropicWireParams | null): string[] {
  const messages = params?.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "user") {
      continue;
    }
    if (!message.content?.some((b) => b.type === "text")) {
      continue;
    }
    return (message.content ?? [])
      .map((b) => b.cache_control?.ttl)
      .filter((ttl): ttl is string => ttl !== undefined);
  }
  return [];
}

// ---------------------------------------------------------------------------
// Two real turns through the render pipeline
// ---------------------------------------------------------------------------

let calls: RecordedProviderCall[] = [];

/** The memory-v3 pointer the test injector below splices onto turn 1. */
const TURN1_POINTER = wrapMemoryPointerBlock(
  "Already in context above, relevant again this turn:\nmemory/concepts/plans.md § Alpha",
);

beforeAll(async () => {
  clearConversations();
  resetPluginRegistryAndRegisterDefaults();
  // Stand in for the memory-v3 pointer injector on the OPENING turn only:
  // the real one needs live lanes and a selector, but the render pipeline
  // treats the block by id and placement, which is what this test covers.
  let pointerTurnsLeft = 1;
  registerPluginInjectors("test-memory-v3-pointer", [
    {
      name: "test-memory-v3-pointer",
      order: 1002,
      async produce() {
        if (pointerTurnsLeft <= 0) {
          return null;
        }
        pointerTurnsLeft -= 1;
        return {
          id: MEMORY_V3_POINTER_BLOCK_ID,
          text: TURN1_POINTER,
          placement: "after-memory-prefix",
        };
      },
    },
  ]);

  const { provider, calls: recorded } = createMockProvider([
    textResponse("ok"),
    textResponse("ok2"),
  ]);
  const conversation = new Conversation(
    "conv-1",
    provider,
    "system prompt",
    () => {},
    "/tmp",
    { maxTokens: 4096 },
  );
  setConversation(conversation.conversationId, conversation);
  await conversation.loadFromDb();

  await conversation.processMessage({ content: "Hello", attachments: [] });
  await conversation.processMessage({ content: "Follow up", attachments: [] });

  calls = recorded;
});

describe("prompt cache cross-turn stability: render pipeline", () => {
  test("turn 2 resends every turn-1 message byte-identically, at the same index", () => {
    expect(calls).toHaveLength(2);

    const turn1 = calls[0].messages;
    const turn2 = calls[1].messages;
    expect(turn1.length).toBeGreaterThan(0);
    expect(turn2.length).toBeGreaterThan(turn1.length);

    // Exact-bytes prefix check. Anything a provider cached in turn 1 is only
    // readable in turn 2 if the prefix it covers is unchanged, so a single
    // re-rendered injected block anywhere in this range is a full cache miss.
    turn1.forEach((message, idx) => {
      expect(JSON.stringify(turn2[idx])).toBe(JSON.stringify(message));
    });
  });

  test("turn 1's pointer stays on turn 1's message, byte-identical in turn 2, and never migrates to the new tail", () => {
    const hasPointer = (message: Message): boolean =>
      message.role === "user" &&
      message.content.some(
        (block) =>
          block.type === "text" && block.text.startsWith(MEMORY_POINTER_PREFIX),
      );
    const turn1 = calls[0].messages;
    const turn2 = calls[1].messages;
    const pointerIndex = turn1.findIndex(hasPointer);
    expect(pointerIndex).toBeGreaterThanOrEqual(0);
    expect(
      turn1[pointerIndex].content.some(
        (block) => block.type === "text" && block.text === TURN1_POINTER,
      ),
    ).toBe(true);
    // The persisted pointer rides history unchanged: the same message, at the
    // same index, with the same bytes.
    expect(JSON.stringify(turn2[pointerIndex])).toBe(
      JSON.stringify(turn1[pointerIndex]),
    );
    // Turn 2 rendered no pointer of its own, and turn 1's did not move onto
    // the new tail.
    expect(turn2.filter(hasPointer)).toHaveLength(1);
    expect(hasPointer(turn2[turn2.length - 1])).toBe(false);
  });

  test("a persisted pointer on the opening message does not flag it volatile in either turn", () => {
    for (const call of calls) {
      const config = jsonObjectSchema.optional().parse(call.options?.config);
      expect(config?.mutableLatestUserMessage).toBeUndefined();
    }
  });
});

describe("prompt cache cross-turn stability: OpenAI Responses wire", () => {
  let turn1Params: OpenAIWireParams | null = null;
  let turn2Params: OpenAIWireParams | null = null;

  beforeAll(async () => {
    const provider = new OpenAIResponsesProvider(
      "sk-test",
      EXPLICIT_CACHE_MODEL,
      { codexSubscription: false },
    );
    await provider.sendMessage(calls[0].messages, {
      config: { promptCacheKey: "conv-1" },
    });
    turn1Params = lastOpenAIParams;
    await provider.sendMessage(calls[1].messages, {
      config: { promptCacheKey: "conv-1" },
    });
    turn2Params = lastOpenAIParams;
  });

  test("turn 1 marks at least one boundary", () => {
    expect(turn1Params?.prompt_cache_options).toEqual({ mode: "explicit" });
    expect(openAIMarkedIndexes(turn1Params).length).toBeGreaterThan(0);
  });

  test("turn 1's input items recur identically as a prefix of turn 2's", () => {
    const input1 = turn1Params?.input ?? [];
    const input2 = turn2Params?.input ?? [];
    expect(input1.length).toBeGreaterThan(0);
    expect(input2.length).toBeGreaterThan(input1.length);

    input1.forEach((item, idx) => {
      expect(JSON.stringify(withoutOpenAIMarkers(input2[idx]))).toBe(
        JSON.stringify(withoutOpenAIMarkers(item)),
      );
    });
  });

  test("every boundary marked in turn 1 is marked again in turn 2", () => {
    // Reads only consider markers present in the current request, so a
    // boundary written last turn is unreachable unless it is re-marked.
    const marked1 = openAIMarkedIndexes(turn1Params);
    const marked2 = openAIMarkedIndexes(turn2Params);
    for (const idx of marked1) {
      expect(marked2).toContain(idx);
    }
  });
});

describe("prompt cache cross-turn stability: Anthropic wire", () => {
  let turn1Params: AnthropicWireParams | null = null;
  let turn2Params: AnthropicWireParams | null = null;

  beforeAll(async () => {
    const provider = new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6");
    await provider.sendMessage(calls[0].messages, {
      systemPrompt: "system prompt",
    });
    turn1Params = lastAnthropicParams;
    await provider.sendMessage(calls[1].messages, {
      systemPrompt: "system prompt",
    });
    turn2Params = lastAnthropicParams;
  });

  test("turn 1 anchors at least one message", () => {
    expect(anthropicMarkedIndexes(turn1Params).length).toBeGreaterThan(0);
  });

  test("turn 1's messages recur identically as a prefix of turn 2's", () => {
    const messages1 = turn1Params?.messages ?? [];
    const messages2 = turn2Params?.messages ?? [];
    expect(messages1.length).toBeGreaterThan(0);
    expect(messages2.length).toBeGreaterThan(messages1.length);

    messages1.forEach((message, idx) => {
      expect(JSON.stringify(withoutAnthropicMarkers(messages2[idx]))).toBe(
        JSON.stringify(withoutAnthropicMarkers(message)),
      );
    });
  });

  test("turn 2 re-anchors turn 1's turn-start message", () => {
    // Anthropic matches the cache only at breakpoints present in the current
    // request, so the previous turn's anchor must be re-placed for its written
    // prefix to stay reachable.
    const marked1 = anthropicMarkedIndexes(turn1Params);
    const marked2 = anthropicMarkedIndexes(turn2Params);
    expect(marked2).toContain(marked1[marked1.length - 1]);
  });
});

describe("prompt cache cross-turn stability: volatile first turn", () => {
  // A caller may flag the opening message volatile across turns
  // (`mutableLatestUserMessage`, for a per-turn block it will not resend),
  // but the message is still fixed within its own turn. The system prompt, the
  // tools, and the message itself must therefore still be written once, so
  // that turn's tool-loop iterations read the prefix back instead of
  // re-billing it. Leaving the request unmarked spends a full-prompt write on
  // every iteration and yields zero reads.
  test("OpenAI: a volatile opening message still gets a breakpoint", async () => {
    const provider = new OpenAIResponsesProvider(
      "sk-test",
      EXPLICIT_CACHE_MODEL,
      { codexSubscription: false },
    );
    await provider.sendMessage(calls[0].messages, {
      config: { mutableLatestUserMessage: true, promptCacheKey: "conv-1" },
    });

    expect(lastOpenAIParams?.prompt_cache_options).toEqual({
      mode: "explicit",
    });
    expect(openAIMarkedIndexes(lastOpenAIParams).length).toBeGreaterThan(0);
  });

  test("Anthropic: a volatile opening message still gets a breakpoint", async () => {
    const provider = new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6");
    await provider.sendMessage(calls[0].messages, {
      systemPrompt: "system prompt",
      config: { mutableLatestUserMessage: true },
    });

    expect(anthropicMarkedIndexes(lastAnthropicParams).length).toBeGreaterThan(
      0,
    );
  });

  test("Anthropic: a volatile turn start keeps one TTL across its tool loop", async () => {
    // Marking one boundary at two TTLs bills two writes for a single reusable
    // prefix. The volatile message's bytes are frozen once it enters history
    // (turn 1's payload recurs byte-identically as a prefix of turn 2's), so
    // the entry written here is readable across turns too — the breakpoint
    // takes the CONFIGURED TTL on the opening request and must keep it once
    // tool results arrive, rather than flipping TTLs at the same boundary.
    const provider = new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6");
    const opening = calls[0].messages;

    await provider.sendMessage(opening, {
      systemPrompt: "system prompt",
      config: { mutableLatestUserMessage: true, cacheTtl: "1h" },
    });
    const openingTtls = anthropicTurnStartTtls(lastAnthropicParams);

    await provider.sendMessage(
      [
        ...opening,
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "echo", input: {} }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
        },
      ],
      {
        systemPrompt: "system prompt",
        config: { mutableLatestUserMessage: true, cacheTtl: "1h" },
      },
    );
    const toolLoopTtls = anthropicTurnStartTtls(lastAnthropicParams);

    expect(openingTtls).toEqual(["1h"]);
    expect(toolLoopTtls).toEqual(openingTtls);
  });

  test("Anthropic: the advancing tail follows the configured TTL, not a hardcoded 5m", async () => {
    // During a tool loop the last block of the last message carries its own
    // breakpoint so the next iteration's anchor stays reachable. It used to
    // hardcode 5m, which defeated a caller's configured cacheTtl: turn
    // content was re-created wholesale whenever the next request came after
    // the 5-minute window. The final iteration's entry must survive that gap
    // when "1h" is configured.
    const provider = new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6");
    const opening = calls[0].messages;

    await provider.sendMessage(
      [
        ...opening,
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "echo", input: {} }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
        },
      ],
      {
        systemPrompt: "system prompt",
        config: { cacheTtl: "1h" },
      },
    );

    const messages = lastAnthropicParams?.messages ?? [];
    const last = messages[messages.length - 1];
    const lastBlockTtl =
      last.content[last.content.length - 1]?.cache_control?.ttl;
    expect(lastBlockTtl).toBe("1h");
  });

  test("Anthropic: a stable turn start still takes the long TTL", async () => {
    const provider = new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6");
    await provider.sendMessage(calls[0].messages, {
      systemPrompt: "system prompt",
      config: { cacheTtl: "1h" },
    });

    expect(anthropicTurnStartTtls(lastAnthropicParams)).toEqual(["1h"]);
  });
});

// Two real turns whose tails carry per-turn blocks with no dedicated metadata
// key (a prepend and an append, like `<active_documents>` and
// `<active_subagents>`), then a fresh `Conversation` reloads what the live one
// persisted, as after a daemon restart or eviction.
describe("prompt cache stability across daemon restart", () => {
  let cachedHistory: Message[] = [];
  let cachedWire: AnthropicWireMessage[] = [];
  let reloadedWire: AnthropicWireMessage[] = [];

  beforeAll(async () => {
    registerPluginInjectors("test-restart-wrappers", [
      {
        name: "test-restart-prepend",
        order: 47,
        async produce(ctx) {
          if (ctx.conversationId !== RESTART_CONVERSATION_ID) {
            return null;
          }
          return {
            id: "test-restart-prepend",
            text: `<open_panel>\nturn ${ctx.turnIndex}\n</open_panel>`,
            placement: "prepend-user-tail",
          };
        },
      },
      {
        name: "test-restart-append",
        order: 55,
        async produce(ctx) {
          if (ctx.conversationId !== RESTART_CONVERSATION_ID) {
            return null;
          }
          return {
            id: "test-restart-append",
            text: `<background_jobs>\nturn ${ctx.turnIndex}\n</background_jobs>`,
            placement: "append-user-tail",
          };
        },
      },
    ]);

    const { provider } = createMockProvider([
      textResponse("ok"),
      textResponse("ok2"),
    ]);
    const live = new Conversation(
      RESTART_CONVERSATION_ID,
      provider,
      "system prompt",
      () => {},
      "/tmp",
      { maxTokens: 4096 },
    );
    setConversation(live.conversationId, live);
    await live.loadFromDb();
    await live.processMessage({ content: "Hello", attachments: [] });
    await live.processMessage({ content: "Follow up", attachments: [] });
    cachedHistory = JSON.parse(JSON.stringify(live.getMessages()));

    const restarted = new Conversation(
      RESTART_CONVERSATION_ID,
      provider,
      "system prompt",
      () => {},
      "/tmp",
      { maxTokens: 4096 },
    );
    restarted.setTrustContext({
      trustClass: "guardian",
      sourceChannel: "cadet",
    });
    await restarted.loadFromDb();

    // Persisted rows carry internal riders the live history lacks, so parity
    // is judged on what the provider is sent.
    const wire = new AnthropicProvider("sk-ant-test", "claude-sonnet-4-6");
    await wire.sendMessage(cachedHistory, { systemPrompt: "system prompt" });
    cachedWire = lastAnthropicParams?.messages ?? [];
    await wire.sendMessage(restarted.getMessages(), {
      systemPrompt: "system prompt",
    });
    reloadedWire = lastAnthropicParams?.messages ?? [];
  });

  test("the cached history carries the per-turn wrapper blocks on both user turns", () => {
    const userTexts = cachedHistory
      .filter((m) => m.role === "user")
      .map((m) => JSON.stringify(m.content));
    expect(userTexts).toHaveLength(2);
    for (const text of userTexts) {
      expect(text).toContain("<open_panel>");
      expect(text).toContain("<background_jobs>");
    }
  });

  test("history re-rendered via loadFromDb is sent byte-identically to the in-memory history the provider cached", () => {
    expect(cachedWire.length).toBe(4);
    expect(JSON.stringify(reloadedWire.map(withoutAnthropicMarkers))).toBe(
      JSON.stringify(cachedWire.map(withoutAnthropicMarkers)),
    );
  });
});

function makeConversation(): Conversation {
  const provider = {
    name: "mock",
    async sendMessage(): Promise<ProviderResponse> {
      return {
        content: [],
        model: "mock",
        usage: { inputTokens: 0, outputTokens: 0 },
        stopReason: "end_turn",
      };
    },
  };
  return new Conversation(
    "conv-abort",
    provider,
    "system prompt",
    () => {},
    "/tmp",
    { maxTokens: 4096 },
  );
}

describe("abort tool result persistence", () => {
  beforeEach(() => {
    storedRows.length = 0;
    spyOn(AgentLoop.prototype, "run").mockImplementation(async (options) => {
      const { messages, onEvent } = options;
      // Prime the assistant row anchor — production code emits this from
      // `AgentLoop.run` just before `provider.sendMessage`.
      await onEvent({ type: "llm_call_started" });
      const history = [...messages];

      // Simulate provider response with 2 tool_use blocks
      const assistantMessage: Message = {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
          { type: "tool_use", id: "tu_2", name: "read", input: { path: "/a" } },
        ],
      };
      history.push(assistantMessage);
      onEvent({
        type: "usage",
        inputTokens: 10,
        outputTokens: 20,
        model: "mock",
        providerDurationMs: 50,
      });
      onEvent({ type: "message_complete", message: assistantMessage });

      // First tool completes — fires tool_result event
      onEvent({
        type: "tool_result",
        toolUseId: "tu_1",
        content: "file list",
        isError: false,
      });

      // Abort happens before second tool. The real AgentLoop synthesizes
      // cancelled results into history AND emits a `cancelled` tool_result
      // event per tool so the orchestrator captures them for persistence and
      // forwards them to the client. tu_1 (already captured via its real
      // tool_result event) wins via the handler's gap-fill guard.
      const resultBlocks: ContentBlock[] = [
        {
          type: "tool_result",
          tool_use_id: "tu_1",
          content: "file list",
          is_error: false,
        },
        {
          type: "tool_result",
          tool_use_id: "tu_2",
          content: "Cancelled by user",
          is_error: true,
        },
      ];
      history.push({ role: "user", content: resultBlocks });
      onEvent({
        type: "tool_result",
        toolUseId: "tu_1",
        content: "Cancelled by user",
        isError: true,
        cancelled: true,
      });
      onEvent({
        type: "tool_result",
        toolUseId: "tu_2",
        content: "Cancelled by user",
        isError: true,
        cancelled: true,
      });

      return {
        history,
        exitReason: null,
        newMessages: history.slice(messages.length),
      };
    });
  });
  afterEach(() => {
    mock.restore();
  });
  test("abort after first of multiple tool calls still persists all required tool_result blocks", async () => {
    const conversation = makeConversation();
    await conversation.loadFromDb();

    await conversation.processMessage({
      content: "Run tools",
      attachments: [],
    });

    const ids = storedRows
      .filter((row) => row.conversationId === "conv-abort")
      .flatMap((row) =>
        z
          .array(jsonObjectSchema)
          .parse(row.content)
          .filter((block) => block.type === "tool_result")
          .map((block) => block.tool_use_id),
      );
    expect(ids.sort()).toEqual(["tu_1", "tu_2"]);
  });

  test("restart/reload after abort does not reproduce provider ordering errors", async () => {
    const conversation = makeConversation();
    await conversation.loadFromDb();

    await conversation.processMessage({
      content: "Run tools",
      attachments: [],
    });

    // Simulate reload: the in-memory messages should be valid after repair
    const messages = conversation.getMessages();

    // Every assistant message with tool_use should be immediately followed
    // by a user message with matching tool_result
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role !== "assistant") {
        continue;
      }

      const toolUseBlocks = msg.content.filter((b) => b.type === "tool_use");
      if (toolUseBlocks.length === 0) {
        continue;
      }

      const nextMsg = messages[i + 1];
      expect(nextMsg).toBeDefined();
      expect(nextMsg.role).toBe("user");

      for (const tu of toolUseBlocks) {
        if (tu.type !== "tool_use") {
          continue;
        }
        const hasResult = nextMsg.content.some(
          (b) => b.type === "tool_result" && b.tool_use_id === tu.id,
        );
        expect(hasResult).toBe(true);
      }
    }
  });
});
