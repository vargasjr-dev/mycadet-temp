import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { initializeDb } from "../persistence/db-init.js";
import { getWorkspaceDir } from "../util/layout.js";

await initializeDb();

const mockProviderStub = { name: "mock-provider" };
mock.module("../providers/registry.js", () => ({
  getProvider: () => mockProviderStub,
  initializeProviders: async () => {},
  listProviders: () => ["anthropic", "openai", "gemini"],
  resolveProviderFromConnection: async () => mockProviderStub,
}));

let mockDbMessages: Array<{
  id: string;
  role: string;
  content: unknown;
  createdAt: number;
  metadata?: string | null;
}> = [];
let mockConversation: Record<string, unknown> | null = null;

let failNextProcessingWrite = false;
mock.module("../persistence/conversation-crud.js", () => ({
  setConversationProcessingStartedAt: () => {
    if (failNextProcessingWrite) {
      failNextProcessingWrite = false;
      throw new Error("database is locked (SQLITE_BUSY)");
    }
  },
  isConversationProcessing: () => false,
  setConversationOriginChannelIfUnset: () => {},
  setConversationOriginInterfaceIfUnset: () => {},
  updateConversationContextWindow: () => {},
  deleteMessageById: () => {},
  provenanceFromTrustContext: (ctx?: { trustClass?: string }) =>
    ctx
      ? { provenanceTrustClass: ctx.trustClass }
      : { provenanceTrustClass: "unknown" },
  getConversationOriginInterface: () => null,
  getConversationOriginChannel: () => null,
  getMessages: () => mockDbMessages,
  selectSightFrameCaptureTimes: () => new Map<string, number>(),
  getConversation: () =>
    mockConversation ?? {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    },
  createConversation: () => ({ id: "conv-1" }),
  addMessage: async (
    convId: string,
    role: string,
    content: string,
    options?: {
      id?: string;
      metadata?: Record<string, unknown>;
      insertPrecondition?: () => boolean;
    },
  ) => {
    await beforeMessageInsert?.(options?.id);
    if (options?.insertPrecondition && !options.insertPrecondition()) {
      throw new Error("Message insert cancelled");
    }
    for (const needle of addMessageShouldThrowForContent) {
      if (content.includes(needle)) {
        throw new Error(`Simulated addMessage failure for content: ${needle}`);
      }
    }
    const id = options?.id ?? `msg-${Date.now()}-${capturedAddMessages.length}`;
    capturedAddMessages.push({
      id,
      role,
      content,
      metadata: options?.metadata,
    });
    addMessageCalls.push({ convId, role, content });
    return { id };
  },
  updateConversationUsage: () => {},
  updateConversationTitle: () => {},
  setConversationHistoryStrippedAt: () => {},
  getMessageById: (id: string) =>
    capturedAddMessages.find((message) => message.id === id) ?? null,
  getLastUserTimestampBefore: () => 0,
  reserveMessage: mock(async () => ({ id: "msg-reserve" })),
  updateMessageContent: mock(() => {}),
  recordConversationPersistedSeq: (id: string, seq: number) => {
    capturedPersistedSeqs.push({ id, seq });
  },
}));

import { rmSync, writeFileSync } from "node:fs";
import { afterAll } from "bun:test";

import { z } from "zod";

import { setConfig } from "../__tests__/helpers/set-config.js";
import { waitFor } from "../__tests__/helpers/wait-for.js";
import { CompactionCircuit } from "../agent/compaction-circuit.js";
import type { AgentEvent, AgentLoopRunResult } from "../agent/loop.js";
import type {
  CheckpointDecision,
  CheckpointInfo,
  ExitReason,
} from "../agent/loop.js";
import type { SyncChangedEvent } from "../api/events/sync-changed.js";
import type { AssistantEvent } from "../api/index.js";
import type { emitAssistantReplyNotification } from "../notifications/assistant-reply-producer.js";
import { resetPluginRegistryAndRegisterDefaults } from "../plugins/defaults/index.js";
import type { Message } from "../providers/types.js";
import type { ProviderResponse } from "../providers/types.js";
import { buildAssistantEvent } from "../runtime/assistant-event.js";
import { assistantEventHub } from "../runtime/assistant-event-hub.js";
import { stampAndBuffer } from "../runtime/assistant-stream-state.js";
import { createAbortReason } from "../util/abort-reasons.js";
import { Conversation } from "./conversation.js";
import { QueueDrainReason } from "./conversation-queue-manager.js";
import { QueuePolicy } from "./conversation-queue-manager.js";
import { MessageQueue } from "./conversation-queue-manager.js";
import {
  clearAllActiveConversations,
  getOrCreateConversation,
} from "./conversation-store.js";
import { conversationMessagesSyncTag } from "./message-types/sync.js";
import type { TrustContext } from "./trust-context-types.js";

function makeConversation(): Conversation {
  const provider = {
    name: "mock",
    sendMessage: async () => ({
      content: [],
      model: "mock",
      usage: { inputTokens: 0, outputTokens: 0 },
      stopReason: "end_turn",
    }),
  };
  const conv = new Conversation(
    "conv-1",
    provider,
    "system prompt",
    () => {},
    getWorkspaceDir(),
    { maxTokens: 4096 },
  );
  conv.setTrustContext({ trustClass: "guardian", sourceChannel: "cadet" });
  return conv;
}

function textBlocks(content: ReadonlyArray<{ type: string; text?: string }>) {
  return content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text);
}

describe("loadFromDb with historyStrippedAt", () => {
  beforeEach(() => {
    mockDbMessages = [];
    mockConversation = null;
  });

  test("tags harness output without treating it as assistant speech", async () => {
    const source = { messageId: "a", timestamp: new Date(0).toISOString() };
    mockDbMessages = [
      {
        id: "u",
        role: "user",
        createdAt: 1,
        content: [{ ...source, type: "deleted", text: "gone", deletedAt: 2 }],
      },
      {
        id: "a",
        role: "assistant",
        createdAt: 3,
        content: [
          { type: "text", text: "Answer" },
          { ...source, type: "system_card", text: "A & </system_card>" },
          {
            ...source,
            type: "provider_error",
            text: "Offline",
            providerError: {},
          },
          { ...source, type: "no_response" },
          { ...source, type: "deleted", deletedAt: 4, text: "Previous reply" },
        ],
      },
    ];
    const conversation = makeConversation();
    await conversation.loadFromDb();
    const rows = conversation.getMessages();
    expect(textBlocks(rows[0].content)).toEqual(["<deleted/>"]);
    expect(textBlocks(rows[1].content)).toEqual([
      "Answer",
      "<system_card>A &amp; &lt;/system_card&gt;</system_card>",
      "<provider_error>Offline</provider_error>",
      "<no_response/>",
      "<deleted>Previous reply</deleted>",
    ]);
  });

  test("strips injection prefixes from pre-strip user content", async () => {
    const historyStrippedAt = 1000;
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      historyStrippedAt,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [
          {
            type: "text",
            text: "<channel_capabilities>old</channel_capabilities>",
          },
          { type: "text", text: "Hello" },
        ],
        createdAt: 500,
      },
      {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "Hi back" }],
        createdAt: 600,
      },
      {
        id: "m3",
        role: "user",
        content: [
          {
            type: "text",
            text: "<channel_capabilities>fresh</channel_capabilities>",
          },
          { type: "text", text: "Second turn" },
        ],
        createdAt: 1500,
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(messages).toHaveLength(3);
    expect(textBlocks(messages[0].content)).toEqual(["Hello"]);
    expect(textBlocks(messages[1].content)).toEqual(["Hi back"]);
    expect(textBlocks(messages[2].content)).toEqual([
      "<channel_capabilities>fresh</channel_capabilities>",
      "Second turn",
    ]);
  });

  test("skips metadata rehydration for pre-strip messages", async () => {
    const historyStrippedAt = 1000;
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      historyStrippedAt,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "Pre-strip turn" }],
        createdAt: 500,
        metadata: JSON.stringify({
          pkbContextBlock: "<knowledge_base>stale</knowledge_base>",
        }),
      },
      {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "Reply" }],
        createdAt: 600,
      },
      {
        id: "m3",
        role: "user",
        content: [{ type: "text", text: "Mid post-strip turn" }],
        createdAt: 1500,
        metadata: JSON.stringify({
          pkbContextBlock: "<knowledge_base>kept</knowledge_base>",
        }),
      },
      {
        id: "m4",
        role: "assistant",
        content: [{ type: "text", text: "Tail reply" }],
        createdAt: 1600,
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(textBlocks(messages[0].content)).toEqual(["Pre-strip turn"]);
    expect(textBlocks(messages[2].content).join("\n")).toContain(
      "<knowledge_base>kept</knowledge_base>",
    );
  });

  test("leaves messages untouched when historyStrippedAt is null", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      historyStrippedAt: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [
          {
            type: "text",
            text: "<channel_capabilities>kept</channel_capabilities>",
          },
          { type: "text", text: "Hi" },
        ],
        createdAt: 500,
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(textBlocks(messages[0].content)).toEqual([
      "<channel_capabilities>kept</channel_capabilities>",
      "Hi",
    ]);
  });
});

/**
 * Unit tests for Conversation.injectInheritedContext() and
 * Conversation.getCurrentSystemPrompt().
 *
 * These methods are thin enough to test via a minimal stub that mirrors the
 * Conversation fields they touch, avoiding the heavyweight constructor
 * dependencies.
 */

/**
 * Minimal stub that replicates the subset of Conversation used by
 * injectInheritedContext() and getCurrentSystemPrompt().
 */
function createStub(systemPrompt: string) {
  const messages: Message[] = [];
  return {
    messages,
    systemPrompt,

    injectInheritedContext(messages: Message[]): void {
      if (this.messages.length !== 0) {
        throw new Error(
          "injectInheritedContext must be called before any messages have been added",
        );
      }
      this.messages = [...messages];
    },

    getCurrentSystemPrompt(): string {
      return this.systemPrompt;
    },
  };
}

const sampleMessages: Message[] = [
  { role: "user", content: [{ type: "text", text: "Hello from parent" }] },
  {
    role: "assistant",
    content: [{ type: "text", text: "Hi there, I am the assistant" }],
  },
  {
    role: "user",
    content: [{ type: "text", text: "Follow-up question" }],
  },
];

describe("Conversation.injectInheritedContext", () => {
  test("injected messages appear in this.messages after injection", () => {
    const stub = createStub("You are a helpful assistant.");
    stub.injectInheritedContext(sampleMessages);

    expect(stub.messages).toHaveLength(3);
    expect(stub.messages[0]).toEqual(sampleMessages[0]);
    expect(stub.messages[1]).toEqual(sampleMessages[1]);
    expect(stub.messages[2]).toEqual(sampleMessages[2]);
  });

  test("injected messages are a shallow copy, not the same array reference", () => {
    const stub = createStub("prompt");
    stub.injectInheritedContext(sampleMessages);

    expect(stub.messages).not.toBe(sampleMessages);
    // Individual message objects are shared (shallow copy)
    expect(stub.messages[0]).toBe(sampleMessages[0]);
  });

  test("assertion fires if called after messages have been added", () => {
    const stub = createStub("prompt");
    // Simulate a message already being present (as if persistUserMessage was called)
    stub.messages.push({
      role: "user",
      content: [{ type: "text", text: "existing message" }],
    });

    expect(() => stub.injectInheritedContext(sampleMessages)).toThrow(
      "injectInheritedContext must be called before any messages have been added",
    );
  });

  test("injecting an empty array leaves messages empty", () => {
    const stub = createStub("prompt");
    stub.injectInheritedContext([]);

    expect(stub.messages).toHaveLength(0);
  });
});

describe("Conversation.getCurrentSystemPrompt", () => {
  test("returns the construction-time system prompt", () => {
    const prompt = "You are a research assistant with deep knowledge.";
    const stub = createStub(prompt);

    expect(stub.getCurrentSystemPrompt()).toBe(prompt);
  });

  test("returns empty string when constructed with empty prompt", () => {
    const stub = createStub("");
    expect(stub.getCurrentSystemPrompt()).toBe("");
  });
});

/**
 * Verifies that `callSite` threads from `Conversation.processMessage`
 * options all the way down to the per-call provider config, and that
 * user-initiated turns default to `'mainAgent'` when no caller-supplied
 * `callSite` is set.
 *
 * The test mocks `AgentLoop.run()` so it can capture the `callSite` option
 * the conversation passes via `AgentLoopRunOptions` after `processMessage`
 * runs the slash-resolver and runtime-injection pipeline. Adapter callers
 * (heartbeat, filing, scheduler) pass an explicit `callSite` so
 * `RetryProvider` resolves their per-call config from `llm.callSites.<id>`.
 */

// Use an object wrapper so TypeScript doesn't narrow the captured type to
// `undefined` based on the initial assignment in the test setup.
const captured: {
  callSite?: string;
  constructorConfig?: Record<string, unknown>;
} = {};

function clearCaptured(): void {
  captured.callSite = undefined;
  captured.constructorConfig = undefined;
}

// Connection-aware resolver path: satisfy
// `tryResolveProviderForConnectionName` lookups so resolveDefaultProvider
// returns a usable provider for the inline `anthropic-conn` fixture.

// Seed the workspace config for real. The main-agent call-site tweak applies
// last over the winning profile, so it fully pins the provider/connection/
// model these tests run under. Memory is disabled so no memory subsystem work
// runs inside these turns.
setConfig("llm", {
  callSites: {
    mainAgent: {
      provider: "anthropic",
      provider_connection: "anthropic-conn",
      model: "claude-opus-4-6",
    },
  },
});
setConfig("memory", { enabled: false, v2: { enabled: false } });

// Stub workspace-git so the test doesn't run real `git init` / `git add -A`
// against the workingDir. On GitHub-hosted runners /tmp contains
// root-owned systemd-private-* directories that return EACCES, and the
// resulting retry/backoff path takes several seconds — enough to time
// out this test even though the callSite-threading assertion is unrelated.

// Mock AgentLoop to capture the callSite argument that runAgentLoopImpl passes
// via the options object (see assistant/src/agent/loop.ts → AgentLoopConstructorOptions).

function makeCallSiteConversation(
  speedOverride?: "standard" | "fast",
): Conversation {
  const provider = {
    name: "mock",
    async sendMessage(): Promise<ProviderResponse> {
      return {
        content: [{ type: "text", text: "hi" }],
        model: "mock",
        usage: { inputTokens: 0, outputTokens: 0 },
        stopReason: "end_turn",
      };
    },
  };
  return new Conversation(
    "conv-1",
    provider,
    "system prompt",
    () => {},
    getWorkspaceDir(),
    { maxTokens: 4096, speedOverride },
  );
}

describe("processMessage callSite threading", () => {
  test("threads options.callSite='heartbeatAgent' down to agentLoop.run()", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [];
    clearCaptured();

    const conversation = makeCallSiteConversation();
    await conversation.loadFromDb();

    await conversation.processMessage({
      content: "Heartbeat tick",
      attachments: [],
      callSite: "heartbeatAgent",
    });

    expect(captured.callSite).toBe("heartbeatAgent");
  });

  test("defaults to 'mainAgent' when not supplied", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [];
    clearCaptured();

    const conversation = makeCallSiteConversation();
    await conversation.loadFromDb();

    await conversation.processMessage({
      content: "Plain user message",
      attachments: [],
    });

    expect(captured.callSite).toBe("mainAgent");
  });

  test("does not pin default maxTokens when maxResponseTokens is absent", async () => {
    mockConversation = {
      id: "conv-store-default",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [];
    clearCaptured();
    clearAllActiveConversations();

    await getOrCreateConversation("conv-store-default");

    expect(captured.constructorConfig?.maxTokens).toBeUndefined();
  });

  test("preserves explicit maxResponseTokens at conversation creation", async () => {
    mockConversation = {
      id: "conv-store-explicit",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [];
    clearCaptured();
    clearAllActiveConversations();

    await getOrCreateConversation("conv-store-explicit", {
      maxResponseTokens: 1234,
    });

    expect(captured.constructorConfig?.maxTokens).toBe(1234);
  });

  test("applies clientTimezone in the create and reuse transport metadata path", async () => {
    mockConversation = {
      id: "conv-store-client-timezone",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [];
    clearCaptured();
    clearAllActiveConversations();

    const conversation = await getOrCreateConversation(
      "conv-store-client-timezone",
      {
        transport: {
          channelId: "cadet",
          interfaceId: "macos",
          clientTimezone: "america/new_york",
        },
      },
    );

    expect(conversation.clientTimezone).toBe("America/New_York");

    await getOrCreateConversation("conv-store-client-timezone", {
      transport: {
        channelId: "cadet",
        interfaceId: "ios",
        clientTimezone: "europe/london",
      },
    });

    expect(conversation.clientTimezone).toBe("Europe/London");
  });

  test("applies clientOs in the create and reuse transport metadata path", async () => {
    mockConversation = {
      id: "conv-store-client-os",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [];
    clearCaptured();
    clearAllActiveConversations();

    // `interface` is always the transport surface (here "web"); the OS is
    // carried separately as `clientOs` and must be applied on both the create
    // and reuse paths so each turn reflects its own surface.
    const conversation = await getOrCreateConversation("conv-store-client-os", {
      transport: {
        channelId: "cadet",
        interfaceId: "web",
        clientOs: "macos",
      },
    });

    expect(conversation.clientOs).toBe("macos");

    await getOrCreateConversation("conv-store-client-os", {
      transport: {
        channelId: "cadet",
        interfaceId: "web",
        clientOs: "ios",
      },
    });

    expect(conversation.clientOs).toBe("ios");
  });
});

mock.module("../providers/inference/connections.js", () => ({
  getConnection: (_db: unknown, name: string) => ({
    id: 1,
    name,
    provider: "anthropic",
    auth_strategy: "user_managed_credential",
    credential_alias: null,
    metadata_json: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }),
}));

mock.module("../agent/loop.js", () => ({
  AgentLoop: class {
    compactionCircuit = new CompactionCircuit("test-conv");
    constructor(options?: {
      provider?: unknown;
      systemPrompt?: string;
      config?: Record<string, unknown>;
    }) {
      captured.constructorConfig = options?.config;
    }
    getToolTokenBudget() {
      return 0;
    }
    getResolvedTools() {
      return [];
    }
    async run(options: {
      messages: Message[];
      onEvent: (event: AgentEvent) => void | Promise<void>;
      callSite?: string;
      onCheckpoint?: (
        checkpoint: CheckpointInfo,
      ) => CheckpointDecision | Promise<CheckpointDecision>;
    }): Promise<AgentLoopRunResult> {
      const { messages, onEvent } = options;
      if (queueFakeMode === "slash") {
        const history = await new Promise<Message[]>((resolve, reject) => {
          pendingRuns.push({ resolve, reject, messages, onEvent });
        });
        return {
          history,
          exitReason: null,
          newMessages: history.slice(messages.length),
        };
      }
      if (queueFakeMode === "big") {
        return new Promise<AgentLoopRunResult>((resolveResult, reject) => {
          const pending: PendingRunConversationQueue = {
            resolve: (history: Message[]) =>
              resolveResult({
                history,
                exitReason: pending.exitReason,
                newMessages: history.slice(messages.length),
              }),
            reject,
            messages,
            onEvent,
            exitReason: null,
            onCheckpoint: options?.onCheckpoint
              ? async (checkpoint) => {
                  const decision = await options.onCheckpoint!(checkpoint);
                  pending.exitReason =
                    decision === "continue" ? null : decision;
                  return decision;
                }
              : undefined,
          };
          pendingRuns.push(pending);
        });
      }
      captured.callSite = options.callSite;
      // Prime the assistant row anchor — production code emits this from
      // `AgentLoop.run` just before `provider.sendMessage`.
      await onEvent({ type: "llm_call_started" });
      agentLoopRunCount++;
      agentLoopRunCalled = true;
      const shouldError = firstRunErrorMode === "ordering";
      if (shouldError) {
        onEvent({
          type: "usage",
          inputTokens: 0,
          outputTokens: 0,
          model: "mock",
          providerDurationMs: 0,
        });
        onEvent({
          type: "error",
          error: new Error(
            "tool_result blocks that are not immediately after a tool_use block",
          ),
        });
        return { history: [...messages], exitReason: null, newMessages: [] };
      }
      onEvent({
        type: "usage",
        inputTokens: 10,
        outputTokens: 20,
        model: "mock",
        providerDurationMs: 50,
      });
      const history = [...messages];
      const assistantMsg: Message = {
        role: "assistant",
        content: [{ type: "text", text: "response" }],
      };
      history.push(assistantMsg);
      onEvent({ type: "message_complete", message: assistantMsg });
      return { history, exitReason: null, newMessages: [assistantMsg] };
    }
  },
}));

mock.module("../plugins/defaults/compaction/window-manager.js", () => ({
  ContextWindowManager: class {
    estimateInputTokens() {
      return 0;
    }
    get tokenCountInputs() {
      return { systemPrompt: "", tools: undefined };
    }
    conversationId: string | undefined;
    constructor(options?: { conversationId?: string }) {
      this.conversationId = options?.conversationId;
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

// Disable memory for real so no memory subsystem work runs inside these turns.
setConfig("memory", { enabled: false, v2: { enabled: false } });

// Token estimator: return a small value (well within budget) so the loop's
// pre-call budget gate does not trip in these tests. Stub both the calibrated
// and raw entry points.

// Track how many times agentLoop.run was called
let agentLoopRunCount = 0;
let firstRunErrorMode: "none" | "ordering" = "ordering";

function makeConversationConversationProviderRetryRepair(): Conversation {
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
    "conv-1",
    provider,
    "system prompt",
    () => {},
    getWorkspaceDir(),
    { maxTokens: 4096 },
  );
}

describe("terminal provider ordering error", () => {
  beforeEach(() => {
    agentLoopRunCount = 0;
    firstRunErrorMode = "ordering";
    // The compaction pipeline runs through the plugin registry; re-register
    // every default so it has a middleware to dispatch to. Collaborators are
    // mocked above, so the default plugins' delegates go through the mocked
    // implementations.
    resetPluginRegistryAndRegisterDefaults();
  });

  test("surfaces a durable conversation error without re-running the loop", async () => {
    // GIVEN the agent loop reports an unrecovered ordering error
    firstRunErrorMode = "ordering";
    const conversation = makeConversationConversationProviderRetryRepair();
    await conversation.loadFromDb();

    // WHEN the conversation processes a message
    const events: Array<Record<string, unknown>> = [];
    await conversation.processMessage({
      content: "Hello",
      attachments: [],
      onEvent: (msg) => events.push(msg),
    });

    // THEN the wrapper invokes the loop exactly once — ordering recovery is
    // the loop's responsibility, not a wrapper-level re-run
    expect(agentLoopRunCount).toBe(1);

    // AND the error is surfaced as a durable conversation_error consistent
    // with every other terminal provider error
    const conversationError = events.find(
      (e) => e.type === "conversation_error",
    );
    expect(conversationError).toBeDefined();
    expect(conversationError?.code).toBe("PROVIDER_ORDERING");
  });

  test("runs the loop once and emits no error on a normal turn", async () => {
    // GIVEN the agent loop completes the turn without error
    firstRunErrorMode = "none";
    const conversation = makeConversationConversationProviderRetryRepair();
    await conversation.loadFromDb();

    // WHEN the conversation processes a message
    const events: Array<Record<string, unknown>> = [];
    await conversation.processMessage({
      content: "Hello",
      attachments: [],
      onEvent: (msg) => events.push(msg),
    });

    // THEN the loop ran once and the assistant response was persisted
    expect(agentLoopRunCount).toBe(1);
    expect(events.some((e) => e.type === "conversation_error")).toBe(false);
    const messages = conversation.getMessages();
    expect(messages[messages.length - 1].role).toBe("assistant");
  });
});

mock.module("../context/token-estimator.js", () => ({
  estimatePromptTokens: () => 1000,
  estimatePromptTokensRaw: () => 1000,
  estimatePromptTokensWithTools: () => 1000,
  estimateToolsTokens: () => 0,
}));
// ---------------------------------------------------------------------------
// Mocks — must precede the Conversation import so Bun applies them at load time.
// ---------------------------------------------------------------------------

const addMessageCalls: Array<{
  convId: string;
  role: string;
  content: string;
}> = [];

// Mock skill catalog — "start-the-day" and "browser" are available

// Avoid real workspace-git initialization on /tmp — on CI runners,
// `git add -A` under /tmp hits permission errors on systemd-private dirs,
// which blocks `runAgentLoopImpl` for long enough to trip the test's
// 5s timeout before `AgentLoop.run` is invoked.

// ---------------------------------------------------------------------------
// AgentLoop mock — tracks whether run() was called
// ---------------------------------------------------------------------------

let agentLoopRunCalled = false;

// ---------------------------------------------------------------------------
// Import Conversation AFTER mocks are registered.
// ---------------------------------------------------------------------------

function makeConversationConversationSlashUnknown(): Conversation {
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
    "conv-1",
    provider,
    "system prompt",
    () => {},
    getWorkspaceDir(),
    { maxTokens: 4096 },
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Conversation slash command — passthrough for unknown tokens", () => {
  beforeEach(() => {
    agentLoopRunCalled = false;
    addMessageCalls.length = 0;
  });

  test("unknown slash-like input passes through to agent loop", async () => {
    const conversation = makeConversationConversationSlashUnknown();
    await conversation.processMessage({
      content: "/not-a-skill",
      attachments: [],
    });

    // Should go through the normal agent loop path
    expect(agentLoopRunCalled).toBe(true);
  });

  test("normal messages still go through standard path", async () => {
    const conversation = makeConversationConversationSlashUnknown();
    const events: AssistantEvent[] = [];
    await conversation.processMessage({
      content: "hello world",
      attachments: [],
      onEvent: (msg) => events.push(msg),
    });
    expect(agentLoopRunCalled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Mocks — must precede the Conversation import so Bun applies them at load time.
// ---------------------------------------------------------------------------

// Mock skill catalog — "start-the-day" is available

// ---------------------------------------------------------------------------
// Controllable AgentLoop mock.
// ---------------------------------------------------------------------------

interface PendingRun {
  reject: (err: Error) => void;
  resolve: (history: Message[]) => void;
  messages: Message[];
  onEvent: (event: AgentEvent) => void | Promise<void>;
}

let pendingRuns: Array<PendingRun | PendingRunConversationQueue> = [];
let queueFakeMode: "slash" | "big" | null = null;

// Avoid real workspace-git initialization on /tmp — on CI runners,
// `git add -A` under /tmp hits permission errors on systemd-private dirs,
// which blocks `runAgentLoopImpl` for long enough to trip the test's
// `waitForPendingRun` 2s timeout before `AgentLoop.run` is invoked.

// ---------------------------------------------------------------------------
// Import Conversation AFTER mocks are registered.
// ---------------------------------------------------------------------------

function makeConversationConversationSlashQueue(): Conversation {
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
  const conversation = new Conversation(
    "conv-1",
    provider,
    "system prompt",
    () => {},
    getWorkspaceDir(),
    { maxTokens: 4096 },
  );
  return conversation;
}

async function waitForPendingRun(
  count: number,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (pendingRuns.length < count) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `Timed out waiting for ${count} pending runs (have ${pendingRuns.length})`,
      );
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function resolveRun(index: number) {
  const run = pendingRuns[index];
  if (!run) {
    throw new Error(`No pending run at index ${index}`);
  }
  const assistantMsg: Message = {
    role: "assistant",
    content: [{ type: "text", text: `reply-${index}` }],
  };
  // Prime the assistant row anchor — production code emits this from
  // `AgentLoop.run` just before `provider.sendMessage`.
  await run.onEvent({ type: "llm_call_started" });
  await run.onEvent({
    type: "usage",
    inputTokens: 10,
    outputTokens: 5,
    model: "mock",
    providerDurationMs: 100,
  });
  await run.onEvent({ type: "message_complete", message: assistantMsg });
  run.resolve([...run.messages, assistantMsg]);
}

function syncChangedMessages(): {
  messages: SyncChangedEvent[];
  dispose: () => void;
} {
  const messages: SyncChangedEvent[] = [];
  const subscription = assistantEventHub.subscribe({
    type: "process",
    callback: (event) => {
      if (event.message.type === "sync_changed") {
        messages.push(event.message);
      }
    },
  });
  return {
    messages,
    dispose: () => subscription.dispose(),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Conversation queue — slash-like messages pass through to agent loop", () => {
  beforeEach(() => {
    pendingRuns = [];
    queueFakeMode = "slash";
  });

  afterEach(() => {
    queueFakeMode = null;
  });

  test("queued slash-like input does not stall queue — batches with siblings", async () => {
    const conversation = makeConversationConversationSlashQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const eventsSlash: AssistantEvent[] = [];
    const events3: AssistantEvent[] = [];

    // Start first message — blocks on agent loop
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue a slash-like passthrough and a normal passthrough after it.
    // Both resolve to passthrough, so the batch builder groups them into one run.
    conversation.enqueueMessage({
      content: "/not-a-skill",
      onEvent: (e) => eventsSlash.push(e),
      requestId: "req-slash",
    });
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: (e) => events3.push(e),
      requestId: "req-3",
    });
    expect(conversation.getQueueDepth()).toBe(2);

    // Complete first run — drain pulls both queued messages into one batched run.
    await resolveRun(0);
    await p1;
    await waitForPendingRun(2);

    // Both batched clients see their own message_dequeued.
    expect(eventsSlash.some((e) => e.type === "message_dequeued")).toBe(true);
    expect(events3.some((e) => e.type === "message_dequeued")).toBe(true);

    // Exactly 2 runs total: msg-1 + batched [/not-a-skill, msg-3].
    expect(pendingRuns.length).toBe(2);

    await resolveRun(1);
    await new Promise((r) => setTimeout(r, 50));
  });

  test("batched queued messages with the same event sink do not duplicate assistant stream events", async () => {
    const conversation = makeConversationConversationSlashQueue();
    await conversation.loadFromDb();

    const sharedEvents: AssistantEvent[] = [];
    const sharedOnEvent = (event: AssistantEvent) => sharedEvents.push(event);

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: sharedOnEvent,
      requestId: "req-2",
    });
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: sharedOnEvent,
      requestId: "req-3",
    });

    resolveRun(0);
    await p1;
    await waitForPendingRun(2);

    expect(
      sharedEvents.filter((event) => event.type === "message_dequeued"),
    ).toHaveLength(2);

    sharedEvents.length = 0;
    resolveRun(1);
    await new Promise((r) => setTimeout(r, 50));

    expect(
      sharedEvents.filter((event) => event.type === "message_complete"),
    ).toHaveLength(1);
  });

  test("queued skill-name slash passes through as-is", async () => {
    const conversation = makeConversationConversationSlashQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const eventsSlash: AssistantEvent[] = [];

    // Start first message — blocks on agent loop
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue a slash command that matches a skill name — still passes through
    conversation.enqueueMessage({
      content: "/start-the-day",
      onEvent: (e) => eventsSlash.push(e),
      requestId: "req-slash",
    });

    // Complete first run — triggers drain
    await resolveRun(0);
    await p1;
    await waitForPendingRun(2);

    // The slash message goes through the agent loop unchanged
    const lastUserMsg =
      pendingRuns[1].messages[pendingRuns[1].messages.length - 1];
    expect(lastUserMsg.role).toBe("user");
    const text = lastUserMsg.content
      .filter((b) => b.type === "text")
      .map((b) => z.looseObject({ text: z.string() }).parse(b).text)
      .join("");
    // Content passes through as-is — no rewriting
    expect(text).toContain("/start-the-day");

    await resolveRun(1);
    await new Promise((r) => setTimeout(r, 50));
  });

  test("passthrough batch is terminated by a /compact in the middle of the queue", async () => {
    const conversation = makeConversationConversationSlashQueue();
    await conversation.loadFromDb();

    const eventsHi: AssistantEvent[] = [];
    const eventsCompact: AssistantEvent[] = [];
    const eventsBye: AssistantEvent[] = [];

    // Start in-flight message
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue ["hi", "/compact", "bye"]. /compact is non-passthrough, so the
    // batch builder stops at "hi" (length-1 batch → drainSingleMessage). Then
    // /compact takes its short-circuit path (no new runAgentLoop), and "bye"
    // drains as its own run.
    conversation.enqueueMessage({
      content: "hi",
      onEvent: (e) => eventsHi.push(e),
      requestId: "req-hi",
    });
    conversation.enqueueMessage({
      content: "/compact",
      onEvent: (e) => eventsCompact.push(e),
      requestId: "req-compact",
    });
    conversation.enqueueMessage({
      content: "bye",
      onEvent: (e) => eventsBye.push(e),
      requestId: "req-bye",
    });
    expect(conversation.getQueueDepth()).toBe(3);

    // Resolve msg-1 → drain pulls only "hi" (batch builder stops at /compact).
    await resolveRun(0);
    await p1;
    await waitForPendingRun(2);

    expect(pendingRuns.length).toBe(2);
    expect(eventsHi.some((e) => e.type === "message_dequeued")).toBe(true);

    // Resolve "hi" → /compact short-circuits without a new runAgentLoop, then
    // drains "bye" as its own run.
    await resolveRun(1);
    await waitForPendingRun(3);

    expect(eventsCompact.some((e) => e.type === "message_complete")).toBe(true);
    expect(eventsBye.some((e) => e.type === "message_dequeued")).toBe(true);
    expect(pendingRuns.length).toBe(3);

    await resolveRun(2);
    await new Promise((r) => setTimeout(r, 50));
  });

  test("/compact failure still emits message-history sync after persisting the user message", async () => {
    const conversation = makeConversationConversationSlashQueue();
    await conversation.loadFromDb();
    conversation.forceCompact = async () => {
      throw new Error("compaction failed");
    };

    const sync = syncChangedMessages();
    try {
      await expect(
        conversation.processMessage({
          content: "/compact",
          attachments: [],
          requestId: "req-compact",
        }),
      ).rejects.toThrow("compaction failed");

      await waitFor(
        () =>
          sync.messages.some(
            (message) =>
              message.tags.length === 1 &&
              message.tags[0] === conversationMessagesSyncTag("conv-1"),
          ),
        {
          message:
            "Timed out waiting for /compact failure message-history sync tag",
        },
      );
    } finally {
      sync.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// Mocks — must precede the Conversation import so Bun applies them at load time.
// ---------------------------------------------------------------------------

// Seed the workspace config for real: memory off so no memory subsystem work
// runs inside these turns, and a short permission timeout so any permission
// wait resolves quickly.
setConfig("memory", { enabled: false, v2: { enabled: false } });
setConfig("timeouts", { permissionTimeoutSec: 1 });

const capturedAddMessages: Array<{
  id: string;
  role: string;
  content: string;
  metadata?: Record<string, unknown>;
}> = [];

/** Snapshot↔stream anchor advances recorded via `recordConversationPersistedSeq`. */
const capturedPersistedSeqs: Array<{ id: string; seq: number }> = [];

/**
 * Content substrings that should cause `addMessage` to throw — used to
 * simulate a mid-batch persist failure (e.g. a DB error on a specific
 * tail message while its siblings succeed).
 */
const addMessageShouldThrowForContent = new Set<string>();
let beforeMessageInsert: ((requestId?: string) => Promise<void>) | undefined;

const mockStampTurnOutcome = mock(() => {});

const emitAssistantReplyNotificationMock = mock<
  typeof emitAssistantReplyNotification
>(async () => {});

let linkAttachmentShouldThrow = false;
let mockAttachmentIdCounter = 0;

// ---------------------------------------------------------------------------
// Workspace/git turn-commit test hooks.
// ---------------------------------------------------------------------------

const turnCommitCalls: Array<{
  workspaceDir: string;
  conversationId: string;
  turnNumber: number;
}> = [];
let turnCommitHangForever = false;

// ---------------------------------------------------------------------------
// Usage event capture for request-ID correlation tests.
// ---------------------------------------------------------------------------

interface CapturedUsageEvent {
  requestId: string | null;
  actor: string;
}

let capturedUsageEvents: CapturedUsageEvent[] = [];

// ---------------------------------------------------------------------------
// Controllable AgentLoop mock.
//
// Each `run()` call returns a promise that does NOT resolve until the test
// explicitly calls the stored `resolve` callback. This lets us simulate a
// long-running agent loop so we can enqueue messages while the first one is
// still "processing".
// ---------------------------------------------------------------------------

interface PendingRunConversationQueue extends PendingRun {
  onCheckpoint?: (
    checkpoint: CheckpointInfo,
  ) => CheckpointDecision | Promise<CheckpointDecision>;
  /**
   * Pause-reason recorded from the most recent `onCheckpoint` call, mirroring
   * how the production loop carries it back via {@link AgentLoopRunResult}.
   * `resolve(history)` packages this into the run result so the orchestrator
   * derives its handoff bookkeeping the same way it does against the real loop.
   */
  exitReason: ExitReason | null;
}

// ---------------------------------------------------------------------------
// Import Conversation AFTER mocks are registered.
// ---------------------------------------------------------------------------

type ConversationWithWorkspaceDeps = Conversation & {
  turnCommitLog?: Array<{
    workspaceDir: string;
    conversationId: string;
    turnNumber: number;
  }>;
};

function makeConversationConversationQueue(
  sendToClient?: (msg: AssistantEvent) => void,
): ConversationWithWorkspaceDeps {
  queueFakeMode = "big";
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
  const conversationWithWorkspaceDeps: ConversationWithWorkspaceDeps =
    new Conversation(
      "conv-1",
      provider,
      "system prompt",
      sendToClient ?? (() => {}),
      getWorkspaceDir(),
      { maxTokens: 4096 },
    );
  conversationWithWorkspaceDeps.getWorkspaceGitService = () => ({
    ensureInitialized: async () => {},
  });
  // Per-instance commit log: the shared turnCommitCalls counter also catches
  // commits from stale turns of EARLIER tests (an abort watchdog that fired
  // late under CI worker starvation drives the dead conversation's turn into
  // commitTurnChanges). Assertions scoped to this log stay race-free.
  const turnCommitLog: Array<{
    workspaceDir: string;
    conversationId: string;
    turnNumber: number;
  }> = [];
  conversationWithWorkspaceDeps.turnCommitLog = turnCommitLog;
  conversationWithWorkspaceDeps.commitTurnChanges = async (
    workspaceDir: string,
    conversationId: string,
    turnNumber: number,
  ) => {
    const entry = { workspaceDir, conversationId, turnNumber };
    turnCommitCalls.push(entry);
    turnCommitLog.push(entry);
    if (turnCommitHangForever) {
      // Simulate a commit that never resolves within the timeout budget
      await new Promise<void>(() => {});
    }
  };
  return conversationWithWorkspaceDeps;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * Resolve the Nth pending AgentLoop.run() call. Fires the minimal events
 * that `runAgentLoop` expects (usage + message_complete) so the conversation
 * cleanly transitions out of its processing state.
 */
async function resolveRunConversationQueue(index: number) {
  const run = pendingRuns[index];
  if (!run) {
    throw new Error(`No pending run at index ${index}`);
  }
  // Emit the events runAgentLoop expects
  const assistantMsg: Message = {
    role: "assistant",
    content: [{ type: "text", text: `reply-${index}` }],
  };
  // Prime the assistant row anchor — production code emits this from
  // `AgentLoop.run` just before `provider.sendMessage`.
  await run.onEvent({ type: "llm_call_started" });
  await run.onEvent({
    type: "usage",
    inputTokens: 10,
    outputTokens: 5,
    model: "mock",
    providerDurationMs: 100,
  });
  await run.onEvent({ type: "message_complete", message: assistantMsg });
  // Return updated history with the assistant message appended
  run.resolve([...run.messages, assistantMsg]);
}

beforeEach(() => {
  mockDbMessages = [];
  mockConversation = null;
  capturedAddMessages.length = 0;
  turnCommitCalls.length = 0;
  turnCommitHangForever = false;
  linkAttachmentShouldThrow = false;
  addMessageShouldThrowForContent.clear();
  beforeMessageInsert = undefined;
});

afterAll(() => {
  mock.restore();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Conversation message queue", () => {
  beforeEach(() => {
    pendingRuns = [];
  });

  test("second message is queued when conversation is busy (does not throw)", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const events2: AssistantEvent[] = [];

    // Start first message — this will block on AgentLoop.run
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });

    // Wait for the first AgentLoop.run to be registered
    await waitForPendingRun(1);

    // Conversation should now be processing
    expect(conversation.isProcessing()).toBe(true);

    // Enqueue second message — should NOT throw
    const result = conversation.enqueueMessage({
      content: "msg-2",
      onEvent: (e) => events2.push(e),
      requestId: "req-2",
    });
    expect(result.queued).toBe(true);
    expect(result.requestId).toBe("req-2");
    expect(conversation.getQueueDepth()).toBe(1);

    // Complete the first message
    await resolveRunConversationQueue(0);
    await p1;

    // After the first run resolves, the queue drains and triggers a second run.
    await waitForPendingRun(2);

    // The dequeued event should have been sent to events2
    expect(events2.some((e) => e.type === "message_dequeued")).toBe(true);

    // A second AgentLoop.run should now be pending
    expect(pendingRuns.length).toBe(2);

    // Complete the second run
    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("enqueueMessage drops an idle send unless the caller asks it to queue", () => {
    // The idle fast path stores nothing and reports `queued: false`, so a
    // caller that treats "not rejected" as success loses the message. Callers
    // that have already decided the send cannot run now pass `queueWhenIdle`
    // and own the drain kick.
    const conversation = makeConversationConversationQueue();
    expect(conversation.isProcessing()).toBe(false);

    const dropped = conversation.enqueueMessage({
      content: "idle-1",
      requestId: "idle-req-1",
    });
    expect(dropped.queued).toBe(false);
    expect(dropped.rejected).toBeUndefined();
    expect(conversation.getQueueDepth()).toBe(0);

    const queued = conversation.enqueueMessage({
      content: "idle-2",
      requestId: "idle-req-2",
      queueWhenIdle: true,
    });
    expect(queued.queued).toBe(true);
    expect(conversation.getQueueDepth()).toBe(1);
  });

  test("enqueueMessage captures the sender's trust, immune to a later slot change", async () => {
    // Trust must ride with the queued message. The conversation-level slot is
    // rewritten by whoever sends next, so a message that reads it at drain time
    // would run as the wrong actor. Capturing at enqueue is what makes the
    // drain's identity independent of who sent afterwards.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    conversation.setTrustContext({
      trustClass: "trusted_contact",
      sourceChannel: "slack",
      requesterExternalUserId: "U-contact",
    });

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({ content: "msg-2", requestId: "req-2" });

    // A different actor sends while the message waits, moving the slot.
    conversation.setTrustContext({
      trustClass: "guardian",
      sourceChannel: "cadet",
      requesterExternalUserId: "guardian-principal",
    });

    const queued = conversation.queue.peek(0);
    expect(queued?.requestId).toBe("req-2");
    expect(queued?.trustContext?.trustClass).toBe("trusted_contact");
    expect(queued?.trustContext?.requesterExternalUserId).toBe("U-contact");

    await resolveRunConversationQueue(0);
    await p1;
    await new Promise((r) => setTimeout(r, 10));
  });

  test("a drained slash exchange is stamped with its sender's provenance, not the slot's", async () => {
    // Provenance gates memory extraction and untrusted-content wrapping, so
    // the stamped class must be the actor whose message this is. The unknown-
    // slash drain branch persists an exchange for the queued sender; if the
    // guardian wrote the conversation slot while that message waited, the
    // rows must still carry the sender's class.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    conversation.setTrustContext({
      trustClass: "trusted_contact",
      sourceChannel: "slack",
      requesterExternalUserId: "U-contact",
    });

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "/definitely-not-a-command",
      requestId: "req-slash",
    });

    // The guardian moves the slot while the contact's message waits.
    conversation.setTrustContext({
      trustClass: "guardian",
      sourceChannel: "cadet",
      requesterExternalUserId: "guardian-principal",
    });

    capturedAddMessages.length = 0;
    await resolveRunConversationQueue(0);
    await p1;
    await new Promise((r) => setTimeout(r, 20));

    const exchange = capturedAddMessages.filter((m) =>
      m.content.includes("definitely-not-a-command"),
    );
    expect(exchange.length).toBeGreaterThan(0);
    for (const row of exchange) {
      expect(row.metadata?.provenanceTrustClass).toBe("trusted_contact");
    }
  });

  test("a drained turn keeps its sender's trust once the agent loop is running", async () => {
    // Exercises the real drain -> runAgentLoop ordering against a live
    // Conversation. The loop re-initializes the per-turn trust snapshot on
    // entry, so a drain that only stamped the field before calling it would
    // have that stamp silently undone and the turn would execute as whoever
    // sent most recently. Asserting inside the run is the point: checking
    // before the loop starts passes either way.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    conversation.setTrustContext({
      trustClass: "trusted_contact",
      sourceChannel: "slack",
      requesterExternalUserId: "U-contact",
    });

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({ content: "msg-2", requestId: "req-2" });

    // The guardian sends while the contact's message waits, moving the slot.
    conversation.setTrustContext({
      trustClass: "guardian",
      sourceChannel: "cadet",
      requesterExternalUserId: "guardian-principal",
    });

    // Finish the first turn so the queue drains into a second run.
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // Read while run 2 is in flight: this is what tool setup and the
    // guardian-request producers resolve against.
    expect(conversation.currentTurnTrustContext?.trustClass).toBe(
      "trusted_contact",
    );
    expect(conversation.currentTurnTrustContext?.requesterExternalUserId).toBe(
      "U-contact",
    );

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("the turn-context actor section describes the turn's actor, not the conversation's resting actor", async () => {
    // The drain carries its sender on the per-turn field and leaves the
    // resting slot naming the previous actor. The actor section is frozen at
    // turn start, so it has to read the turn's actor: reading the slot is what
    // told the guardian's own drained turn it was talking to a trusted
    // contact.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const contact: TrustContext = {
      trustClass: "trusted_contact",
      sourceChannel: "slack",
      requesterExternalUserId: "U-contact",
    };
    conversation.setTrustContext(contact);

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    const guardian: TrustContext = {
      trustClass: "guardian",
      sourceChannel: "cadet",
      requesterExternalUserId: "guardian-principal",
    };
    conversation.enqueueMessage({
      content: "msg-2",
      requestId: "req-2",
      trustContext: guardian,
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // Guard the test itself: the slot must disagree with the turn, or the
    // assertion below passes for the wrong reason.
    expect(conversation.getTrustContext()).toBe(contact);
    expect(conversation.currentTurnTrustContext).toBe(guardian);
    // A guardian turn renders no actor section, whatever the slot says.
    expect(conversation.currentTurnInboundActorContext).toBeNull();

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("the actor section names the drained contact while the slot holds the guardian", async () => {
    // The inverse direction, so the assertion above cannot pass merely because
    // the section is always absent: a contact's message drained behind the
    // guardian's turn must be described as that contact.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const guardian: TrustContext = {
      trustClass: "guardian",
      sourceChannel: "cadet",
      requesterExternalUserId: "guardian-principal",
    };
    conversation.setTrustContext(guardian);

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    const contact: TrustContext = {
      trustClass: "trusted_contact",
      sourceChannel: "slack",
      requesterExternalUserId: "U-contact",
    };
    conversation.enqueueMessage({
      content: "msg-2",
      requestId: "req-2",
      trustContext: contact,
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    expect(conversation.getTrustContext()).toBe(guardian);
    expect(conversation.currentTurnTrustContext).toBe(contact);
    expect(conversation.currentTurnInboundActorContext).toMatchObject({
      trustClass: "trusted_contact",
      sourceChannel: "slack",
      canonicalActorIdentity: "U-contact",
    });

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("a processMessage turn whose history reload fails puts the resting actor back", async () => {
    // `processMessage` is the commitment point, so it stamps the slot before
    // scoping history. A reload that throws starts no turn, and leaving the
    // stamp would attribute the conversation to a sender that never ran: an
    // actorless dispatch afterwards (a deferred wake) resolves the resting
    // slot and would inherit it.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const contact: TrustContext = {
      trustClass: "trusted_contact",
      sourceChannel: "slack",
      requesterExternalUserId: "U-contact",
    };
    conversation.setTrustContext(contact);

    conversation.loadFromDb = async () => {
      throw new Error("history store exploded");
    };

    const guardian: TrustContext = {
      trustClass: "guardian",
      sourceChannel: "cadet",
      requesterExternalUserId: "guardian-principal",
    };
    await expect(
      conversation.processMessage({
        content: "msg-1",
        attachments: [],
        onEvent: () => {},
        requestId: "req-1",
        trustContext: guardian,
      }),
    ).rejects.toThrow("history store exploded");

    expect(conversation.getTrustContext()).toBe(contact);
    expect(pendingRuns.length).toBe(0);
  });

  test("a processMessage turn keeps its turn-start trust when the slot moves before the loop opens", async () => {
    // processMessage is the third turn entry point, and the one a web turn
    // takes on an idle conversation (the route only enqueues while
    // isProcessing). It captures trust at turn start, then awaits several
    // times before the agent loop opens. The conversation slot is writable
    // throughout that window by paths that do not own this turn: live-voice
    // hydration stamp-and-restore, pointer elevation, the voice bridge.
    //
    // Driving a real Conversation with only AgentLoop.run mocked is what makes
    // this observable. A double that stubs runAgentLoop itself would skip the
    // re-read entirely and pass either way.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    conversation.setTrustContext({
      trustClass: "trusted_contact",
      sourceChannel: "slack",
      requesterExternalUserId: "U-contact",
    });

    // Land another actor's slot write inside the window, after the turn-start
    // capture and before the loop opens. persistUserMessage is awaited there.
    const originalPersist = conversation.persistUserMessage.bind(conversation);
    let slotMoved = false;
    conversation.persistUserMessage = async (opts) => {
      const result = await originalPersist(opts);
      conversation.setTrustContext({
        trustClass: "guardian",
        sourceChannel: "cadet",
        requesterExternalUserId: "guardian-principal",
      });
      // Also move the per-turn field, which is writable out-of-band: a wake
      // that settles inside this window restores its prior value there
      // (agent-wake stamps at :1470 and restores in a `finally` at :1554).
      // Covers both writers, so a fix that reads either one back at the agent
      // loop call still fails this test.
      conversation.currentTurnTrustContext = {
        trustClass: "guardian",
        sourceChannel: "cadet",
        requesterExternalUserId: "guardian-principal",
      };
      slotMoved = true;
      return result;
    };

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Guard the test itself: if the injection stopped running, the assertions
    // below would pass for the wrong reason.
    expect(slotMoved).toBe(true);
    expect(conversation.trustContext?.trustClass).toBe("guardian");

    // Read mid-run: this is what tool setup and the guardian-request producers
    // resolve against while the turn executes.
    expect(conversation.currentTurnTrustContext?.trustClass).toBe(
      "trusted_contact",
    );
    expect(conversation.currentTurnTrustContext?.requesterExternalUserId).toBe(
      "U-contact",
    );

    await resolveRunConversationQueue(0);
    await p1;
    await new Promise((r) => setTimeout(r, 10));
  });

  test("[experimental] queued passthrough siblings drain as a single batched run", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const events2: AssistantEvent[] = [];
    const events3: AssistantEvent[] = [];

    // Start first message
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue two more sibling passthrough messages
    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: (e) => events2.push(e),
      requestId: "req-2",
    });
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: (e) => events3.push(e),
      requestId: "req-3",
    });
    expect(conversation.getQueueDepth()).toBe(2);

    // Complete run 0 → drain pulls msg-2 and msg-3 into ONE batched run.
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // Exactly two runs total (not three): run 0 = msg-1, run 1 = batched [msg-2, msg-3]
    expect(pendingRuns.length).toBe(2);

    // Each batched client saw its own message_dequeued tagged with its own requestId.
    const dequeued2 = events2.filter((e) => e.type === "message_dequeued");
    expect(dequeued2).toHaveLength(1);
    expect(dequeued2[0]).toEqual({
      type: "message_dequeued",
      conversationId: "conv-1",
      requestId: "req-2",
    });
    const dequeued3 = events3.filter((e) => e.type === "message_dequeued");
    expect(dequeued3).toHaveLength(1);
    expect(dequeued3[0]).toEqual({
      type: "message_dequeued",
      conversationId: "conv-1",
      requestId: "req-3",
    });

    // The batched run's captured history carries both siblings. Either as
    // separate user entries (raw history) or merged into one user entry
    // (after history-repair's alternation enforcement — required by the
    // Anthropic API). Either way, both msg-2 and msg-3 text must appear.
    const batchedHistory = pendingRuns[1].messages;
    const userMessages = batchedHistory.filter((m) => m.role === "user");
    const textOf = (m: Message) =>
      (Array.isArray(m.content) ? m.content : [])
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
    const combinedUserText = userMessages.map(textOf).join("\n");
    expect(combinedUserText).toContain("msg-2");
    expect(combinedUserText).toContain("msg-3");

    // Resolve the batched run; message_complete must fan out to both clients.
    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));

    expect(events2.some((e) => e.type === "message_complete")).toBe(true);
    expect(events3.some((e) => e.type === "message_complete")).toBe(true);
  });

  test("[experimental] queued passthrough siblings from different client OS do NOT batch", async () => {
    // Post-decouple, web/iOS/macOS all report interfaceId "web", so the
    // interface-based batch split no longer separates them. A batched turn
    // applies only the head's clientOs, so messages from different OS surfaces
    // must split into separate runs rather than coalesce under one OS.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Two siblings on the same transport interface ("web") but different OS.
    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: () => {},
      requestId: "req-2",
      transport: { channelId: "cadet", interfaceId: "web", clientOs: "macos" },
    });
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: () => {},
      requestId: "req-3",
      transport: { channelId: "cadet", interfaceId: "web", clientOs: "ios" },
    });
    expect(conversation.getQueueDepth()).toBe(2);

    // Drain: msg-2 (macos) is the batch head; msg-3 (ios) has a different
    // clientOs, so it must NOT join the batch.
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);
    await resolveRunConversationQueue(1);
    await waitForPendingRun(3);

    // Three runs total (msg-1, msg-2, msg-3) — msg-3 was not batched with msg-2.
    expect(pendingRuns.length).toBe(3);
  });

  for (const cronRunId of ["run-scheduled", null]) {
    for (const batchSize of [1, 2]) {
      for (const cancel of [
        false,
        "schedule",
        "stop",
        "signal",
        "dispose",
      ] as const) {
        if (cronRunId === null && cancel === "schedule") {
          continue;
        }
        for (const claimed of [false, true]) {
          test(`queued dispatch stays tracked during persistence (owner=${cronRunId}, batch=${batchSize}, cancel=${cancel}, claimed=${claimed})`, async () => {
            const conversation = makeConversationConversationQueue();
            await conversation.loadFromDb();
            const persistedBefore = capturedAddMessages.length;
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const acquire =
              conversation.acquireProcessingFenced.bind(conversation);
            conversation.acquireProcessingFenced = async () => {
              const owner = claimed ? await acquire() : undefined;
              entered.resolve();
              await release.promise;
              return owner === undefined ? acquire() : owner;
            };
            const events: AssistantEvent[] = [];
            conversation.setProcessing(true);
            for (let i = 0; i < batchSize; i++) {
              conversation.enqueueMessage({
                content: `Queued continuation ${i}`,
                requestId: `queued-${i}`,
                clientMessageId: `client-queued-${i}`,
                cronRunId,
                onEvent: (event) => events.push(event),
              });
            }
            conversation.setProcessing(false);
            const drain = conversation.drainQueue();
            try {
              await entered.promise;
              expect(conversation.getQueueDepth()).toBe(0);
              expect(conversation.isProcessing()).toBe(claimed);
              expect(
                conversation.pendingQueuedDispatches.get(cronRunId)?.size,
              ).toBe(1);
              expect(conversation.hasInFlightWork()).toBe(true);
              if (cancel === "schedule") {
                conversation.abortScheduledRun("run-scheduled");
              } else if (cancel === "stop" || cancel === "signal") {
                conversation.abort(
                  createAbortReason(
                    cancel === "stop" ? "user_cancel" : "signal_cancel",
                    "test",
                  ),
                );
              } else if (cancel === "dispose") {
                conversation.dispose();
              }
            } finally {
              release.resolve();
              await drain;
            }
            expect(conversation.pendingQueuedDispatches.size).toBe(0);
            const preserved =
              cronRunId === null && (cancel === "stop" || cancel === "signal");
            if (cancel && !preserved) {
              expect(pendingRuns).toHaveLength(0);
              expect(capturedAddMessages).toHaveLength(persistedBefore);
              expect(conversation.isProcessing()).toBe(false);
              expect(conversation.currentTurnCronRunId).toBeUndefined();
              expect(conversation.getQueueDepth()).toBe(0);
              expect(
                events.filter((event) => event.type === "generation_cancelled"),
              ).toHaveLength(batchSize);
              for (let i = 0; i < batchSize; i++) {
                const queueEvents = events.filter(
                  (event) =>
                    "requestId" in event && event.requestId === `queued-${i}`,
                );
                expect(queueEvents.map((event) => event.type)).toEqual(
                  i === 0
                    ? [
                        "message_queued",
                        "message_dequeued",
                        "message_requeued",
                        "message_queued_deleted",
                      ]
                    : ["message_queued", "message_queued_deleted"],
                );
                expect(queueEvents.at(-1)).toMatchObject({
                  clientMessageId: `client-queued-${i}`,
                });
              }
            } else {
              await waitForPendingRun(1);
              expect(conversation.currentTurnCronRunId).toBe(cronRunId);
              expect(conversation.currentTurnWorkOrigins).toHaveLength(
                batchSize,
              );
              if (preserved) {
                expect(capturedAddMessages.length).toBe(
                  persistedBefore + batchSize,
                );
                expect(
                  events.filter((event) => event.type === "user_message_echo"),
                ).toHaveLength(batchSize);
                expect(
                  events.some(
                    (event) => event.type === "message_queued_deleted",
                  ),
                ).toBe(false);
              }
              await resolveRunConversationQueue(0);
            }
          });
        }
      }
    }
  }

  for (const cancel of ["schedule", "dispose"] as const) {
    test(`${cancel} cancels an unpersisted batch tail without deleting its persisted head`, async () => {
      const conversation = makeConversationConversationQueue();
      await conversation.loadFromDb();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      beforeMessageInsert = async (requestId) => {
        if (requestId === "queued-tail") {
          entered.resolve();
          await release.promise;
        }
      };
      const events: AssistantEvent[] = [];
      conversation.setProcessing(true);
      for (const requestId of ["queued-head", "queued-tail"]) {
        conversation.enqueueMessage({
          content: requestId,
          requestId,
          clientMessageId: `client-${requestId}`,
          cronRunId: "run-scheduled",
          onEvent: (event) => events.push(event),
        });
      }
      conversation.setProcessing(false);
      const drain = conversation.drainQueue();
      try {
        await entered.promise;
        expect(
          events.some(
            (event) =>
              event.type === "user_message_echo" &&
              event.requestId === "queued-head",
          ),
        ).toBe(true);
        if (cancel === "schedule") {
          conversation.abortScheduledRun("run-scheduled");
          conversation.abortScheduledRun("run-scheduled");
        } else {
          conversation.dispose();
        }
        expect(
          events.filter((event) => event.type === "generation_cancelled"),
        ).toHaveLength(2);
      } finally {
        release.resolve();
        await drain;
      }
      expect(
        events
          .filter((event) => event.type === "message_queued_deleted")
          .map((event) => event.requestId),
      ).toEqual(["queued-tail"]);
      expect(capturedAddMessages.map((message) => message.id)).toEqual([
        "queued-head",
      ]);
      expect(conversation.getQueueDepth()).toBe(0);
      expect(conversation.pendingQueuedDispatches.size).toBe(0);
      if (pendingRuns.length > 0) {
        await resolveRunConversationQueue(0);
      }
    });
  }

  for (const cancel of ["user_cancel", "signal_cancel"] as const) {
    for (const batchSize of [1, 2]) {
      test(`${cancel} preserves an accepted queued prompt after persistence (batch=${batchSize})`, async () => {
        const conversation = makeConversationConversationQueue();
        await conversation.loadFromDb();
        const persistedBefore = capturedAddMessages.length;
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const persist = conversation.persistUserMessage.bind(conversation);
        let paused = false;
        conversation.persistUserMessage = async (options) => {
          const result = await persist(options);
          if (!paused) {
            paused = true;
            entered.resolve();
            await release.promise;
          }
          return result;
        };
        const events: AssistantEvent[] = [];
        conversation.setProcessing(true);
        for (let i = 0; i < batchSize; i++) {
          conversation.enqueueMessage({
            content: `User prompt ${i}`,
            requestId: `request-${i}`,
            clientMessageId: `client-${i}`,
            onEvent: (event) => events.push(event),
          });
        }
        conversation.setProcessing(false);
        const drain = conversation.drainQueue();
        try {
          await entered.promise;
          expect(capturedAddMessages.length).toBe(persistedBefore + 1);
          conversation.abort(createAbortReason(cancel, "test"));
          expect(conversation.abortController?.signal.aborted).toBe(false);
        } finally {
          release.resolve();
          await drain;
        }
        await waitForPendingRun(1);
        expect(
          events.filter((event) => event.type === "user_message_echo"),
        ).toHaveLength(batchSize);
        expect(
          events.some((event) => event.type === "message_queued_deleted"),
        ).toBe(false);
        expect(capturedAddMessages.length).toBe(persistedBefore + batchSize);
        expect(conversation.pendingQueuedDispatches.size).toBe(0);
        conversation.abort(createAbortReason(cancel, "test:active-turn"));
        expect(conversation.abortController?.signal.aborted).toBe(true);
        await resolveRunConversationQueue(0);
      });
    }
  }

  test("[experimental] batched siblings run under their firing's cron run id", async () => {
    // A batched drain runs after the enqueuing turn has ended, so the firing's
    // attribution has to travel on the queued messages. Without it the batch's
    // LLM spend is recorded with a null `cron_run_id` and the schedule's cost
    // is undercounted.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: () => {},
      requestId: "req-2",
      cronRunId: "cron-run-9",
    });
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: () => {},
      requestId: "req-3",
      cronRunId: "cron-run-9",
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // One batched run carrying the firing both members belong to.
    expect(pendingRuns.length).toBe(2);
    expect(conversation.currentTurnCronRunId).toBe("cron-run-9");
  });

  test("[experimental] queued siblings from different firings do NOT batch", async () => {
    // The batch runs as one turn under one `cron_run_id`, so coalescing across
    // firings would bill the tail's spend to the head's schedule.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: () => {},
      requestId: "req-2",
      cronRunId: "cron-run-a",
    });
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: () => {},
      requestId: "req-3",
      cronRunId: "cron-run-b",
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);
    expect(conversation.currentTurnCronRunId).toBe("cron-run-a");
    await resolveRunConversationQueue(1);
    await waitForPendingRun(3);

    // Three runs, not two: each firing keeps its own attribution.
    expect(pendingRuns.length).toBe(3);
    expect(conversation.currentTurnCronRunId).toBe("cron-run-b");
  });

  test("[experimental] a firing's message does NOT batch with an unscheduled one", async () => {
    // Same head-wins hazard in the other direction: an ordinary user message
    // coalesced into a firing's batch would be billed to that schedule.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: () => {},
      requestId: "req-2",
      cronRunId: "cron-run-c",
    });
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: () => {},
      requestId: "req-3",
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);
    expect(conversation.currentTurnCronRunId).toBe("cron-run-c");
    await resolveRunConversationQueue(1);
    await waitForPendingRun(3);

    expect(pendingRuns.length).toBe(3);
    // Not merely a different value: the unscheduled turn claims no firing.
    expect(conversation.currentTurnCronRunId ?? null).toBeNull();
  });

  // `Conversation.clientOs` is a live field that only a transport-carrying
  // message refreshes, so a transport-less drain (a surface action, a signal)
  // persists the OS of an earlier send. Both rows keep that OS for telemetry;
  // only the row that reported it claims the surface, which is what stops an
  // attended Mac from suppressing the push for a button tapped on the phone.
  test("[experimental] only a queued send that reported its own OS claims that surface", async () => {
    capturedAddMessages.length = 0;
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "from-the-mac",
      onEvent: () => {},
      requestId: "req-mac",
      transport: { channelId: "cadet", interfaceId: "web", clientOs: "macos" },
    });
    // A surface action: no transport, so the drain leaves the conversation's
    // `clientOs` on the macOS value the send above applied.
    conversation.enqueueMessage({
      content: "[User action on card surface: submit]",
      onEvent: () => {},
      requestId: "req-surface-action",
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);
    await resolveRunConversationQueue(1);
    await waitForPendingRun(3);

    const macRow = capturedAddMessages.find(
      (m) => m.role === "user" && m.content.includes("from-the-mac"),
    );
    expect(macRow).toBeDefined();
    expect(macRow!.metadata?.client).toEqual({ os: "macos" });
    expect(macRow!.metadata?.clientOsFromRequest).toBe(true);

    const surfaceActionRow = capturedAddMessages.find(
      (m) => m.role === "user" && m.content.includes("User action on card"),
    );
    expect(surfaceActionRow).toBeDefined();
    expect(surfaceActionRow!.metadata?.client).toEqual({ os: "macos" });
    expect(surfaceActionRow!.metadata?.clientOsFromRequest).toBeUndefined();

    await resolveRunConversationQueue(2);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("[experimental] queued passthrough siblings viewing different apps do NOT batch", async () => {
    // A batched turn applies only the head's `visibleAppId`, which drives the
    // `visible_app:` context line. Coalescing messages sent while different
    // apps were on screen would point "the app" at the head's app for both.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: () => {},
      requestId: "req-2",
      transport: {
        channelId: "cadet",
        interfaceId: "web",
        visibleAppId: "app-a",
      },
    });
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: () => {},
      requestId: "req-3",
      transport: {
        channelId: "cadet",
        interfaceId: "web",
        visibleAppId: "app-b",
      },
    });
    expect(conversation.getQueueDepth()).toBe(2);

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);
    await resolveRunConversationQueue(1);
    await waitForPendingRun(3);

    expect(pendingRuns.length).toBe(3);
  });

  test("message_queued and message_dequeued events are emitted", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events2: AssistantEvent[] = [];

    // Start first message
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue second — simulating what handleUserMessage does
    const result = conversation.enqueueMessage({
      content: "msg-2",
      onEvent: (e) => events2.push(e),
      requestId: "req-2",
      clientMessageId: "cmid-2",
    });
    expect(result.queued).toBe(true);

    // The enqueue is acked synchronously on the sender's sink, with the
    // 1-based position and the sender's idempotency nonce echoed back.
    const queued = events2.find((e) => e.type === "message_queued");
    expect(queued).toEqual({
      type: "message_queued",
      conversationId: "conv-1",
      requestId: "req-2",
      position: 1,
      clientMessageId: "cmid-2",
    });

    // Complete first
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // Check for message_dequeued with correct fields: the nonce from the
    // enqueue round-trips onto the dequeue so clients can match by identity.
    const dequeued = events2.find((e) => e.type === "message_dequeued");
    expect(dequeued).toBeDefined();
    expect(dequeued).toEqual({
      type: "message_dequeued",
      conversationId: "conv-1",
      requestId: "req-2",
      clientMessageId: "cmid-2",
    });

    // Complete second run so the conversation finishes cleanly
    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("hidden sends are never acked with message_queued and don't shift visible positions", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const hiddenEvents: AssistantEvent[] = [];
    const visibleEvents: AssistantEvent[] = [];

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Hidden sends stay invisible end-to-end: queued, but no ack event,
    // matching their exclusion from list-messages queued snapshots.
    const hidden = conversation.enqueueMessage({
      content: "hidden-msg",
      onEvent: (e) => hiddenEvents.push(e),
      requestId: "req-hidden",
      metadata: { hidden: true },
    });
    expect(hidden.queued).toBe(true);
    expect(hiddenEvents.filter((e) => e.type === "message_queued")).toEqual([]);

    // A visible send queued behind the hidden one is position 1: positions
    // count visible items only, mirroring the cold-load queue snapshot.
    const visible = conversation.enqueueMessage({
      content: "visible-msg",
      onEvent: (e) => visibleEvents.push(e),
      requestId: "req-visible",
    });
    expect(visible.queued).toBe(true);
    expect(conversation.getQueueDepth()).toBe(2);
    const queuedAck = visibleEvents.find((e) => e.type === "message_queued");
    expect(queuedAck).toMatchObject({
      requestId: "req-visible",
      position: 1,
    });

    // Drain so the conversation finishes cleanly.
    await resolveRunConversationQueue(0);
    await p1;
    await waitForCondition(() => conversation.getQueueDepth() === 0);
    for (let i = 1; i < pendingRuns.length; i++) {
      await resolveRunConversationQueue(i);
    }
    await new Promise((r) => setTimeout(r, 10));
  });

  test("subagent notifications are never acked with message_queued and don't shift visible positions", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const notificationEvents: AssistantEvent[] = [];
    const visibleEvents: AssistantEvent[] = [];

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // A subagent's completion summary injected into a busy parent is daemon
    // scaffolding: the user follows that run through its inline card, so the
    // row gets no queued ack and no queue-drawer bubble.
    const notification = conversation.enqueueMessage({
      content: '[Subagent "hermes-local-review" — important] review finished',
      onEvent: (e) => notificationEvents.push(e),
      requestId: "req-subagent",
      metadata: {
        subagentNotification: {
          subagentId: "sub-1",
          label: "hermes-local-review",
          status: "completed",
          conversationId: "conv-sub-1",
          objective: "review the diff",
        },
      },
    });
    expect(notification.queued).toBe(true);
    expect(
      notificationEvents.filter((e) => e.type === "message_queued"),
    ).toEqual([]);

    // The user's own send queued behind it is position 1: the notification
    // does not consume a visible slot, matching the cold-load snapshot.
    const visible = conversation.enqueueMessage({
      content: "visible-msg",
      onEvent: (e) => visibleEvents.push(e),
      requestId: "req-visible",
    });
    expect(visible.queued).toBe(true);
    expect(conversation.getQueueDepth()).toBe(2);
    expect(
      visibleEvents.find((e) => e.type === "message_queued"),
    ).toMatchObject({
      requestId: "req-visible",
      position: 1,
    });

    // Suppressing the ack changes only what clients are told: the row is
    // still queued, still drains, and still wakes the parent on the notification
    // text (delivery is asserted end-to-end in "drained subagent-notification
    // message persists and wakes the agent but emits no user_message_echo").
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);
    await waitForCondition(() => conversation.getQueueDepth() === 0);
    expect(
      capturedAddMessages.some((m) =>
        m.content.includes("hermes-local-review"),
      ),
    ).toBe(true);

    for (let i = 1; i < pendingRuns.length; i++) {
      await resolveRunConversationQueue(i);
    }
    await new Promise((r) => setTimeout(r, 10));

    // Queue events stay paired: an enqueue that was never acked is never
    // dequeued either, so the client counter can't retire an entry it never
    // took. The visible send keeps both halves.
    expect(
      notificationEvents.filter((e) => e.type === "message_dequeued"),
    ).toEqual([]);
    expect(visibleEvents.some((e) => e.type === "message_dequeued")).toBe(true);
  });

  test("abort() clears the queue and closes out each queued message", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events2: AssistantEvent[] = [];
    const events3: AssistantEvent[] = [];

    // Start first message
    conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue two more
    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: (e) => events2.push(e),
      requestId: "req-2",
    });
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: (e) => events3.push(e),
      requestId: "req-3",
    });
    expect(conversation.getQueueDepth()).toBe(2);

    // Abort
    conversation.abort();

    // Queue should be empty
    expect(conversation.getQueueDepth()).toBe(0);

    // Both queued messages should receive conversation-scoped cancellation events.
    const cancel2 = events2.find((e) => e.type === "generation_cancelled");
    expect(cancel2).toEqual({
      type: "generation_cancelled",
      conversationId: "conv-1",
    });

    const cancel3 = events3.find((e) => e.type === "generation_cancelled");
    expect(cancel3).toEqual({
      type: "generation_cancelled",
      conversationId: "conv-1",
    });

    // Each discarded row also gets its own terminal event. `generation_cancelled`
    // closes out the turn they were waiting on; only `message_queued_deleted`
    // closes out the queued rows themselves, and without it clients keep the
    // pending indicator up forever, since no `message_dequeued` is coming.
    expect(
      events2.find((e) => e.type === "message_queued_deleted"),
    ).toMatchObject({ conversationId: "conv-1", requestId: "req-2" });
    expect(
      events3.find((e) => e.type === "message_queued_deleted"),
    ).toMatchObject({ conversationId: "conv-1", requestId: "req-3" });

    // abort() must NOT emit conversation_error or generic error for queued discards.
    const err2 = events2.find((e) => e.type === "error");
    expect(err2).toBeUndefined();
    const err3 = events3.find((e) => e.type === "error");
    expect(err3).toBeUndefined();

    const conversationErr2 = events2.find(
      (e) => e.type === "conversation_error",
    );
    expect(conversationErr2).toBeUndefined();

    const conversationErr3 = events3.find(
      (e) => e.type === "conversation_error",
    );
    expect(conversationErr3).toBeUndefined();

    // Settle the aborted in-flight run so its abort watchdog clears the
    // real-time timer it armed. A leaked ~5s timer otherwise fires during a
    // later test and drives this stale turn into commitTurnChanges, inflating
    // the shared turnCommitCalls counter that other tests assert against.
    await resolveRunConversationQueue(0);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("a user interrupt keeps the queue and the stopped turn's drain sends it", async () => {
    // GIVEN a turn in flight with a message queued behind it
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events2: AssistantEvent[] = [];
    conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: (e) => events2.push(e),
      requestId: "req-2",
    });
    expect(conversation.getQueueDepth()).toBe(1);

    // WHEN the user hits Stop
    conversation.abort(
      createAbortReason("user_cancel", "conversation-queue.test", "conv-1"),
    );

    // THEN the queued message survives the abort. Stop ends the turn the user
    // is watching, not the message they queued behind it, and a discard here
    // reaches no client: it emits no per-row terminal event.
    expect(conversation.getQueueDepth()).toBe(1);
    expect(
      events2.find((e) => e.type === "generation_cancelled"),
    ).toBeUndefined();
    expect(
      events2.find((e) => e.type === "message_queued_deleted"),
    ).toBeUndefined();

    // AND once the stopped turn unwinds, its `finally` drains the queue, so the
    // message is sent instead of needing to be retyped.
    await resolveRunConversationQueue(0);
    await waitForPendingRun(2);
    expect(events2.find((e) => e.type === "message_dequeued")).toMatchObject({
      conversationId: "conv-1",
      requestId: "req-2",
    });
    expect(conversation.getQueueDepth()).toBe(0);
    expect(
      JSON.stringify(
        pendingRuns[1].messages[pendingRuns[1].messages.length - 1],
      ),
    ).toContain("msg-2");

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("a user interrupt mid-tool repairs the abandoned tool_use before the queued message runs", async () => {
    // GIVEN a turn whose history ends with an unanswered tool_use, the shape a
    // Stop mid-tool-call leaves behind and which providers reject outright
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events2: AssistantEvent[] = [];
    conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: (e) => events2.push(e),
      requestId: "req-2",
    });

    // WHEN the user interrupts and the stopped turn unwinds with the tool call
    // still unanswered, then drains the queue
    conversation.abort(
      createAbortReason("user_cancel", "conversation-queue.test", "conv-1"),
    );
    const interrupted = pendingRuns[0];
    await interrupted.onEvent({ type: "llm_call_started" });
    interrupted.resolve([
      ...interrupted.messages,
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu-interrupted",
            name: "bash",
            input: {},
          },
        ],
      },
    ]);
    await waitForPendingRun(2);

    // THEN the drained turn opens with a synthetic result for the abandoned
    // call rather than a dangling tool_use.
    const repaired = pendingRuns[1].messages.find(
      (m) =>
        m.role === "user" &&
        m.content.some(
          (block) =>
            block.type === "tool_result" &&
            block.tool_use_id === "toolu-interrupted",
        ),
    );
    expect(repaired).toBeDefined();
    expect(conversation.pendingInterruptRepair).toBe(false);

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("a drain the interrupt armed keeps its message queued until the repair is durable", async () => {
    // `pendingInterruptRepair` is armed by an interrupt whose own durable
    // repair failed, and the message it queued behind it is the interrupting
    // prompt. Persisting that prompt while the abandoned `tool_use` still has
    // no durable result writes a sequence every provider rejects on the next
    // load, however well the in-memory history reads to the turn running now.
    // So a drain that cannot make the repair durable leaves both where they
    // are rather than settling for the memory copy.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    conversation.messages.push({
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "toolu-durable-repair",
          name: "bash",
          input: {},
        },
      ],
    });
    conversation.pendingInterruptRepair = true;
    conversation.enqueueMessage({
      content: "the interrupting prompt",
      requestId: "req-interrupting",
      queueWhenIdle: true,
    });

    // The repair row is the only write naming the abandoned call.
    addMessageShouldThrowForContent.add("toolu-durable-repair");

    await expect(conversation.drainQueue()).rejects.toThrow(
      "Simulated addMessage failure",
    );

    // Armed for the drain that follows, the prompt still queued behind it, and
    // neither the prompt nor a half-repair in what a reload would read.
    expect(conversation.pendingInterruptRepair).toBe(true);
    expect(conversation.getQueueDepth()).toBe(1);
    expect(conversation.messages).toHaveLength(1);
    expect(
      capturedAddMessages.some((m) =>
        m.content.includes("the interrupting prompt"),
      ),
    ).toBe(false);
    expect(pendingRuns).toHaveLength(0);
  });

  test("conversation-scoped errors emit both conversation_error and generic error", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events: AssistantEvent[] = [];

    // Start a message — blocks on AgentLoop.run
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Reject the AgentLoop.run() with a provider error to trigger the
    // runAgentLoop catch block
    pendingRuns[0].reject(new Error("Provider returned 500"));
    await p1;

    // Should emit conversation_error (typed, structured)
    const conversationErr = events.find((e) => e.type === "conversation_error");
    expect(conversationErr).toBeDefined();

    // Should also emit generic error (callers rely on error events to detect failures)
    const genericErr = events.find((e) => e.type === "error");
    expect(genericErr).toBeDefined();
  });

  test("queue depth is reported correctly as messages are added and drained", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    // Start first message
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    expect(conversation.getQueueDepth()).toBe(0);

    conversation.enqueueMessage({ content: "msg-2", requestId: "req-2" });
    expect(conversation.getQueueDepth()).toBe(1);

    conversation.enqueueMessage({ content: "msg-3", requestId: "req-3" });
    expect(conversation.getQueueDepth()).toBe(2);

    conversation.enqueueMessage({ content: "msg-4", requestId: "req-4" });
    expect(conversation.getQueueDepth()).toBe(3);

    // Complete first → drain pulls all three same-interface passthroughs
    // into a single batched run (depth → 0, runs → 2 total).
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    expect(conversation.getQueueDepth()).toBe(0);
    expect(pendingRuns.length).toBe(2);

    // Complete the batched run; conversation finishes cleanly.
    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("[experimental] drain continues after a queued message fails to persist", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const events2: AssistantEvent[] = [];
    const events3: AssistantEvent[] = [];

    // Start first message — blocks on AgentLoop.run
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue a message with empty content (will fail persistUserMessage)
    conversation.enqueueMessage({
      content: "",
      onEvent: (e) => events2.push(e),
      requestId: "req-2",
    });
    // Enqueue a valid message after the bad one
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: (e) => events3.push(e),
      requestId: "req-3",
    });
    expect(conversation.getQueueDepth()).toBe(2);

    // Complete first message — triggers drain. The empty message should fail
    // to persist, but the drain should continue to msg-3.
    await resolveRunConversationQueue(0);
    await p1;

    // msg-3 should have been dequeued and started a new AgentLoop.run
    await waitForPendingRun(2);

    // The empty message should have received an error event
    const err2 = events2.find((e) => e.type === "error");
    expect(err2).toBeDefined();
    if (err2 && err2.type === "error") {
      expect(err2.message).toContain("required");
    }

    // msg-3 should have received a dequeued event
    expect(events3.some((e) => e.type === "message_dequeued")).toBe(true);

    // Complete the third message's run
    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));

    // msg-3 should have completed successfully
    expect(events3.some((e) => e.type === "message_complete")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Batched drain — mixed-interface, slash-in-middle, attachments, byte budget
// ---------------------------------------------------------------------------

describe("Batched drain", () => {
  beforeEach(() => {
    pendingRuns = [];
  });

  test("stamps coalesced heads `batched` pointing at the batch-final turn", async () => {
    mockStampTurnOutcome.mockClear();
    const addMessagesBefore = capturedAddMessages.length;
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    // Start an in-flight turn so the next two messages queue behind it.
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: () => {},
      requestId: "req-2",
    });
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: () => {},
      requestId: "req-3",
    });

    // Resolve msg-1 → the queued pair drains as one coalesced batch.
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    const batchUserIds = capturedAddMessages
      .slice(addMessagesBefore)
      .filter(
        (m) =>
          m.role === "user" &&
          (m.content.includes("msg-2") || m.content.includes("msg-3")),
      )
      .map((m) => m.id);
    expect(batchUserIds).toHaveLength(2);

    // Exactly the head is stamped, pointing at the batch-final member. The
    // final member (whose window carries the shared response) is unstamped,
    // and the earlier single-message turn (msg-1) is never stamped.
    expect(mockStampTurnOutcome).toHaveBeenCalledTimes(1);
    expect(mockStampTurnOutcome).toHaveBeenCalledWith(
      batchUserIds[0],
      "batched",
      { batchedInto: batchUserIds[1] },
    );

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(mockStampTurnOutcome).toHaveBeenCalledTimes(1);
  });

  test("mixed-interface queue splits into multiple batches at each interface boundary", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events2: AssistantEvent[] = [];
    const events3: AssistantEvent[] = [];
    const events4: AssistantEvent[] = [];
    const events5: AssistantEvent[] = [];

    // Start in-flight message (msg-1)
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue 4 messages with interfaces [macos, macos, cli, macos].
    // Expected drain: [macos batch of 2] → [cli single] → [macos single].
    const meta = (iface: string) => ({
      userMessageInterface: iface,
      assistantMessageInterface: iface,
    });
    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: (e) => events2.push(e),
      requestId: "req-2",
      metadata: meta("macos"),
    });
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: (e) => events3.push(e),
      requestId: "req-3",
      metadata: meta("macos"),
    });
    conversation.enqueueMessage({
      content: "msg-4",
      onEvent: (e) => events4.push(e),
      requestId: "req-4",
      metadata: meta("cli"),
    });
    conversation.enqueueMessage({
      content: "msg-5",
      onEvent: (e) => events5.push(e),
      requestId: "req-5",
      metadata: meta("macos"),
    });
    expect(conversation.getQueueDepth()).toBe(4);

    // Resolve msg-1 → batched run pulls macos msg-2 + msg-3.
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // Batched run's history must contain both macos messages (either as
    // separate user entries or merged into one after history-repair).
    const macosBatchedHistory = pendingRuns[1].messages;
    const macosUserMessages = macosBatchedHistory.filter(
      (m) => m.role === "user",
    );
    const textOf = (m: Message) =>
      (Array.isArray(m.content) ? m.content : [])
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
    const combinedMacosText = macosUserMessages.map(textOf).join("\n");
    expect(combinedMacosText).toContain("msg-2");
    expect(combinedMacosText).toContain("msg-3");

    // Both msg-2 and msg-3 received their own dequeue event.
    expect(events2.filter((e) => e.type === "message_dequeued")).toHaveLength(
      1,
    );
    expect(events3.filter((e) => e.type === "message_dequeued")).toHaveLength(
      1,
    );

    // Resolve the batched run → drain pulls the cli single-message run.
    await resolveRunConversationQueue(1);
    await waitForPendingRun(3);

    // cli run contains msg-4 as a single-message run.
    const cliHistory = pendingRuns[2].messages;
    const cliUserText = cliHistory
      .filter((m) => m.role === "user")
      .map(textOf)
      .join("\n");
    expect(cliUserText).toContain("msg-4");
    expect(events4.filter((e) => e.type === "message_dequeued")).toHaveLength(
      1,
    );

    // Resolve the cli run → drain pulls the final macos single-message run.
    await resolveRunConversationQueue(2);
    await waitForPendingRun(4);
    const finalHistory = pendingRuns[3].messages;
    const finalUserText = finalHistory
      .filter((m) => m.role === "user")
      .map(textOf)
      .join("\n");
    expect(finalUserText).toContain("msg-5");
    expect(events5.filter((e) => e.type === "message_dequeued")).toHaveLength(
      1,
    );

    // Four total runs: msg-1, batched [msg-2, msg-3], msg-4, msg-5.
    expect(pendingRuns.length).toBe(4);

    await resolveRunConversationQueue(3);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("slash-in-middle splits the queue at the slash boundary", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const eventsHello: AssistantEvent[] = [];
    const eventsSlash: AssistantEvent[] = [];
    const eventsWorld: AssistantEvent[] = [];

    // Start in-flight message
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue ["hello", "/compact", "world"]. /compact resolves to a non-
    // passthrough slash, so the batch builder stops at "hello" (length 1),
    // then /compact takes the single-message /compact short-circuit path
    // (no new runAgentLoop invocation), then "world" drains as its own run.
    conversation.enqueueMessage({
      content: "hello",
      onEvent: (e) => eventsHello.push(e),
      requestId: "req-hello",
    });
    conversation.enqueueMessage({
      content: "/compact",
      onEvent: (e) => eventsSlash.push(e),
      requestId: "req-slash",
    });
    conversation.enqueueMessage({
      content: "world",
      onEvent: (e) => eventsWorld.push(e),
      requestId: "req-world",
    });
    expect(conversation.getQueueDepth()).toBe(3);

    // Resolve msg-1 → drain pulls "hello" as its own run (batch stops at
    // /compact boundary).
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    expect(pendingRuns.length).toBe(2);
    expect(eventsHello.some((e) => e.type === "message_dequeued")).toBe(true);
    // /compact and "world" are still queued.
    expect(conversation.getQueueDepth()).toBe(2);

    // Resolve "hello" → drain pops /compact via the builder-rejected path,
    // runs its short-circuit (no new runAgentLoop), then drains "world".
    await resolveRunConversationQueue(1);
    await waitForPendingRun(3);

    // /compact should have emitted its own message_complete via the short-
    // circuit path (not via a runAgentLoop run).
    expect(eventsSlash.some((e) => e.type === "message_complete")).toBe(true);
    expect(eventsWorld.some((e) => e.type === "message_dequeued")).toBe(true);
    expect(pendingRuns.length).toBe(3);

    await resolveRunConversationQueue(2);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("unknown-slash in middle splits the queue at the unknown-slash boundary", async () => {
    // Covers the `kind: "unknown"` short-circuit branch in drainSingleMessage
    // specifically. The sibling /compact-in-middle test covers the `kind:
    // "compact"` short-circuit (via a different code path), so this test
    // exists to guarantee the batch builder also stops at unknown-kind
    // boundaries and that the unknown-slash drain path does NOT invoke a new
    // runAgentLoop run.
    //
    // We use `/status`, which the real `resolveSlash` returns as
    // `{ kind: "unknown", message: <status report> }` when a SlashContext is
    // present (always true for queued drains via buildSlashContext).
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const eventsPlainA: AssistantEvent[] = [];
    const eventsSlash: AssistantEvent[] = [];
    const eventsPlainB: AssistantEvent[] = [];

    // Start in-flight message
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue ["plain-a", "/status", "plain-b"]. /status resolves to a non-
    // passthrough slash (kind: "unknown"), so the batch builder stops at
    // "plain-a" (length-1 batch → drainSingleMessage), then /status takes the
    // unknown-slash short-circuit path (no new runAgentLoop invocation — it
    // emits assistant_text_delta + message_complete inline), then "plain-b"
    // drains as its own run.
    conversation.enqueueMessage({
      content: "plain-a",
      onEvent: (e) => eventsPlainA.push(e),
      requestId: "req-plain-a",
    });
    conversation.enqueueMessage({
      content: "/status",
      onEvent: (e) => eventsSlash.push(e),
      requestId: "req-slash",
    });
    conversation.enqueueMessage({
      content: "plain-b",
      onEvent: (e) => eventsPlainB.push(e),
      requestId: "req-plain-b",
    });
    expect(conversation.getQueueDepth()).toBe(3);

    // Resolve msg-1 → drain pulls "plain-a" as its own run (batch stops at
    // the /status boundary).
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    expect(pendingRuns.length).toBe(2);
    expect(eventsPlainA.some((e) => e.type === "message_dequeued")).toBe(true);
    // /status and "plain-b" are still queued.
    expect(conversation.getQueueDepth()).toBe(2);

    // Resolve "plain-a" → drain pops /status via the builder-rejected path,
    // runs its unknown-slash short-circuit (no new runAgentLoop, emits
    // assistant_text_delta + message_complete inline), then drains "plain-b"
    // as its own run.
    await resolveRunConversationQueue(1);
    await waitForPendingRun(3);

    // /status should have emitted its own assistant_text_delta + message_complete
    // via the unknown-slash short-circuit path (not via a runAgentLoop run).
    expect(eventsSlash.some((e) => e.type === "assistant_text_delta")).toBe(
      true,
    );
    expect(eventsSlash.some((e) => e.type === "message_complete")).toBe(true);
    expect(eventsPlainB.some((e) => e.type === "message_dequeued")).toBe(true);
    // Only three runs total: msg-1, "plain-a", "plain-b". /status short-circuits
    // without a runAgentLoop invocation.
    expect(pendingRuns.length).toBe(3);

    await resolveRunConversationQueue(2);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("attachments are preserved across a batched drain", async () => {
    capturedAddMessages.length = 0;
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    // Start in-flight message
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Two sibling messages, each with a distinct image attachment.
    const attachA = [
      {
        id: "att-a",
        filename: "a.png",
        mimeType: "image/png",
        data: Buffer.from("imageA").toString("base64"),
        filePath: "/tmp/a.png",
      },
    ];
    const attachB = [
      {
        id: "att-b",
        filename: "b.png",
        mimeType: "image/png",
        data: Buffer.from("imageB").toString("base64"),
        filePath: "/tmp/b.png",
      },
    ];
    conversation.enqueueMessage({
      content: "with-A",
      attachments: attachA,
      requestId: "req-A",
    });
    conversation.enqueueMessage({
      content: "with-B",
      attachments: attachB,
      requestId: "req-B",
    });
    expect(conversation.getQueueDepth()).toBe(2);

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // Two persisted user rows in the DB (one per batched message), each with
    // its own imageSourcePaths metadata keyed by the right filename.
    const userRows = capturedAddMessages.filter(
      (m) => m.role === "user" && m.content.includes('"image"'),
    );
    expect(userRows).toHaveLength(2);
    expect(userRows[0].metadata?.imageSourcePaths).toHaveProperty(
      ["0:a.png"],
      "/tmp/a.png",
    );
    expect(userRows[1].metadata?.imageSourcePaths).toHaveProperty(
      ["0:b.png"],
      "/tmp/b.png",
    );

    // The batched run's in-memory history also reflects both image sources
    // (enrichMessageWithSourcePaths injects file:// references for images).
    const batchedHistory = pendingRuns[1].messages;
    const userMessages = batchedHistory.filter((m) => m.role === "user");
    const allText = userMessages
      .map((m) =>
        (Array.isArray(m.content) ? m.content : [])
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("\n"),
      )
      .join("\n");
    expect(allText).toContain("a.png");
    expect(allText).toContain("b.png");

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("byte-budget accounting is unchanged by shiftN-based batching", async () => {
    // Uses a small budget so we can observe reclamation after drain.
    // Each ~500-char message ≈ 1512 bytes.
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const budget = 4000;
    Object.assign(conversation, { queue: new MessageQueue(budget) });

    // Start in-flight so subsequent enqueues are queued (not processed).
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Fill to just-under budget: two ~500-char messages (1512+1512 = 3024 bytes).
    const accepted1 = conversation.enqueueMessage({
      content: "x".repeat(500),
      requestId: "req-big-1",
    });
    const accepted2 = conversation.enqueueMessage({
      content: "y".repeat(500),
      requestId: "req-big-2",
    });
    expect(accepted1.queued).toBe(true);
    expect(accepted2.queued).toBe(true);
    // A third would push the queue over budget → rejected. Capture its
    // onEvent callback so we can verify the queue_full error event reaches
    // the rejected caller (not just the synchronous return value).
    const rejectedEvents: AssistantEvent[] = [];
    const rejected = conversation.enqueueMessage({
      content: "z".repeat(500),
      onEvent: (e) => rejectedEvents.push(e),
      requestId: "req-over",
    });
    expect(rejected.queued).toBe(false);
    expect(rejected.rejected).toBe(true);
    expect(conversation.getQueueDepth()).toBe(2);

    // The rejected caller must have received a `queue_full` error event on
    // its own onEvent callback — event emission is part of the public
    // contract, not just the return value.
    const queueFullErr = rejectedEvents.find(
      (e) => e.type === "error" && e.category === "queue_full",
    );
    expect(queueFullErr).toBeDefined();
    if (queueFullErr && queueFullErr.type === "error") {
      expect(queueFullErr.category).toBe("queue_full");
      expect(typeof queueFullErr.message).toBe("string");
      expect(queueFullErr.message.length).toBeGreaterThan(0);
    }

    // Complete in-flight → drain pulls both queued passthroughs as ONE batched run.
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);
    expect(conversation.getQueueDepth()).toBe(0);

    // Resolve the batched run.
    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));

    // After the full drain, the byte budget must be fully reclaimed — a fresh
    // round of enqueues up to the budget should succeed again. Spin up another
    // in-flight message to reach the queueing state.
    const p2 = conversation.processMessage({
      content: "msg-2",
      attachments: [],
      requestId: "req-2",
    });
    await waitForPendingRun(3);
    expect(
      conversation.enqueueMessage({
        content: "a".repeat(500),
        requestId: "req-a",
      }).queued,
    ).toBe(true);
    expect(
      conversation.enqueueMessage({
        content: "b".repeat(500),
        requestId: "req-b",
      }).queued,
    ).toBe(true);

    await resolveRunConversationQueue(2);
    await p2;
    await waitForPendingRun(4);
    await resolveRunConversationQueue(3);
    await new Promise((r) => setTimeout(r, 10));
  });
});

// ---------------------------------------------------------------------------
// Batched drain — correctness fixes (surface exclusion, abort, last-successful
// tracking, single activity-state emission)
// ---------------------------------------------------------------------------

describe("Batched drain correctness fixes", () => {
  beforeEach(() => {
    pendingRuns = [];
    capturedAddMessages.length = 0;
  });

  test("surface-action messages are not batched with regular passthroughs", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const eventsSurface: AssistantEvent[] = [];
    const eventsRegular: AssistantEvent[] = [];

    // Start in-flight message
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue a surface-action message (activeSurfaceId set + tracked in
    // surfaceActionRequestIds) followed by a regular passthrough from the
    // same interface. The batch builder must reject the surface-action head
    // so each drains as its own run.
    conversation.surfaceActionRequestIds.add("req-surface");
    conversation.enqueueMessage({
      content: "surface action response",
      onEvent: (e) => eventsSurface.push(e),
      requestId: "req-surface",
      activeSurfaceId: "surface-1",
    });
    conversation.enqueueMessage({
      content: "regular follow-up",
      onEvent: (e) => eventsRegular.push(e),
      requestId: "req-regular",
    });
    expect(conversation.getQueueDepth()).toBe(2);

    // Complete run 0 → drain must NOT batch the surface-action with the
    // regular passthrough. Expect the surface-action to drain as a single
    // run first.
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // The second run is the surface-action single-message run.
    const surfaceUserRowsAfterRun2 = capturedAddMessages.filter(
      (m) => m.role === "user" && m.content.includes("surface action response"),
    );
    expect(surfaceUserRowsAfterRun2).toHaveLength(1);
    expect(
      eventsSurface.filter((e) => e.type === "message_dequeued"),
    ).toHaveLength(1);

    // Complete the surface-action run; drain pulls the regular passthrough
    // as its own separate run.
    await resolveRunConversationQueue(1);
    await waitForPendingRun(3);
    expect(pendingRuns.length).toBe(3);
    expect(
      eventsRegular.filter((e) => e.type === "message_dequeued"),
    ).toHaveLength(1);

    // Total runs = 3: msg-1, surface-action, regular — NOT 2 (would mean
    // they were batched).
    await resolveRunConversationQueue(2);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("abort mid-batch stops tail persists", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const events2: AssistantEvent[] = [];
    const events3: AssistantEvent[] = [];
    const events4: AssistantEvent[] = [];

    // Start in-flight message
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue three sibling passthroughs (msg-2 = head, msg-3 = mid,
    // msg-4 = tail). We trigger abort from msg-3's dequeue callback —
    // by the time that fires, msg-2 has already been persisted (which
    // REPLACED the abortController, since persistUserMessage creates a
    // fresh one). Calling abort() now aborts that fresh controller, and
    // the drainBatch loop's abort check after msg-3's persist will break,
    // so msg-4 never persists.
    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: (e) => events2.push(e),
      requestId: "req-2",
    });

    // Install a one-shot abort trigger on msg-3's dequeue event. We do
    // this before enqueueing so the wrapped callback is what drainBatch
    // invokes.
    let aborted = false;
    const onMsg3Event = (e: AssistantEvent) => {
      events3.push(e);
      if (!aborted && e.type === "message_dequeued") {
        aborted = true;
        conversation.abort();
      }
    };
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: onMsg3Event,
      requestId: "req-3",
    });
    conversation.enqueueMessage({
      content: "msg-4",
      onEvent: (e) => events4.push(e),
      requestId: "req-4",
    });
    expect(conversation.getQueueDepth()).toBe(3);

    const persistedUserRowCountBefore = capturedAddMessages.filter(
      (m) => m.role === "user",
    ).length;

    // Complete run 0 → drain pulls the sibling batch.
    await resolveRunConversationQueue(0);
    await p1;

    // Give the drain loop a chance to iterate. Abort happens on msg-3's
    // dequeue (between msg-2's persist and msg-3's persist), so msg-3 may
    // still persist before the abort check at the end of its iteration.
    // Either way, msg-4 must NOT persist.
    await new Promise((r) => setTimeout(r, 30));

    const userRowsAfter = capturedAddMessages
      .slice(persistedUserRowCountBefore)
      .filter((m) => m.role === "user");
    const contents = userRowsAfter.map((r) => r.content).join("||");
    expect(contents).toContain("msg-2");
    expect(contents).not.toContain("msg-4");
    expect(events4.filter((e) => e.type === "message_dequeued")).toHaveLength(
      0,
    );
    // Settle any run the aborted drain started (run 0 was resolved mid-test)
    // so its abort watchdog clears the real-time timer it armed. A leaked
    // ~5s timer otherwise fires during a later test and drives this stale
    // turn into commitTurnChanges, inflating the shared turnCommitCalls
    // counter that other tests assert against.
    for (let i = 1; i < pendingRuns.length; i++) {
      await resolveRunConversationQueue(i);
    }
    await new Promise((r) => setTimeout(r, 10));
  });

  test("failed tail persist uses last-successful requestId", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const events2: AssistantEvent[] = [];
    const events3: AssistantEvent[] = [];
    const events4: AssistantEvent[] = [];

    // Start in-flight message
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue three siblings. Configure addMessage to throw for the second
    // tail (msg-mid) but succeed for msg-head and msg-tail. This simulates
    // a middle tail persist failure — currentRequestId should end up as
    // msg-tail's requestId (the LAST successful persist), not msg-mid's.
    addMessageShouldThrowForContent.add("msg-mid-unique-marker");

    conversation.enqueueMessage({
      content: "msg-head",
      onEvent: (e) => events2.push(e),
      requestId: "req-head",
    });
    conversation.enqueueMessage({
      content: "msg-mid-unique-marker",
      onEvent: (e) => events3.push(e),
      requestId: "req-mid",
    });
    conversation.enqueueMessage({
      content: "msg-tail",
      onEvent: (e) => events4.push(e),
      requestId: "req-tail",
    });
    expect(conversation.getQueueDepth()).toBe(3);

    // Complete run 0 → batched drain.
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // mid should have emitted an error event via persist failure.
    const errMid = events3.find((e) => e.type === "error");
    expect(errMid).toBeDefined();

    // The agent loop should have been invoked with the tail's userMessageId
    // (last SUCCESSFUL persist), not the mid's. We check via currentRequestId
    // on the conversation which drainBatch assigns after the loop.
    expect(conversation.currentRequestId).toBe("req-tail");

    // Cleanup: resolve the batched run.
    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 20));
  });

  test("failed tail persist is excluded from fanOutOnEvent agent events", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const events2: AssistantEvent[] = [];
    const events3: AssistantEvent[] = [];
    const events4: AssistantEvent[] = [];

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Mid tail will fail to persist. After the batched run resolves,
    // message_complete (broadcast via fanOutOnEvent) must NOT land on the
    // failed mid tail — it already received an error event and persisting
    // the assistant reply for a user message that has no DB row would
    // desync the client.
    addMessageShouldThrowForContent.add("fanout-mid-marker");

    conversation.enqueueMessage({
      content: "fanout-head",
      onEvent: (e) => events2.push(e),
      requestId: "req-fanout-head",
    });
    conversation.enqueueMessage({
      content: "fanout-mid-marker",
      onEvent: (e) => events3.push(e),
      requestId: "req-fanout-mid",
    });
    conversation.enqueueMessage({
      content: "fanout-tail",
      onEvent: (e) => events4.push(e),
      requestId: "req-fanout-tail",
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // Drive the batched run to emit message_complete via fanOutOnEvent.
    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 20));

    expect(events3.find((e) => e.type === "error")).toBeDefined();
    expect(events3.find((e) => e.type === "message_complete")).toBeUndefined();

    expect(events2.find((e) => e.type === "message_complete")).toBeDefined();
    expect(events4.find((e) => e.type === "message_complete")).toBeDefined();
  });

  test("drainBatch emits exactly one activity-state event for the whole batch", async () => {
    const activityStates: AssistantEvent[] = [];
    const conversation = makeConversationConversationQueue((msg) => {
      if ("type" in msg && msg.type === "assistant_activity_state") {
        activityStates.push(msg);
      }
    });
    await conversation.loadFromDb();

    // Start in-flight message
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Snapshot the count before drain so we only compare batch-emitted
    // transitions (msg-1's processMessage already fired one).
    const baseline = activityStates.length;

    // Enqueue three sibling passthroughs.
    conversation.enqueueMessage({ content: "msg-2", requestId: "req-2" });
    conversation.enqueueMessage({ content: "msg-3", requestId: "req-3" });
    conversation.enqueueMessage({ content: "msg-4", requestId: "req-4" });

    // Complete run 0 → drain pulls the batched siblings as ONE run.
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // Filter for "message_dequeued" reasons emitted by the batched drain.
    const batchEmissions = activityStates
      .slice(baseline)
      .filter(
        (m) =>
          "type" in m &&
          m.type === "assistant_activity_state" &&
          m.reason === "message_dequeued",
      );
    expect(batchEmissions).toHaveLength(1);
    expect(batchEmissions[0]).toMatchObject({
      type: "assistant_activity_state",
      reason: "message_dequeued",
      requestId: "req-2", // head's requestId, per the fix
    });

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  // The batch's shared reply answers the person's prompt; the trailing row
  // only rode along behind it. A channel send gets its reply delivered back to
  // Slack and a hidden marker is nobody's prompt, so pointing the producer at
  // either would suppress a push the user is waiting on.
  // expectEcho pins the deliberate asymmetry between the two gates: the
  // echo broadcast uses the narrower echo-suppression predicate, so a
  // channel send is push-ineligible yet must still echo to passive devices.
  const TRAILING_INELIGIBLE_ROW_CASES: Array<{
    name: string;
    metadata: Record<string, unknown>;
    expectEcho: boolean;
  }> = [
    { name: "hidden marker", metadata: { hidden: true }, expectEcho: false },
    {
      name: "channel send",
      metadata: { userMessageChannel: "slack" },
      expectEcho: true,
    },
  ];

  for (const { name, metadata, expectEcho } of TRAILING_INELIGIBLE_ROW_CASES) {
    test(`drainBatch notifies about the genuine prompt, not a trailing ${name}`, async () => {
      emitAssistantReplyNotificationMock.mockClear();
      const conversation = makeConversationConversationQueue();
      await conversation.loadFromDb();

      const p1 = conversation.processMessage({
        content: "msg-1",
        attachments: [],
        requestId: "req-1",
      });
      await waitForPendingRun(1);

      conversation.enqueueMessage({
        content: "batch-prompt-genuine",
        requestId: "req-prompt",
      });
      const trailingEvents: AssistantEvent[] = [];
      conversation.enqueueMessage({
        content: "batch-prompt-trailing",
        requestId: "req-trailing",
        metadata,
        onEvent: (e) => {
          trailingEvents.push(e);
        },
      });

      await resolveRunConversationQueue(0);
      await p1;
      await waitForPendingRun(2);
      await resolveRunConversationQueue(1);
      // Two turns finish here: msg-1's own run, then the batch's shared run.
      await waitForCondition(
        () => emitAssistantReplyNotificationMock.mock.calls.length >= 2,
      );

      const genuineRow = capturedAddMessages.find((m) =>
        m.content.includes("batch-prompt-genuine"),
      );
      expect(genuineRow?.id).toBeDefined();

      const notifyCalls = emitAssistantReplyNotificationMock.mock.calls;
      expect(notifyCalls.at(-1)?.[0].userMessageId).toBe(genuineRow!.id);

      const trailingEchoes = trailingEvents.filter(
        (e) => e.type === "user_message_echo",
      );
      expect(trailingEchoes.length).toBe(expectEcho ? 1 : 0);

      await new Promise((r) => setTimeout(r, 10));
    });
  }

  // Defensive recovery path: buildPassthroughBatch is designed to make
  // the invariant throw unreachable in practice, so neither the head
  // branch (re-dispatch batch.slice(1) to drainBatch/drainSingleMessage/
  // drainQueue) nor the tail branch (skip + continue) can fire in normal
  // operation. Left as a todo so the harness contract is documented
  // without wedging mainline CI. Covering this would require either
  // (a) reflecting into drainBatch to short-circuit resolveSlash for a
  // specific batch entry, or (b) exposing a seam on SlashContext — both
  // are more invasive than the safety-net value justifies.
  test.todo(
    "invariant violation in persist loop triggers error event + recovery, not stranded state",
    async () => {
      // no-op: see comment above.
    },
  );
});

// ---------------------------------------------------------------------------
// Queue policy primitives
// ---------------------------------------------------------------------------

describe("Conversation queue policy helpers", () => {
  beforeEach(() => {
    pendingRuns = [];
  });

  test("hasQueuedMessages() returns false on a fresh conversation", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();
    expect(conversation.hasQueuedMessages()).toBe(false);
  });

  test("hasQueuedMessages() returns true after enqueuing while processing", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    // Start processing to make the session busy
    conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Enqueue a message while processing
    conversation.enqueueMessage({ content: "msg-2", requestId: "req-2" });
    expect(conversation.hasQueuedMessages()).toBe(true);

    // Cleanup: resolve the pending run
    await resolveRunConversationQueue(0);
    await waitForPendingRun(2);
    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("QueueDrainReason type accepts expected values", () => {
    // Compile-time verification that these are valid QueueDrainReason values
    const reason1: QueueDrainReason = "loop_complete";
    const reason2: QueueDrainReason = "checkpoint_handoff";
    expect(reason1).toBe("loop_complete");
    expect(reason2).toBe("checkpoint_handoff");
  });

  test("QueuePolicy type accepts expected shape", () => {
    // Compile-time verification that the QueuePolicy interface works
    const policy: QueuePolicy = { checkpointHandoffEnabled: true };
    expect(policy.checkpointHandoffEnabled).toBe(true);

    const disabledPolicy: QueuePolicy = { checkpointHandoffEnabled: false };
    expect(disabledPolicy.checkpointHandoffEnabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Checkpoint handoff tests
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Usage requestId correlation
// ---------------------------------------------------------------------------

describe("Conversation usage requestId correlation", () => {
  beforeEach(() => {
    pendingRuns = [];
    capturedUsageEvents = [];
  });

  test("usage events recorded during a request carry that request ID", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      requestId: "req-42",
    });
    await waitForPendingRun(1);

    // Complete the run — this triggers recordUsage with the request's ID
    await resolveRunConversationQueue(0);
    await p1;

    // The usage event should carry the request ID, not null
    const mainAgentUsage = capturedUsageEvents.find(
      (e) => e.actor === "main_agent",
    );
    expect(mainAgentUsage).toBeDefined();
    expect(mainAgentUsage!.requestId).toBe("req-42");
  });
});

// ---------------------------------------------------------------------------
// Host attachment approval tests
// ---------------------------------------------------------------------------

describe("Conversation host attachment directives", () => {
  beforeEach(() => {
    pendingRuns = [];
  });

  test("host attachment prompts and resolves when user allows", async () => {
    const hostPath = "/tmp/cadet-host-attachment-allow.txt";
    writeFileSync(hostPath, "host attachment content");

    try {
      const clientEvents: AssistantEvent[] = [];
      const events: AssistantEvent[] = [];
      const conversation = makeConversationConversationQueue((msg) =>
        clientEvents.push(msg),
      );
      await conversation.loadFromDb();

      const p1 = conversation.processMessage({
        content: "msg-1",
        attachments: [],
        onEvent: (e) => events.push(e),
        requestId: "req-1",
        // A host attachment read prompts only when a human is present to
        // answer; presence is declared per turn.
        isInteractive: true,
      });
      await waitForPendingRun(1);

      const run = pendingRuns[0];
      const assistantMsg: Message = {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `Here is your file.\n<cadet-attachment source="host" path="${hostPath}" />`,
          },
        ],
      };
      await run.onEvent({ type: "llm_call_started" });
      run.onEvent({
        type: "usage",
        inputTokens: 10,
        outputTokens: 5,
        model: "mock",
        providerDurationMs: 100,
      });
      run.onEvent({ type: "message_complete", message: assistantMsg });
      run.resolve([...run.messages, assistantMsg]);

      await waitForCondition(() =>
        clientEvents.some((e) => e.type === "confirmation_request"),
      );
      const confirmation = clientEvents.find(
        (e) => e.type === "confirmation_request",
      );
      expect(confirmation?.persistentDecisionsAllowed).toBe(false);
      conversation.handleConfirmationResponse(confirmation!.requestId, "allow");

      await p1;

      expect(conversation.lastAssistantAttachments).toHaveLength(1);
      expect(conversation.lastAssistantAttachments[0].sourceType).toBe(
        "host_file",
      );
      expect(conversation.lastAttachmentWarnings).toHaveLength(0);

      const completion = events.find((e) => e.type === "message_complete");
      expect(completion).toBeDefined();
    } finally {
      rmSync(hostPath, { force: true });
    }
  });

  test("host attachment denial is non-fatal and emits warning text", async () => {
    const hostPath = "/tmp/cadet-host-attachment-deny.txt";
    writeFileSync(hostPath, "host attachment content");

    try {
      const clientEvents: AssistantEvent[] = [];
      const events: AssistantEvent[] = [];
      const conversation = makeConversationConversationQueue((msg) =>
        clientEvents.push(msg),
      );
      await conversation.loadFromDb();

      const p1 = conversation.processMessage({
        content: "msg-1",
        attachments: [],
        onEvent: (e) => events.push(e),
        requestId: "req-1",
        // A host attachment read prompts only when a human is present to
        // answer; presence is declared per turn.
        isInteractive: true,
      });
      await waitForPendingRun(1);

      const run = pendingRuns[0];
      const assistantMsg: Message = {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `Here is your file.\n<cadet-attachment source="host" path="${hostPath}" />`,
          },
        ],
      };
      await run.onEvent({ type: "llm_call_started" });
      run.onEvent({
        type: "usage",
        inputTokens: 10,
        outputTokens: 5,
        model: "mock",
        providerDurationMs: 100,
      });
      run.onEvent({ type: "message_complete", message: assistantMsg });
      run.resolve([...run.messages, assistantMsg]);

      await waitForCondition(() =>
        clientEvents.some((e) => e.type === "confirmation_request"),
      );
      const confirmation = clientEvents.find(
        (e) => e.type === "confirmation_request",
      );
      expect(confirmation).toBeDefined();
      conversation.handleConfirmationResponse(confirmation!.requestId, "deny");

      await p1;

      expect(conversation.lastAssistantAttachments).toHaveLength(0);
      expect(
        conversation.lastAttachmentWarnings.some((w) =>
          w.includes("access denied by user"),
        ),
      ).toBe(true);

      // Attachment warnings are surfaced on the completion payload instead of
      // being emitted as late assistant_text_delta events.
      const warningDelta = events.find(
        (e) =>
          e.type === "assistant_text_delta" &&
          e.text.includes("Attachment warning:"),
      );
      expect(warningDelta).toBeUndefined();
      const completion = events.find((e) => e.type === "message_complete");
      expect(completion).toBeDefined();
      expect(completion?.attachmentWarnings).toEqual(
        expect.arrayContaining([
          expect.stringContaining("access denied by user"),
        ]),
      );
    } finally {
      rmSync(hostPath, { force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Attachment payload emission tests
// ---------------------------------------------------------------------------

describe("Conversation attachment event payloads", () => {
  beforeEach(() => {
    pendingRuns = [];
  });

  test("message_complete includes assistant attachments", async () => {
    const events: AssistantEvent[] = [];
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    const run = pendingRuns[0];
    const assistantMsg: Message = {
      role: "assistant",
      content: [{ type: "text", text: "Here is your chart." }],
    };
    run.onEvent({
      type: "tool_result",
      toolUseId: "tool-1",
      content: "ok",
      isError: false,
      contentBlocks: [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "iVBORw0K" },
        },
      ],
    });
    await run.onEvent({ type: "llm_call_started" });
    run.onEvent({
      type: "usage",
      inputTokens: 10,
      outputTokens: 5,
      model: "mock",
      providerDurationMs: 100,
    });
    // Await the message_complete dispatch so the async persistence pipeline
    // (which sets `state.lastAssistantMessageId`) finishes before the mock
    // resolves `agentLoop.run()` and downstream post-processing runs. The
    // real agent loop in `agent/loop.ts` awaits onEvent before returning,
    // so awaiting here keeps the mock faithful to production semantics.
    await run.onEvent({ type: "message_complete", message: assistantMsg });
    run.resolve([...run.messages, assistantMsg]);

    await p1;

    const completion = events
      .filter((e) => e.type === "message_complete")
      .find((event) => Array.isArray(event.attachments));
    const attachments = completion?.attachments ?? [];
    expect(attachments).toHaveLength(1);
    expect(attachments[0].mimeType).toBe("image/png");
    expect(attachments[0].data).toBe("iVBORw0K");
    expect(attachments[0].id).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Regression: cancel semantics + conversation/global error channel split
// ---------------------------------------------------------------------------

describe("Regression: cancel semantics and error channel split", () => {
  beforeEach(() => {
    pendingRuns = [];
  });

  test("user cancellation emits generation_cancelled, never conversation_error", async () => {
    const msgEvents: AssistantEvent[] = [];
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    // Start processing a message — collect events from the per-message callback
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => msgEvents.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // User cancels — sets the abort signal
    conversation.abort();

    // Resolve the pending run so the abort-check path fires
    await resolveRunConversationQueue(0);
    await p1;

    // generation_cancelled should be emitted via the per-message callback
    const cancelEvent = msgEvents.find(
      (e) => e.type === "generation_cancelled",
    );
    expect(cancelEvent).toBeDefined();

    // conversation_error must never appear on cancel
    const conversationErr = msgEvents.find(
      (e) => e.type === "conversation_error",
    );
    expect(conversationErr).toBeUndefined();
  });

  test("post-processing failure still attempts turn-boundary commit", async () => {
    const events: AssistantEvent[] = [];
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();
    linkAttachmentShouldThrow = true;

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);
    const run = pendingRuns[0];
    const assistantMsg: Message = {
      role: "assistant",
      content: [{ type: "text", text: "attachment-trigger" }],
    };
    run.onEvent({
      type: "tool_result",
      toolUseId: "tool-1",
      content: "ok",
      isError: false,
      contentBlocks: [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "iVBORw0K" },
        },
      ],
    });
    await run.onEvent({ type: "llm_call_started" });
    run.onEvent({
      type: "usage",
      inputTokens: 10,
      outputTokens: 5,
      model: "mock",
      providerDurationMs: 100,
    });
    // Await the message_complete dispatch so the async persistence pipeline
    // finishes before the mock resolves `agentLoop.run()`. See the matching
    // comment in "message_complete includes assistant attachments".
    await run.onEvent({ type: "message_complete", message: assistantMsg });
    run.resolve([...run.messages, assistantMsg]);
    await p1;
    // The turn commit should have been called — scoped to this test's
    // conversation instance (see the turnCommitLog note in makeConversationConversationQueue:
    // the shared counter also catches stale turns whose abort watchdog fired
    // late under CI worker starvation).
    expect(conversation.turnCommitLog).toHaveLength(1);
    expect(conversation.turnCommitLog?.[0]).toEqual({
      workspaceDir: getWorkspaceDir(),
      conversationId: "conv-1",
      turnNumber: 1,
    });
    const err = events.find((e) => e.type === "error");
    expect(err).toBeDefined();
  });

  test("provider failure during processing emits both conversation_error and generic error", async () => {
    const allEvents: AssistantEvent[] = [];
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => allEvents.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // Simulate a provider failure
    pendingRuns[0].reject(new Error("Connection refused"));
    await p1;

    // Should get conversation_error (structured)
    const conversationErr = allEvents.find(
      (e) => e.type === "conversation_error",
    );
    expect(conversationErr).toBeDefined();

    // Should also get generic error
    const genericErr = allEvents.find((e) => e.type === "error");
    expect(genericErr).toBeDefined();
  });

  test("cancel after queued messages produces no conversation_error for any queued entry", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const eventsPerMsg: AssistantEvent[][] = [[], [], []];

    conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => eventsPerMsg[0].push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "msg-2",
      onEvent: (e) => eventsPerMsg[1].push(e),
      requestId: "req-2",
    });
    conversation.enqueueMessage({
      content: "msg-3",
      onEvent: (e) => eventsPerMsg[2].push(e),
      requestId: "req-3",
    });

    conversation.abort();

    // No queued message should have received conversation_error
    for (const events of eventsPerMsg) {
      const conversationErr = events.find(
        (e) => e.type === "conversation_error",
      );
      expect(conversationErr).toBeUndefined();
    }

    // Settle the aborted in-flight run so its abort watchdog clears the
    // real-time timer it armed. A leaked ~5s timer otherwise fires during a
    // later test and drives this stale turn into commitTurnChanges, inflating
    // the shared turnCommitCalls counter that other tests assert against.
    await resolveRunConversationQueue(0);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("commitTurnChanges never resolving within budget -> turn still completes and drains queue", async () => {
    // Replace setTimeout with a zero-delay version so the 4000ms
    // raceWithTimeout fires instantly instead of waiting real time.
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = new Proxy(origSetTimeout, {
      apply(
        _target,
        _receiver,
        [fn, , ...args]: Parameters<typeof setTimeout>,
      ) {
        return origSetTimeout(fn, 0, ...args);
      },
    });

    try {
      const conversation = makeConversationConversationQueue();
      await conversation.loadFromDb();

      turnCommitHangForever = true;

      const events1: AssistantEvent[] = [];
      const events2: AssistantEvent[] = [];

      // Start first message (promise intentionally not awaited — we test queue drain behavior)
      const _p1 = conversation.processMessage({
        content: "msg-1",
        attachments: [],
        onEvent: (e) => events1.push(e),
        requestId: "req-1",
      });
      await waitForPendingRun(1);

      // Enqueue a second message while the first is processing
      conversation.enqueueMessage({
        content: "msg-2",
        onEvent: (e) => events2.push(e),
        requestId: "req-2",
      });

      // Complete the first agent loop run
      await resolveRunConversationQueue(0);

      // The turn should still complete (timeout fires) and drain the queue
      // even though commitTurnChanges never resolves.
      // With the zero-delay setTimeout wrapper the 4000ms budget fires
      // instantly, so we only need a short wait for the second run.
      await waitForPendingRun(2, 10_000);

      // First message should have completed
      const completion1 = events1.find((e) => e.type === "message_complete");
      expect(completion1).toBeDefined();

      // Second message should have been dequeued
      const dequeued = events2.find((e) => e.type === "message_dequeued");
      expect(dequeued).toBeDefined();

      // The turn commit should have been called — scoped to this test's
      // conversation instance (see the turnCommitLog note in
      // makeConversationConversationQueue: the shared counter also catches stale turns from
      // earlier tests whose abort watchdog fired late under CI worker
      // starvation).
      expect(conversation.turnCommitLog).toHaveLength(1);

      // Complete the second run so the test can clean up
      turnCommitHangForever = false;
      await resolveRunConversationQueue(1);
      await new Promise((r) => origSetTimeout(r, 10));
    } finally {
      turnCommitHangForever = false;
      globalThis.setTimeout = origSetTimeout;
    }
  }, 15_000);
});

// ---------------------------------------------------------------------------
// MessageQueue byte budget
// ---------------------------------------------------------------------------

describe("MessageQueue byte budget", () => {
  function makeItem(
    content: string,
    requestId = "r",
    attachments: { data: string }[] = [],
  ) {
    return {
      content,
      attachments: attachments.map((a) => ({
        id: "a",
        filename: "f",
        mimeType: "text/plain",
        data: a.data,
      })),
      requestId,
      onEvent: () => {},
      sentAt: Date.now(),
    };
  }

  test("accepts messages within budget", () => {
    const q = new MessageQueue(10_000);
    expect(q.push(makeItem("hello", "r1"))).toBe(true);
    expect(q.length).toBe(1);
  });

  test("rejects message that would exceed byte budget", () => {
    // Budget of 2000 bytes — a single message with ~500 chars of content
    // uses ~1512 bytes (500*2 + 512 overhead). A second should be rejected.
    const q = new MessageQueue(2_000);
    expect(q.push(makeItem("x".repeat(500), "r1"))).toBe(true);
    expect(q.push(makeItem("y".repeat(500), "r2"))).toBe(false);
    expect(q.length).toBe(1);
  });

  test("always accepts first message even if it alone exceeds budget", () => {
    const q = new MessageQueue(100); // tiny budget
    expect(q.push(makeItem("x".repeat(1000), "r1"))).toBe(true);
    expect(q.length).toBe(1);
  });

  test("reclaims budget when messages are shifted", () => {
    const q = new MessageQueue(3_000);
    expect(q.push(makeItem("x".repeat(500), "r1"))).toBe(true);
    expect(q.push(makeItem("y".repeat(500), "r2"))).toBe(false);

    q.shift(); // free up space
    expect(q.push(makeItem("y".repeat(500), "r2"))).toBe(true);
    expect(q.length).toBe(1);
  });

  test("reclaims budget when messages are removed by requestId", () => {
    // Each 500-char item ≈ 1512 bytes (500*2 + 512 overhead).
    // Budget of 4000 fits two items (3024) but not three (4536).
    const q = new MessageQueue(4_000);
    expect(q.push(makeItem("a".repeat(500), "r1"))).toBe(true);
    expect(q.push(makeItem("b".repeat(500), "r2"))).toBe(true);
    expect(q.push(makeItem("c".repeat(500), "r3"))).toBe(false);

    q.removeByRequestId("r1"); // frees 1512 bytes → 1512 remaining
    expect(q.push(makeItem("c".repeat(500), "r3"))).toBe(true);
  });

  test("clear resets byte budget to zero", () => {
    const q = new MessageQueue(3_000);
    q.push(makeItem("x".repeat(500), "r1"));
    q.clear();
    expect(q.totalBytes).toBe(0);
    expect(q.push(makeItem("y".repeat(500), "r2"))).toBe(true);
  });

  test("accounts for attachment data in byte estimate", () => {
    // 1000 chars content = 2512 bytes. Add a 2000 char attachment = +4000 bytes.
    // Total ~6512 bytes. Budget of 5000 should reject.
    const q = new MessageQueue(5_000);
    expect(
      q.push(makeItem("x".repeat(1000), "r1", [{ data: "a".repeat(2000) }])),
    ).toBe(true); // first message always accepted
    // Second message of same size should be rejected
    expect(
      q.push(makeItem("y".repeat(100), "r2", [{ data: "b".repeat(100) }])),
    ).toBe(false);
  });
});

describe("persisted-seq anchor advance on user_message_echo", () => {
  beforeEach(() => {
    pendingRuns = [];
    capturedAddMessages.length = 0;
    capturedPersistedSeqs.length = 0;
  });

  test("drained message advances the anchor to its echo's stamped seq", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const eventsQueued: AssistantEvent[] = [];
    // Mirror `broadcastMessage`'s inline stamp so `getCurrentSeq()` read
    // right after the emit is this echo's seq, as in production.
    const stampingOnEvent = (sink: AssistantEvent[]) => (e: AssistantEvent) => {
      const envelope = buildAssistantEvent(e, conversation.conversationId);
      stampAndBuffer(envelope);
      Object.assign(e, { seq: envelope.seq });
      sink.push(e);
    };

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: stampingOnEvent(events1),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "ordinary message",
      onEvent: stampingOnEvent(eventsQueued),
      requestId: "req-queued",
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    const echo: (AssistantEvent & { seq?: number }) | undefined =
      eventsQueued.find((e) => e.type === "user_message_echo");
    const echoSeq = echo?.seq;
    if (typeof echoSeq !== "number") {
      throw new Error("user_message_echo was not stamped with a seq");
    }
    // The snapshot↔stream anchor now covers the echo: a `/messages` fetch
    // served after this point carries the row AND an anchor at (not below)
    // the echo's seq, so clients comparing the anchor against their fold
    // watermark no longer classify the fetch as stale.
    expect(capturedPersistedSeqs).toContainEqual({
      id: "conv-1",
      seq: echoSeq,
    });

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("echo-suppressed drained rows do not advance the anchor", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const eventsNotif: AssistantEvent[] = [];

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);
    const advancesAfterFirstDrain = capturedPersistedSeqs.length;

    conversation.enqueueMessage({
      content: '[Subagent "research" completed]',
      onEvent: (e) => eventsNotif.push(e),
      requestId: "req-notif",
      metadata: {
        subagentNotification: {
          subagentId: "sub-1",
          label: "research",
          status: "completed",
        },
      },
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // No echo event exists for the suppressed row, so there is no seq the
    // anchor could truthfully advance to — it must stay where it was.
    expect(eventsNotif.some((e) => e.type === "user_message_echo")).toBe(false);
    expect(capturedPersistedSeqs.length).toBe(advancesAfterFirstDrain);

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });
});

describe("subagent notification user_message_echo suppression", () => {
  beforeEach(() => {
    pendingRuns = [];
    capturedAddMessages.length = 0;
  });

  test("drained subagent-notification message persists and wakes the agent but emits no user_message_echo", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const eventsNotif: AssistantEvent[] = [];

    // Occupy the conversation so the injected notification queues.
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);
    expect(conversation.isProcessing()).toBe(true);

    // A daemon-injected subagent completion notification carries
    // `subagentNotification` metadata.
    conversation.enqueueMessage({
      content: '[Subagent "research" completed]',
      onEvent: (e) => eventsNotif.push(e),
      requestId: "req-notif",
      metadata: {
        subagentNotification: {
          subagentId: "sub-1",
          label: "research",
          status: "completed",
        },
      },
    });

    // Resolving the first run drains the queued notification.
    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // It is still persisted (so the orchestrator LLM sees it in the transcript)
    // and still wakes the agent (a run was created for the drained message)...
    expect(
      capturedAddMessages.some((m) => m.content.includes("Subagent")),
    ).toBe(true);
    expect(pendingRuns.length).toBe(2);
    // ...but no user_message_echo is broadcast, so the client never renders it
    // as a live user bubble.
    expect(eventsNotif.some((e) => e.type === "user_message_echo")).toBe(false);

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("drained ordinary message still emits user_message_echo", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const eventsNormal: AssistantEvent[] = [];

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "ordinary message",
      onEvent: (e) => eventsNormal.push(e),
      requestId: "req-normal",
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    expect(eventsNormal.some((e) => e.type === "user_message_echo")).toBe(true);

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("drained hidden message persists with hidden metadata and emits no user_message_echo", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const eventsHidden: AssistantEvent[] = [];

    // Occupy the conversation so the hidden send queues — e.g. the user
    // closes the channel-setup wizard while the assistant is mid-turn.
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // A hidden `POST /messages` send carries `hidden: true` metadata through
    // the queue branch (see conversation-routes.ts).
    conversation.enqueueMessage({
      content:
        "[User action on channel_setup surface: closed the slack setup wizard]",
      onEvent: (e) => eventsHidden.push(e),
      requestId: "req-hidden",
      metadata: { hidden: true },
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // Persisted with the hidden flag so the transcript filter keeps it out
    // of the rendered history...
    const persisted = capturedAddMessages.find((m) =>
      m.content.includes("channel_setup"),
    );
    expect(persisted?.metadata?.hidden).toBe(true);
    // ...the agent still wakes on it...
    expect(pendingRuns.length).toBe(2);
    // ...and no user_message_echo is broadcast, so no visible user bubble.
    expect(eventsHidden.some((e) => e.type === "user_message_echo")).toBe(
      false,
    );

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("drained acp-notification message persists and wakes the agent but emits no user_message_echo", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const eventsNotif: AssistantEvent[] = [];

    // Occupy the conversation so the injected notification queues.
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // A daemon-injected ACP completion notification carries `acpNotification`.
    conversation.enqueueMessage({
      content: '[ACP agent "claude" completed]',
      onEvent: (e) => eventsNotif.push(e),
      requestId: "req-acp-notif",
      metadata: {
        acpNotification: { acpSessionId: "acp-1", agent: "claude" },
      },
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // Still persisted (so the orchestrator LLM sees it) and still wakes the
    // agent...
    expect(
      capturedAddMessages.some((m) => m.content.includes("ACP agent")),
    ).toBe(true);
    expect(pendingRuns.length).toBe(2);
    // ...but no user_message_echo, so the client never renders a live bubble.
    expect(eventsNotif.some((e) => e.type === "user_message_echo")).toBe(false);

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });

  test("drained background-tool wake message persists and wakes the agent but emits no user_message_echo", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const events1: AssistantEvent[] = [];
    const eventsNotif: AssistantEvent[] = [];

    // Occupy the conversation so the injected wake queues.
    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: (e) => events1.push(e),
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    // The backgrounded bash/host_bash completion wake persists a
    // `<background_event source="background-tool">` row, tagged with the
    // `backgroundEventSource` metadata `persistWakeTriggerMessage` writes.
    conversation.enqueueMessage({
      content:
        '<background_event source="background-tool">Background command completed (id=bg-1, exit=0):</background_event>',
      onEvent: (e) => eventsNotif.push(e),
      requestId: "req-bg-notif",
      metadata: { backgroundEventSource: "background-tool" },
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // Still persisted (so the orchestrator LLM sees it) and still wakes the
    // agent...
    expect(
      capturedAddMessages.some((m) => m.content.includes("background_event")),
    ).toBe(true);
    expect(pendingRuns.length).toBe(2);
    // ...but no user_message_echo, so the client never renders a live bubble.
    expect(eventsNotif.some((e) => e.type === "user_message_echo")).toBe(false);

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });
});

describe("drained turns deliver through the conversation sink", () => {
  beforeEach(() => {
    pendingRuns = [];
  });

  test("a confirmation prompt raised in a drained interactive turn reaches the sink", async () => {
    // The sink is fixed for the conversation's life, so an interactive turn
    // drained from the queue delivers exactly like a live one: no per-turn
    // rebinding, nothing for the previous turn's cleanup to clobber. This is
    // the invariant behind the acp_spawn permission-prompt timeouts (a queued
    // interactive turn's confirmation_request used to be emitted into a
    // reset no-op sender and hang until the permission timeout).
    const sink: AssistantEvent[] = [];
    const conversation = makeConversationConversationQueue((msg) =>
      sink.push(msg),
    );
    await conversation.loadFromDb();

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "msg-2",
      requestId: "req-2",
      onEvent: () => {},
      isInteractive: true,
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    // The drained turn is in flight and interactive: presence reads a human.
    expect(conversation.hasNoClient).toBe(false);

    // A prompt raised now, mid-drained-turn, must land on the sink.
    void conversation.prompter.prompt(
      "acp_spawn",
      { agent: "claude", task: "t" },
      "high",
      [],
      [],
      undefined,
      conversation.conversationId,
      "host",
      false,
      undefined,
      "tool-use-1",
    );
    const prompt = sink.find((e) => e.type === "confirmation_request");
    expect(prompt).toBeDefined();
    expect(prompt?.toolName).toBe("acp_spawn");
    // Settle it so the prompt's timer does not outlive the test.
    conversation.prompter.denyAllPending();

    await resolveRunConversationQueue(1);
    // Turn over: nothing is in flight, so no human is asserted present.
    await waitForCondition(() => conversation.hasNoClient);
  });

  test("a drained non-interactive turn asserts no human present", async () => {
    const conversation = makeConversationConversationQueue();
    await conversation.loadFromDb();

    const p1 = conversation.processMessage({
      content: "msg-1",
      attachments: [],
      onEvent: () => {},
      requestId: "req-1",
    });
    await waitForPendingRun(1);

    conversation.enqueueMessage({
      content: "msg-2",
      requestId: "req-2",
      onEvent: () => {},
      isInteractive: false,
    });

    await resolveRunConversationQueue(0);
    await p1;
    await waitForPendingRun(2);

    expect(conversation.hasNoClient).toBe(true);

    await resolveRunConversationQueue(1);
    await new Promise((r) => setTimeout(r, 10));
  });
});

mock.module("../persistence/turn-outcome.js", () => ({
  stampTurnOutcome: mockStampTurnOutcome,
}));
mock.module("../notifications/assistant-reply-producer.js", () => ({
  emitAssistantReplyNotification: emitAssistantReplyNotificationMock,
}));
mock.module("../persistence/attachments-store.js", () => ({
  AttachmentUploadError: class AttachmentUploadError extends Error {},
  uploadAttachment: () => ({ id: `att-${Date.now()}` }),
  attachmentExists: () => false,
  validateAttachmentUpload: () => ({ ok: true }),
  scopeAttachmentToMessageConversation: () => null,
  getAttachmentContent: () => null,
  linkAttachmentToMessage: () => {
    if (linkAttachmentShouldThrow) {
      throw new Error("Simulated linkAttachmentToMessage failure");
    }
  },
  createInlineAttachment: (
    _conversationId: string,
    _conversationCreatedAt: number,
    filename: string,
    mimeType: string,
    dataBase64: string,
  ) => {
    if (linkAttachmentShouldThrow) {
      throw new Error("Simulated createInlineAttachment failure");
    }

    return {
      id: `att-inline-${++mockAttachmentIdCounter}`,
      originalFilename: filename,
      mimeType,
      sizeBytes: Buffer.from(dataBase64, "base64").byteLength,
      kind: mimeType.startsWith("image/")
        ? "image"
        : mimeType.startsWith("video/")
          ? "video"
          : "file",
      thumbnailBase64: null,
      createdAt: Date.now(),
      filePath: `/tmp/${filename}`,
    };
  },
  attachInlineAttachmentToMessage: (
    _messageId: string,
    _position: number,
    filename: string,
    mimeType: string,
    dataBase64: string,
  ) => {
    if (linkAttachmentShouldThrow) {
      throw new Error("Simulated linkAttachmentToMessage failure");
    }

    return {
      id: `att-inline-${++mockAttachmentIdCounter}`,
      originalFilename: filename,
      mimeType,
      sizeBytes: Buffer.from(dataBase64, "base64").byteLength,
      kind: mimeType.startsWith("image/")
        ? "image"
        : mimeType.startsWith("video/")
          ? "video"
          : "file",
      thumbnailBase64: null,
      createdAt: Date.now(),
    };
  },
  getFilePathForAttachment: () => null,
  setAttachmentThumbnail: () => {},
}));

mock.module("../persistence/llm-usage-store.js", () => ({
  recordUsageEvent: (input: { requestId: string | null; actor: string }) => {
    capturedUsageEvents.push({
      requestId: input.requestId,
      actor: input.actor,
    });
    return { id: "mock-id", createdAt: Date.now(), ...input };
  },
  listUsageEvents: () => [],
}));

describe("per-conversation speed override", () => {
  function resolveSpeed(
    globalSpeed: "fast" | "standard",
    speedOverride?: "fast" | "standard",
  ) {
    setConfig("llm", {
      default: { speed: globalSpeed },
      callSites: {
        mainAgent: {
          speed: globalSpeed,
          contextWindow: { maxInputTokens: 100000 },
        },
      },
    });
    clearCaptured();
    makeCallSiteConversation(speedOverride);
    expect(captured.constructorConfig).toBeDefined();
    return captured.constructorConfig?.speed;
  }

  test("standard overrides a fast global default", () => {
    expect(resolveSpeed("fast", "standard")).toBeUndefined();
  });

  test("no override uses the global speed", () => {
    expect(resolveSpeed("fast")).toBe("fast");
  });

  test("fast overrides a standard global default", () => {
    expect(resolveSpeed("standard", "fast")).toBe("fast");
  });
});

describe("Conversation.waitForIdle", () => {
  function makeProvider() {
    return {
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
  }

  let conversationSeq = 0;

  function makeConversation(): Conversation {
    conversationSeq += 1;
    return new Conversation(
      `conv-wait-for-idle-${conversationSeq}`,
      makeProvider(),
      "system prompt",
      (_msg: AssistantEvent) => {},
      getWorkspaceDir(),
      { maxTokens: 4096 },
    );
  }

  /** Track a promise's settlement without awaiting it. */
  function observe<T>(promise: Promise<T>) {
    const state: { settled: boolean; value: T | undefined } = {
      settled: false,
      value: undefined,
    };
    void promise.then((value) => {
      state.settled = true;
      state.value = value;
    });
    return state;
  }

  const flushMicrotasks = async () => {
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }
  };

  test("resolves true synchronously-fast when the conversation is already idle", async () => {
    const conversation = makeConversation();
    // Long timeout: if the fast path were missing, resolution would require
    // a lock release that never comes and the test would time out.
    await expect(conversation.waitForIdle({ timeoutMs: 60_000 })).resolves.toBe(
      true,
    );
  });

  test("resolves true when setProcessing(false) fires, with no timer advance", async () => {
    const conversation = makeConversation();
    conversation.setProcessing(true);

    const waiter = observe(conversation.waitForIdle({ timeoutMs: 60_000 }));
    await flushMicrotasks();
    expect(waiter.settled).toBe(false);

    conversation.setProcessing(false);
    await flushMicrotasks();
    // Only microtasks were flushed — resolution came from the release
    // notification, not from any timer.
    expect(waiter.settled).toBe(true);
    expect(waiter.value).toBe(true);
  });

  test("resolves false on timeout while the lock is held", async () => {
    const conversation = makeConversation();
    conversation.setProcessing(true);

    await expect(conversation.waitForIdle({ timeoutMs: 10 })).resolves.toBe(
      false,
    );

    // A release after the timeout must not throw against the expired waiter.
    conversation.setProcessing(false);
  });

  test("rejects when the signal aborts mid-wait", async () => {
    const conversation = makeConversation();
    conversation.setProcessing(true);
    const controller = new AbortController();

    const wait = conversation.waitForIdle({
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    controller.abort();
    await expect(wait).rejects.toBeDefined();

    conversation.setProcessing(false);
  });

  test("rejects immediately for an already-aborted signal", async () => {
    const conversation = makeConversation();
    conversation.setProcessing(true);
    const controller = new AbortController();
    controller.abort();

    await expect(
      conversation.waitForIdle({
        timeoutMs: 60_000,
        signal: controller.signal,
      }),
    ).rejects.toBeDefined();

    conversation.setProcessing(false);
  });

  test("two concurrent waiters both resolve on a single release", async () => {
    const conversation = makeConversation();
    conversation.setProcessing(true);

    const first = observe(conversation.waitForIdle({ timeoutMs: 60_000 }));
    const second = observe(conversation.waitForIdle({ timeoutMs: 60_000 }));
    await flushMicrotasks();
    expect(first.settled).toBe(false);
    expect(second.settled).toBe(false);

    conversation.setProcessing(false);
    await flushMicrotasks();
    expect(first.value).toBe(true);
    expect(second.value).toBe(true);
  });

  test("a clear whose persisted write throws still releases waiters", async () => {
    const conversation = makeConversation();
    conversation.setProcessing(true);

    const waiter = observe(conversation.waitForIdle({ timeoutMs: 60_000 }));

    failNextProcessingWrite = true;
    expect(() => conversation.setProcessing(false)).not.toThrow();
    await flushMicrotasks();

    // The persisted column is advisory and the boot-time stale-processing
    // sweep recovers it; the in-memory flag is the release every waiter (voice
    // barge-in, drain) is parked on, so it has to stick.
    expect(conversation.isProcessing()).toBe(false);
    expect(waiter.value).toBe(true);
  });
});

describe("Conversation.setProcessing persistence failure", () => {
  let conversation: Conversation;

  beforeEach(() => {
    failNextProcessingWrite = false;
    conversation = makeConversation();
  });

  test("reverts the in-memory flag and re-throws when the DB write fails", () => {
    expect(conversation.isProcessing()).toBe(false);

    failNextProcessingWrite = true;
    expect(() => conversation.setProcessing(true)).toThrow(
      "database is locked",
    );

    // The persisted column never landed, so the in-memory flag must not be
    // stranded at `true`.
    expect(conversation.isProcessing()).toBe(false);
  });

  test("releases in memory when the clear's mirror write fails", () => {
    conversation.setProcessing(true);
    expect(conversation.isProcessing()).toBe(true);

    failNextProcessingWrite = true;
    expect(() => conversation.setProcessing(false)).not.toThrow();

    // The queue gate is the in-memory flag, so a failed advisory write must
    // not leave the conversation rejecting every later send as "busy".
    expect(conversation.isProcessing()).toBe(false);
  });

  test("commits the flag when the DB write succeeds", () => {
    conversation.setProcessing(true);
    expect(conversation.isProcessing()).toBe(true);

    conversation.setProcessing(false);
    expect(conversation.isProcessing()).toBe(false);
  });
});
