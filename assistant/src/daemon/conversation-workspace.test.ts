import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { requireTextBlock } from "../__tests__/helpers/require-text-block.js";
import { CompactionCircuit } from "../agent/compaction-circuit.js";
import type { AgentEvent, AgentLoopRunResult } from "../agent/loop.js";
import { getConversationDirName } from "../persistence/conversation-directories.js";
import { resetPluginRegistryAndRegisterDefaults } from "../plugins/defaults/index.js";
import type { Message, ProviderResponse } from "../providers/types.js";
import { Conversation } from "./conversation.js";
import {
  clearConversations,
  findConversation,
  removeSubagentConversation,
  setConversation,
  setSubagentConversation,
} from "./conversation-registry.js";
import {
  refreshWorkspaceTopLevelContextIfNeeded,
  resolveWorkspaceTopLevelContext,
} from "./conversation-workspace.js";

let runCalls: Message[][] = [];
let agentLoopScript: (onEvent: (event: AgentEvent) => void) => void = () => {};
let scanCallCount = 0;

// ---------------------------------------------------------------------------
// Mocks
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
  getMessages: () => [],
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
  addMessage: () => ({ id: "msg-1" }),
  updateConversationUsage: () => {},
  updateConversationTitle: () => {},
  updateConversationContextWindow: () => {},
  deleteMessageById: () => ({ segmentIds: [], deletedSummaryIds: [] }),
  deleteLastExchange: () => 0,
  getMessageById: () => null,
  getLastUserTimestampBefore: () => 0,
  setLastNotifiedInferenceProfile: () => {},
  resolveOverrideProfile: () => undefined,
  updateMessageMetadata: () => {},
  reserveMessage: mock(async () => ({ id: "msg-reserve" })),
  updateMessageContent: mock(() => {}),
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

// Avoid real workspace-git initialization on /tmp — on CI runners,
// `git add -A` under /tmp hits permission errors on systemd-private dirs,
// which blocks the agent loop for long enough to trip the 5s test timeout
// on the first test case before the circuit breaker opens.
mock.module("../workspace/git-service.js", () => ({
  getWorkspaceGitService: () => ({
    ensureInitialized: async () => {},
  }),
}));

mock.module("../workspace/turn-commit.js", () => ({
  commitTurnChanges: async () => {},
}));

mock.module("../agent/loop.js", () => ({
  AgentLoop: class {
    compactionCircuit = new CompactionCircuit("test-conv");
    constructor() {}
    getToolTokenBudget() {
      return 0;
    }
    getResolvedTools() {
      return [];
    }
    getActiveModel() {
      return undefined;
    }
    async run(options: {
      messages: Message[];
      onEvent: (event: AgentEvent) => void;
    }): Promise<AgentLoopRunResult> {
      const { messages, onEvent } = options;
      // Prime the assistant row anchor — production code emits this from
      // `AgentLoop.run` just before `provider.sendMessage`.
      await onEvent({ type: "llm_call_started" });
      runCalls.push(messages);
      agentLoopScript(onEvent);
      onEvent({
        type: "usage",
        inputTokens: 10,
        outputTokens: 5,
        model: "mock",
        providerDurationMs: 10,
      });
      const assistantMessage: Message = {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
      };
      onEvent({ type: "message_complete", message: assistantMessage });
      return {
        history: [...messages, assistantMessage],
        exitReason: null,
        newMessages: [assistantMessage],
      };
    }
  },
}));

function makeConversation(workingDir = "/tmp"): Conversation {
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
    workingDir,
    { maxTokens: 4096 },
  );
}

const conversationDirName = getConversationDirName(
  "conv-1",
  Date.parse("2026-03-19T12:00:00.000Z"),
);
const conversationPath = `conversations/${conversationDirName}/`;
const conversationAttachmentsPath = `${conversationPath}attachments/`;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Conversation workspace cache state", () => {
  let conversation: Conversation;

  beforeEach(() => {
    conversation = makeConversation();
  });

  test("starts with dirty=true and null context", () => {
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(true);
    expect(conversation.getWorkspaceTopLevelContext()).toBeNull();
  });

  test("refreshWorkspaceTopLevelContextIfNeeded populates context and clears dirty", () => {
    refreshWorkspaceTopLevelContextIfNeeded(conversation);

    expect(conversation.isWorkspaceTopLevelDirty()).toBe(false);
    expect(conversation.getWorkspaceTopLevelContext()).not.toBeNull();
    expect(conversation.getWorkspaceTopLevelContext()!).toContain(
      "<workspace>",
    );
    expect(conversation.getWorkspaceTopLevelContext()!).toContain(
      "</workspace>",
    );
    expect(conversation.getWorkspaceTopLevelContext()!).toContain(
      `Current conversation attachments: ${conversationAttachmentsPath}`,
    );
  });

  test("refreshWorkspaceTopLevelContextIfNeeded no-ops when not dirty and cache exists", () => {
    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    const first = conversation.getWorkspaceTopLevelContext();

    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    const second = conversation.getWorkspaceTopLevelContext();

    // Same reference — no recomputation
    expect(first).toBe(second);
  });

  test("markWorkspaceTopLevelDirty sets dirty flag", () => {
    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(false);

    conversation.markWorkspaceTopLevelDirty();
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(true);
  });

  test("refresh after marking dirty produces fresh context", () => {
    refreshWorkspaceTopLevelContextIfNeeded(conversation);

    conversation.markWorkspaceTopLevelDirty();
    refreshWorkspaceTopLevelContextIfNeeded(conversation);

    expect(conversation.getWorkspaceTopLevelContext()).not.toBeNull();
    expect(conversation.getWorkspaceTopLevelContext()!).toContain(
      "<workspace>",
    );
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(false);
  });

  test("renders client-reported host env when set on the conversation", () => {
    conversation.hostHomeDir = "/Users/alice";
    conversation.hostUsername = "alice";
    refreshWorkspaceTopLevelContextIfNeeded(conversation);

    const block = conversation.getWorkspaceTopLevelContext();
    expect(block).not.toBeNull();
    expect(block!).toContain("Host home directory: /Users/alice");
    expect(block!).toContain("Host username: alice");
  });

  test("falls back to daemon os info when client host env is absent", async () => {
    const { homedir, userInfo } = await import("node:os");
    refreshWorkspaceTopLevelContextIfNeeded(conversation);

    const block = conversation.getWorkspaceTopLevelContext();
    expect(block).not.toBeNull();
    expect(block!).toContain(`Host home directory: ${homedir()}`);
    expect(block!).toContain(`Host username: ${userInfo().username}`);
  });

  test("re-renders with updated host env after marking dirty", () => {
    conversation.hostHomeDir = "/Users/alice";
    conversation.hostUsername = "alice";
    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    expect(conversation.getWorkspaceTopLevelContext()!).toContain(
      "Host home directory: /Users/alice",
    );

    conversation.hostHomeDir = "/Users/bob";
    conversation.hostUsername = "bob";
    conversation.markWorkspaceTopLevelDirty();
    refreshWorkspaceTopLevelContextIfNeeded(conversation);

    const block = conversation.getWorkspaceTopLevelContext();
    expect(block).not.toBeNull();
    expect(block!).toContain("Host home directory: /Users/bob");
    expect(block!).toContain("Host username: bob");
    expect(block!).not.toContain("Host home directory: /Users/alice");
    expect(block!).not.toContain("Host username: alice");
  });

  test("falls back to os info after clearing macOS host env (cross-interface reuse)", async () => {
    const { homedir, userInfo } = await import("node:os");

    // Simulate a macOS turn populating host env.
    conversation.hostHomeDir = "/Users/alice";
    conversation.hostUsername = "alice";
    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    expect(conversation.getWorkspaceTopLevelContext()!).toContain(
      "Host home directory: /Users/alice",
    );

    // Simulate a subsequent non-macOS turn (iOS, CLI, channel) on the same
    // conversation clearing the host env — without the clear, the stale
    // macOS paths would leak into the next render.
    conversation.hostHomeDir = undefined;
    conversation.hostUsername = undefined;
    conversation.markWorkspaceTopLevelDirty();
    refreshWorkspaceTopLevelContextIfNeeded(conversation);

    const block = conversation.getWorkspaceTopLevelContext();
    expect(block).not.toBeNull();
    expect(block!).toContain(`Host home directory: ${homedir()}`);
    expect(block!).toContain(`Host username: ${userInfo().username}`);
    expect(block!).not.toContain("Host home directory: /Users/alice");
    expect(block!).not.toContain("Host username: alice");
  });

  // -------------------------------------------------------------------------
  // applyHostEnvFromTransport — capability-gated setter
  // -------------------------------------------------------------------------

  test("applyHostEnvFromTransport populates fields for host-proxy transports", () => {
    conversation.applyHostEnvFromTransport({
      channelId: "cadet",
      interfaceId: "macos",
      hostHomeDir: "/Users/alice",
      hostUsername: "alice",
    });

    expect(conversation.hostHomeDir).toBe("/Users/alice");
    expect(conversation.hostUsername).toBe("alice");
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(true);

    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    const block = conversation.getWorkspaceTopLevelContext();
    expect(block!).toContain("Host home directory: /Users/alice");
    expect(block!).toContain("Host username: alice");
  });

  test("applyHostEnvFromTransport clears fields for non-host-proxy transports", () => {
    // Seed with a host-proxy turn.
    conversation.applyHostEnvFromTransport({
      channelId: "cadet",
      interfaceId: "macos",
      hostHomeDir: "/Users/alice",
      hostUsername: "alice",
    });
    expect(conversation.hostHomeDir).toBe("/Users/alice");

    // Apply a non-host-proxy transport — should clear the stored values so
    // the next render doesn't leak them from a cross-interface reuse.
    conversation.applyHostEnvFromTransport({
      channelId: "cadet",
      interfaceId: "ios",
    });

    expect(conversation.hostHomeDir).toBeUndefined();
    expect(conversation.hostUsername).toBeUndefined();
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(true);
  });

  test("applyHostEnvFromTransport clears fields for chrome-extension (browser-only)", () => {
    // chrome-extension supports only host_browser — the no-arg supportsHostProxy
    // returns false for it, so the gate treats it as a non-host-proxy transport
    // for the purposes of host env (no local filesystem to address).
    conversation.applyHostEnvFromTransport({
      channelId: "cadet",
      interfaceId: "macos",
      hostHomeDir: "/Users/alice",
      hostUsername: "alice",
    });

    conversation.applyHostEnvFromTransport({
      channelId: "cadet",
      interfaceId: "chrome-extension",
    });

    expect(conversation.hostHomeDir).toBeUndefined();
    expect(conversation.hostUsername).toBeUndefined();
  });

  test("applyHostEnvFromTransport handles transport with no interfaceId", () => {
    // Seed and then apply a transport without an interfaceId (legacy/channel
    // paths may omit it). The gate should clear any stored host env.
    conversation.applyHostEnvFromTransport({
      channelId: "cadet",
      interfaceId: "macos",
      hostHomeDir: "/Users/alice",
      hostUsername: "alice",
    });

    conversation.applyHostEnvFromTransport({
      channelId: "cadet",
    });

    expect(conversation.hostHomeDir).toBeUndefined();
    expect(conversation.hostUsername).toBeUndefined();
  });

  test("applyHostEnvFromTransport does not mark dirty when values are unchanged", () => {
    conversation.applyHostEnvFromTransport({
      channelId: "cadet",
      interfaceId: "macos",
      hostHomeDir: "/Users/alice",
      hostUsername: "alice",
    });
    // Render once so the dirty flag clears.
    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(false);

    // Re-apply the same values — dirty flag should remain false so we don't
    // thrash the cached workspace block on every message.
    conversation.applyHostEnvFromTransport({
      channelId: "cadet",
      interfaceId: "macos",
      hostHomeDir: "/Users/alice",
      hostUsername: "alice",
    });
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(false);
  });

  test("applyHostEnvFromTransport marks dirty when macOS values change", () => {
    conversation.applyHostEnvFromTransport({
      channelId: "cadet",
      interfaceId: "macos",
      hostHomeDir: "/Users/alice",
      hostUsername: "alice",
    });
    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(false);

    // New values — should mark dirty so the next render picks them up.
    conversation.applyHostEnvFromTransport({
      channelId: "cadet",
      interfaceId: "macos",
      hostHomeDir: "/Users/bob",
      hostUsername: "bob",
    });
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(true);
  });

  test("workspace hints follow the resolved legacy directory when canonical is absent", () => {
    const workspaceRoot = mkdtempSync(
      join(tmpdir(), "conversation-workspace-cache-state-"),
    );
    const legacyDirName = `conv-1_2026-03-19T12-00-00.000Z`;
    mkdirSync(join(workspaceRoot, "conversations", legacyDirName), {
      recursive: true,
    });

    try {
      const tempConversation = makeConversation(workspaceRoot);
      refreshWorkspaceTopLevelContextIfNeeded(tempConversation);

      expect(tempConversation.getWorkspaceTopLevelContext()!).toContain(
        `Current conversation attachments: conversations/${legacyDirName}/attachments/`,
      );
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});

const scanner = await import("../workspace/top-level-scanner.js");
function stubWorkspaceScan() {
  return spyOn(scanner, "scanTopLevelDirectories").mockImplementation(
    (rootPath) => {
      scanCallCount++;
      return {
        rootPath,
        directories: ["src", "tests", "docs"],
        files: ["README.md", "package.json"],
        truncated: false,
      };
    },
  );
}

function makeRegisteredConversation(): Conversation {
  const conversation = makeConversation();
  // Mirror production: top-level conversations are registered in the store, so
  // the workspace injector can resolve them by id via the conversation registry.
  setConversation(conversation.conversationId, conversation);
  return conversation;
}

function messageText(message: Message): string {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Conversation workspace injection", () => {
  afterEach(() => mock.restore());
  beforeEach(() => {
    runCalls = [];
    agentLoopScript = () => {};
    scanCallCount = 0;
    stubWorkspaceScan();
    clearConversations();
    resetPluginRegistryAndRegisterDefaults();
  });

  test("runtime messages include workspace top-level context", async () => {
    const conversation = makeRegisteredConversation();
    await conversation.loadFromDb();

    await conversation.processMessage({ content: "Hello", attachments: [] });

    expect(runCalls).toHaveLength(1);
    const runtimeUser = runCalls[0][runCalls[0].length - 1];
    expect(runtimeUser.role).toBe("user");
    const text = messageText(runtimeUser);
    expect(text).toContain("<workspace>");
    expect(text).toContain("</workspace>");
  });

  test("workspace context includes root path and directories", async () => {
    const conversation = makeRegisteredConversation();
    await conversation.loadFromDb();

    await conversation.processMessage({ content: "Hello", attachments: [] });

    expect(runCalls).toHaveLength(1);
    const runtimeUser = runCalls[0][runCalls[0].length - 1];
    const text = messageText(runtimeUser);
    expect(text).toContain("Root: /tmp");
    expect(text).toContain("Directories: src, tests, docs");
    expect(text).toContain("Files: README.md, package.json");
  });

  test("workspace context is prepended before user text", async () => {
    const conversation = makeRegisteredConversation();
    await conversation.loadFromDb();

    await conversation.processMessage({ content: "Hello", attachments: [] });

    expect(runCalls).toHaveLength(1);
    const runtimeUser = runCalls[0][runCalls[0].length - 1];
    const firstBlock = runtimeUser.content[0];
    expect(firstBlock.type).toBe("text");
    const firstText = requireTextBlock(firstBlock).text;
    expect(firstText).toContain("<workspace>");
  });

  test("workspace context persists in history (not stripped between turns)", async () => {
    const conversation = makeRegisteredConversation();
    await conversation.loadFromDb();

    await conversation.processMessage({ content: "Hello", attachments: [] });

    // Workspace blocks use <workspace> tag which is intentionally NOT stripped.
    const persistedMessages = conversation.getMessages();
    const userMsg = persistedMessages.find((m) => m.role === "user");
    expect(userMsg).toBeDefined();
    const text = messageText(userMsg!);
    expect(text).toContain("<workspace>");
  });

  test("second message does NOT include workspace block", async () => {
    const conversation = makeRegisteredConversation();
    await conversation.loadFromDb();

    // First message — workspace is injected
    await conversation.processMessage({ content: "Hello", attachments: [] });
    expect(runCalls).toHaveLength(1);
    const firstCallUser = runCalls[0][runCalls[0].length - 1];
    const firstText = messageText(firstCallUser);
    expect(firstText).toContain("<workspace>");

    // Second message — workspace is NOT injected (not first message, no compaction)
    await conversation.processMessage({
      content: "Follow up",
      attachments: [],
    });
    expect(runCalls).toHaveLength(2);
    const secondCallUser = runCalls[1][runCalls[1].length - 1];
    const secondText = messageText(secondCallUser);
    expect(secondText).not.toContain("<workspace>");
  });
});

describe("Conversation workspace injection — subagents", () => {
  afterEach(() => mock.restore());
  beforeEach(() => {
    scanCallCount = 0;
    stubWorkspaceScan();
    clearConversations();
    resetPluginRegistryAndRegisterDefaults();
  });

  test("workspace context resolves for subagent conversations not in the store", () => {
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
    const subagentId = "subagent-conv-1";
    const conversation = new Conversation(
      subagentId,
      provider,
      "system prompt",
      () => {},
      "/tmp",
      { maxTokens: 4096 },
    );
    setSubagentConversation(subagentId, conversation);

    try {
      // Subagents live only in the manager's index, never in the
      // eviction-managed store, so the store lookup must not see them.
      expect(findConversation(subagentId)).toBeUndefined();

      // The per-conversation workspace lookup still resolves them, so subagent
      // turns retain workspace grounding.
      const context = resolveWorkspaceTopLevelContext(subagentId);
      expect(context).not.toBeNull();
      expect(context).toContain("Root: /tmp");
    } finally {
      removeSubagentConversation(subagentId, conversation);
    }
  });
});

describe("Conversation workspace dirty-refresh E2E", () => {
  afterEach(() => mock.restore());
  beforeEach(() => {
    runCalls = [];
    agentLoopScript = () => {};
    scanCallCount = 0;
    stubWorkspaceScan();
    clearConversations();
    resetPluginRegistryAndRegisterDefaults();
  });

  test("first turn computes snapshot", async () => {
    const conversation = makeRegisteredConversation();
    await conversation.loadFromDb();

    await conversation.processMessage({ content: "Hello", attachments: [] });

    expect(scanCallCount).toBe(1);
    const text = messageText(runCalls[0][runCalls[0].length - 1]);
    expect(text).toContain("src, tests, docs");
  });

  test("second turn without mutation reuses cache", async () => {
    const conversation = makeRegisteredConversation();
    await conversation.loadFromDb();

    await conversation.processMessage({ content: "Hello", attachments: [] });
    const afterFirst = scanCallCount;

    await conversation.processMessage({ content: "Again", attachments: [] });

    // Scanner should NOT have been called again
    expect(scanCallCount).toBe(afterFirst);
  });

  test("successful file_edit causes refresh next turn", async () => {
    const conversation = makeRegisteredConversation();
    await conversation.loadFromDb();

    await conversation.processMessage({ content: "Hello", attachments: [] });
    const afterFirst = scanCallCount;

    // Simulate a turn where the agent uses file_edit
    agentLoopScript = (onEvent) => {
      onEvent({ type: "tool_use", id: "tu-1", name: "file_edit", input: {} });
      onEvent({
        type: "tool_result",
        toolUseId: "tu-1",
        content: "done",
        isError: false,
      });
    };
    await conversation.processMessage({
      content: "Edit a file",
      attachments: [],
    });

    // No rescan should happen during the mutation turn itself
    const afterMutation = scanCallCount;
    expect(afterMutation).toBe(afterFirst);

    // Next turn should trigger exactly one fresh scan
    agentLoopScript = () => {};
    await conversation.processMessage({
      content: "What happened?",
      attachments: [],
    });

    expect(scanCallCount).toBe(afterMutation + 1);
  });

  test("successful bash causes refresh next turn", async () => {
    const conversation = makeRegisteredConversation();
    await conversation.loadFromDb();

    await conversation.processMessage({ content: "Hello", attachments: [] });
    const afterFirst = scanCallCount;

    agentLoopScript = (onEvent) => {
      onEvent({ type: "tool_use", id: "tu-2", name: "bash", input: {} });
      onEvent({
        type: "tool_result",
        toolUseId: "tu-2",
        content: "ok",
        isError: false,
      });
    };
    await conversation.processMessage({
      content: "Run a command",
      attachments: [],
    });

    // No rescan should happen during the mutation turn itself
    const afterMutation = scanCallCount;
    expect(afterMutation).toBe(afterFirst);

    // Next turn should trigger exactly one fresh scan
    agentLoopScript = () => {};
    await conversation.processMessage({
      content: "What now?",
      attachments: [],
    });

    expect(scanCallCount).toBe(afterMutation + 1);
  });

  test("failed tool results do not trigger refresh", async () => {
    const conversation = makeRegisteredConversation();
    await conversation.loadFromDb();

    await conversation.processMessage({ content: "Hello", attachments: [] });
    const afterFirst = scanCallCount;

    agentLoopScript = (onEvent) => {
      onEvent({ type: "tool_use", id: "tu-3", name: "file_edit", input: {} });
      onEvent({
        type: "tool_result",
        toolUseId: "tu-3",
        content: "error",
        isError: true,
      });
    };
    await conversation.processMessage({
      content: "Try editing",
      attachments: [],
    });

    agentLoopScript = () => {};
    await conversation.processMessage({
      content: "What happened?",
      attachments: [],
    });

    // Scanner should NOT have been re-called since the tool failed
    expect(scanCallCount).toBe(afterFirst);
  });
});

describe("Conversation workspace dirty on file mutations", () => {
  beforeEach(() => {
    clearConversations();
    agentLoopScript = () => {};
  });

  test("successful file_write marks workspace dirty", async () => {
    const conversation = makeConversation();
    await conversation.loadFromDb();

    // Prime the cache so dirty=false
    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(false);

    agentLoopScript = (onEvent) => {
      onEvent({
        type: "tool_use",
        id: "tu_1",
        name: "file_write",
        input: { path: "/tmp/a.txt", content: "hi" },
      });
      onEvent({
        type: "tool_result",
        toolUseId: "tu_1",
        content: "Written",
        isError: false,
      });
    };

    await conversation.processMessage({
      content: "Write a file",
      attachments: [],
    });
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(true);
  });

  test("successful file_edit marks workspace dirty", async () => {
    const conversation = makeConversation();
    await conversation.loadFromDb();

    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(false);

    agentLoopScript = (onEvent) => {
      onEvent({
        type: "tool_use",
        id: "tu_2",
        name: "file_edit",
        input: { path: "/tmp/a.txt", old_str: "a", new_str: "b" },
      });
      onEvent({
        type: "tool_result",
        toolUseId: "tu_2",
        content: "Edited",
        isError: false,
      });
    };

    await conversation.processMessage({
      content: "Edit a file",
      attachments: [],
    });
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(true);
  });

  test("file_write with isError still marks workspace dirty (secret-detection block)", async () => {
    // ToolExecutor can physically write the file and then flip isError=true
    // in secret-detection block mode — the filesystem has changed.
    const conversation = makeConversation();
    await conversation.loadFromDb();

    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(false);

    agentLoopScript = (onEvent) => {
      onEvent({
        type: "tool_use",
        id: "tu_3",
        name: "file_write",
        input: { path: "/tmp/a.txt", content: "hi" },
      });
      onEvent({
        type: "tool_result",
        toolUseId: "tu_3",
        content: "Blocked: secret detected",
        isError: true,
      });
    };

    await conversation.processMessage({
      content: "Write a file",
      attachments: [],
    });
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(true);
  });

  test("successful bash marks workspace dirty", async () => {
    const conversation = makeConversation();
    await conversation.loadFromDb();

    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(false);

    agentLoopScript = (onEvent) => {
      onEvent({
        type: "tool_use",
        id: "tu_5",
        name: "bash",
        input: { command: "mkdir /tmp/new-dir" },
      });
      onEvent({
        type: "tool_result",
        toolUseId: "tu_5",
        content: "",
        isError: false,
      });
    };

    await conversation.processMessage({
      content: "Run a command",
      attachments: [],
    });
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(true);
  });

  test("failed bash still marks workspace dirty (commands can mutate before failing)", async () => {
    const conversation = makeConversation();
    await conversation.loadFromDb();

    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(false);

    agentLoopScript = (onEvent) => {
      onEvent({
        type: "tool_use",
        id: "tu_6",
        name: "bash",
        input: { command: "false" },
      });
      onEvent({
        type: "tool_result",
        toolUseId: "tu_6",
        content: "exit code 1",
        isError: true,
      });
    };

    await conversation.processMessage({
      content: "Run a command",
      attachments: [],
    });
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(true);
  });

  test("non-mutation tools do NOT mark workspace dirty", async () => {
    const conversation = makeConversation();
    await conversation.loadFromDb();

    refreshWorkspaceTopLevelContextIfNeeded(conversation);
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(false);

    agentLoopScript = (onEvent) => {
      onEvent({
        type: "tool_use",
        id: "tu_4",
        name: "file_read",
        input: { path: "/tmp/a.txt" },
      });
      onEvent({
        type: "tool_result",
        toolUseId: "tu_4",
        content: "file contents",
        isError: false,
      });
    };

    await conversation.processMessage({
      content: "Read a file",
      attachments: [],
    });
    expect(conversation.isWorkspaceTopLevelDirty()).toBe(false);
  });
});
