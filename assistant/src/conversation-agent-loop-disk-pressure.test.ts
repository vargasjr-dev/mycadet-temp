import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

import { createMockProvider } from "./__tests__/helpers/mock-provider.js";
import { AgentLoop } from "./agent/loop.js";
import { DiskPressureStatus } from "./api/events/disk-pressure-status-changed.js";
import type { AssistantEvent } from "./api/index.js";
import { ContextWindowConfigSchema } from "./config/schemas/inference.js";
import type { Conversation } from "./daemon/conversation.js";
import { PermissionPrompter } from "./permissions/prompter.js";
import { ContextWindowManager } from "./plugins/defaults/compaction/window-manager.js";
import { ConversationGraphMemory } from "./plugins/defaults/memory/graph/conversation-graph-memory.js";

type Context = Conversation;

import { setConfig } from "./__tests__/helpers/set-config.js";

// Keep the turn-boundary commit wait short and skip second-pass retitling so
// the blocked-turn cleanup path stays fast and deterministic.
setConfig("workspaceGit", { turnCommitMaxWaitMs: 10 });
setConfig("conversations", { skipAutoRetitling: true });

const lockedDiskPressureStatus: DiskPressureStatus = {
  enabled: true,
  state: "critical",
  locked: true,
  acknowledged: true,
  overrideActive: false,
  effectivelyLocked: true,
  lockId: "disk-pressure-test",
  usagePercent: 98,
  thresholdPercent: 95,
  path: "/workspace",
  lastCheckedAt: "2026-05-05T00:00:00.000Z",
  blockedCapabilities: ["agent-turns", "background-work", "remote-ingress"],
  error: null,
};
const disabledDiskPressureStatus: DiskPressureStatus = {
  enabled: false,
  state: "disabled",
  locked: false,
  acknowledged: false,
  overrideActive: false,
  effectivelyLocked: false,
  lockId: null,
  usagePercent: null,
  thresholdPercent: 95,
  path: null,
  lastCheckedAt: null,
  blockedCapabilities: [],
  error: null,
};
let diskPressureStatus = lockedDiskPressureStatus;

mock.module("./daemon/disk-pressure-guard.js", () => ({
  getDiskPressureStatus: () => diskPressureStatus,
}));

mock.module("./persistence/conversation-crud.js", () => ({
  setConversationProcessingStartedAt: () => {},
  isConversationProcessing: () => false,
  getConversation: () => ({
    id: "conv-123",
    conversationType: "background",
    source: "memory",
  }),
  getLastUserTimestampBefore: () => 0,
  getMessageById: () => null,
  getConversationOriginChannel: () => null,
  getConversationOriginInterface: () => null,
  resolveOverrideProfile: () => null,
  provenanceFromTrustContext: () => ({}),
  setConversationHistoryStrippedAt: () => {},
  updateConversationContextWindow: () => {},
  updateConversationSlackContextWatermark: () => {},
  reserveMessage: mock(async () => ({ id: "msg-reserve" })),
}));

import { asConversation } from "./__tests__/helpers/mock-conversation.js";
import { runAgentLoopImpl } from "./daemon/conversation-agent-loop.js";
import {
  MessageQueue,
  type QueueDrainReason,
} from "./daemon/conversation-queue-manager.js";

function makeCtx(overrides: Partial<Context> = {}): Conversation {
  let processing = true;
  const graphMemory = new ConversationGraphMemory("test-conv");
  graphMemory.dispose();
  const provider: Context["provider"] = createMockProvider(
    [new Error("Unexpected provider call")],
    "mock-provider",
  ).provider;
  const ctx: Conversation = asConversation({
    conversationId: "conv-123",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    isProcessing: () => processing,
    setProcessing: (value: boolean) => {
      processing = value;
    },
    abortController: new AbortController(),
    currentRequestId: "req-123",
    agentLoop: Object.assign(
      new AgentLoop({
        provider,
        systemPrompt: "system prompt",
        conversationId: "test-conv",
      }),
      {
        run: async () => {
          throw new Error("agent loop should not run");
        },
        getToolTokenBudget: () => 0,
        getResolvedTools: () => [],
      } satisfies Partial<AgentLoop>,
    ),
    provider,
    systemPrompt: "system",
    contextWindowManager: Object.assign(
      new ContextWindowManager({
        provider,
        config: ContextWindowConfigSchema.parse({}),
      }),
      {
        updateConfig: () => {},
        shouldCompact: () => ({ needed: false, estimatedTokens: 0 }),
      } satisfies Partial<ContextWindowManager>,
    ),
    contextCompactedMessageCount: 0,
    contextCompactedAt: null,
    conversationType: "background",
    source: "memory",
    currentActiveSurfaceId: undefined,
    currentPage: undefined,
    surfaceState: new Map(),
    pendingSurfaceActions: new Map(),
    surfaceActionRequestIds: new Set<string>(),
    currentTurnSurfaces: [],
    workingDir: "/tmp",
    channelCapabilities: undefined,
    commandIntent: undefined,
    trustContext: undefined,
    allowedToolNames: undefined,
    preactivatedSkillIds: undefined,
    skillProjectionState: new Map(),
    skillProjectionCache: {},
    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    turnCount: 0,
    lastAssistantAttachments: [],
    lastAttachmentWarnings: [],
    hasNoClient: false,
    prompter: new PermissionPrompter(() => {}),
    queue: new MessageQueue(),
    markWorkspaceTopLevelDirty: () => {},
    emitActivityState: () => {},
    getQueueDepth: () => 0,
    hasQueuedMessages: () => false,
    drainQueue: async (_reason?: QueueDrainReason) => {},
    // Forwards to drainQueue so tests that spy the drain observe the agent
    // loop's post-turn kick through the guarded entry point.
    kickDrainQueue: async (
      reason: QueueDrainReason = "loop_complete",
      _origin?: string,
    ): Promise<void> => {
      await ctx.drainQueue(reason);
    },
    getTurnInterfaceContext: () => null,
    getTurnChannelContext: () => null,

    buildCurrentSystemPrompt: () => "system prompt",
    syncLoopSystemPrompt: () => {},
    modelOverride: undefined,
    graphMemory,
    ...overrides,
  });
  return ctx;
}

describe("runAgentLoopImpl disk pressure gate", () => {
  beforeEach(() => {
    diskPressureStatus = lockedDiskPressureStatus;
  });

  afterAll(() => {
    diskPressureStatus = disabledDiskPressureStatus;
  });

  test("blocks background turns inside the cleanup-safe finally path", async () => {
    const events: AssistantEvent[] = [];
    const activityStates: unknown[][] = [];
    const drainQueue = mock(async (_reason: unknown) => {});
    const onFirstModelCallPrepared = mock(() => {});
    const ctx = makeCtx({
      emitActivityState: (...args: unknown[]) => {
        activityStates.push(args);
      },
      drainQueue,
    });

    await runAgentLoopImpl(
      ctx,
      "background task",
      "msg-1",
      (event) => events.push(event),
      { onFirstModelCallPrepared },
    );

    expect(events.find((event) => event.type === "error")).toMatchObject({
      conversationId: "conv-123",
      requestId: "req-123",
      code: "DISK_SPACE_CRITICAL",
      category: "disk_pressure",
    });
    expect(activityStates).toContainEqual([
      "idle",
      "error_terminal",
      { anchor: "global", requestId: "req-123" },
    ]);
    expect(ctx.isProcessing()).toBe(false);
    expect(ctx.abortController).toBeNull();
    expect(ctx.currentRequestId).toBeUndefined();
    expect(drainQueue).toHaveBeenCalledWith("loop_complete");
    expect(onFirstModelCallPrepared).not.toHaveBeenCalled();
  });
});
