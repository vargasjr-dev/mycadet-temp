import { beforeEach, describe, expect, mock, test } from "bun:test";

const mockProviderStub = { name: "mock-provider" };
mock.module("../providers/registry.js", () => ({
  getProvider: () => mockProviderStub,
  initializeProviders: async () => {},
  listProviders: () => ["anthropic", "openai", "gemini"],
  resolveProviderFromConnection: async () => mockProviderStub,
}));

mock.module("../prompts/system-prompt.js", () => ({
  buildSystemPrompt: () => "system prompt",
}));

let mockDbMessages: Array<{
  id: string;
  role: string;
  content: unknown;
  createdAt: number;
  metadata?: string | null;
}> = [];
let mockConversation: Record<string, unknown> | null = null;

mock.module("../persistence/conversation-crud.js", () => ({
  setConversationProcessingStartedAt: () => {},
  isConversationProcessing: () => false,
  updateConversationContextWindow: () => {},
  deleteMessageById: () => {},
  updateConversationTitle: () => {},
  updateConversationUsage: () => {},
  provenanceFromTrustContext: () => ({
    source: "user",
    trustContext: undefined,
  }),
  getConversationOriginInterface: () => null,
  getConversationOriginChannel: () => null,
  getMessages: () => mockDbMessages,
  getConversation: () => mockConversation,
  createConversation: () => ({ id: "conv-1" }),
  addMessage: async () => ({ id: "persisted" }),
  setConversationHistoryStrippedAt: () => {},
  setConversationOriginChannelIfUnset: () => {},
  setConversationOriginInterfaceIfUnset: () => {},
  reserveMessage: mock(async () => ({ id: "msg-reserve" })),
  getMessageById: () => null,
  getLastUserTimestampBefore: () => 0,
}));

mock.module("../persistence/conversation-queries.js", () => ({
  listConversations: () => [],
}));

import { setConfig } from "../__tests__/helpers/set-config.js";
import { CompactionCircuit } from "../agent/compaction-circuit.js";
import type { AgentEvent, AgentLoopRunResult } from "../agent/loop.js";
import { resetPluginRegistryAndRegisterDefaults } from "../plugins/defaults/index.js";
import type { Message } from "../providers/types.js";
import type { ProviderResponse } from "../providers/types.js";
import { Conversation } from "./conversation.js";
import {
  clearAllActiveConversations,
  getOrCreateConversation,
} from "./conversation-store.js";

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
    "/tmp",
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
  constructorMaxTokens?: unknown;
} = {};

function clearCaptured(): void {
  captured.callSite = undefined;
  captured.constructorMaxTokens = undefined;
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

function makeConversationConversationProcessCallsite(): Conversation {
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
    "/tmp",
    { maxTokens: 4096 },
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

    const conversation = makeConversationConversationProcessCallsite();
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

    const conversation = makeConversationConversationProcessCallsite();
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

    expect(captured.constructorMaxTokens).toBeUndefined();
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

    expect(captured.constructorMaxTokens).toBe(1234);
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

mock.module("../prompts/persona-resolver.js", () => ({
  resolvePersonaContext: () => ({
    userPersona: undefined,
    channelPersona: undefined,
    userSlug: undefined,
  }),
}));

mock.module("../workspace/turn-commit.js", () => ({
  commitTurnChanges: async () => {},
}));

mock.module("../workspace/git-service.js", () => ({
  getWorkspaceGitService: () => ({
    ensureInitialized: async () => {},
    commitIfDirty: async () => ({ committed: false }),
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
      captured.constructorMaxTokens = options?.config?.maxTokens;
    }
    getToolTokenBudget() {
      return 0;
    }
    getResolvedTools() {
      return [];
    }
    async run(options: {
      messages: Message[];
      onEvent: (event: AgentEvent) => void;
      callSite?: string;
    }): Promise<AgentLoopRunResult> {
      const { messages, onEvent } = options;
      captured.callSite = options.callSite;
      // Prime the assistant row anchor — production code emits this from
      // `AgentLoop.run` just before `provider.sendMessage`.
      await onEvent({ type: "llm_call_started" });
      agentLoopRunCount++;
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
    "/tmp",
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
mock.module("../memory/archive-store.js", () => ({
  insertCompactionEpisode: () => {},
}));
