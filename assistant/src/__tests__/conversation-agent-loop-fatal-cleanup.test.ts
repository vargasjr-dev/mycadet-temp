/**
 * Regression test for ATL-1009: clear `processing_started_at` on fatal
 * agent-loop failure.
 *
 * The agent-loop `finally` block clears the conversation's processing flag
 * (`ctx.setProcessing(false)` → `processing_started_at = NULL`) first, before
 * any cleanup step that can throw (the turn-boundary commit, profiling). The
 * clear is the release that unwedges the conversation: if a later step threw
 * ahead of it, the row would stay "mid-turn" forever — the next send times out
 * with "did not respond in time" and queued messages never drain.
 *
 * These tests drive `runAgentLoopImpl` to a fatal failure (agent loop throws)
 * and assert the processing flag is cleared even when the turn-boundary commit
 * itself throws afterward.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

import { AgentLoop } from "../agent/loop.js";
import { DiskPressureStatus } from "../api/events/disk-pressure-status-changed.js";
import type { AssistantEvent } from "../api/index.js";
import { ContextWindowConfigSchema } from "../config/schemas/inference.js";
import type { Conversation } from "../daemon/conversation.js";
import { PermissionPrompter } from "../permissions/prompter.js";
import { ContextWindowManager } from "../plugins/defaults/compaction/window-manager.js";
import { ConversationGraphMemory } from "../plugins/defaults/memory/graph/conversation-graph-memory.js";
import { mockUnownedModeSessions } from "./helpers/mock-conversation.js";
import { createMockProvider } from "./helpers/mock-provider.js";
import { setConfig } from "./helpers/set-config.js";

// Short turn-boundary commit wait and no second-pass retitling keep the loop
// teardown fast and deterministic.
setConfig("workspaceGit", { turnCommitMaxWaitMs: 10 });
setConfig("conversations", { skipAutoRetitling: true });

// Disk pressure is disabled so the loop proceeds past the gate, marks the turn
// started, and runs the real `finally` (including the turn-boundary commit).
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

mock.module("../daemon/disk-pressure-guard.js", () => ({
  getDiskPressureStatus: () => disabledDiskPressureStatus,
}));

mock.module("../persistence/conversation-crud.js", () => ({
  setConversationProcessingStartedAt: () => {},
  isConversationProcessing: () => false,
  getConversation: () => ({
    id: "conv-fatal",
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
}));

import { runAgentLoopImpl } from "../daemon/conversation-agent-loop.js";
import {
  MessageQueue,
  type QueueDrainReason,
} from "../daemon/conversation-queue-manager.js";
import { asConversation } from "./helpers/mock-conversation.js";

function makeCtx(overrides: Partial<Context> = {}): Conversation {
  let processing = true;
  const graphMemory = new ConversationGraphMemory("test-conv");
  graphMemory.dispose();
  const provider: Context["provider"] = createMockProvider(
    [new Error("Unexpected provider call")],
    "mock-provider",
  ).provider;
  const ctx: Conversation = asConversation({
    conversationId: "conv-fatal",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    isProcessing: () => processing,
    setProcessing: (value: boolean) => {
      processing = value;
    },
    abortController: new AbortController(),
    currentRequestId: "req-fatal",
    agentLoop: Object.assign(
      new AgentLoop({
        provider,
        systemPrompt: "system prompt",
        conversationId: "conv-fatal",
      }),
      {
        // Simulate a fatal agent-loop failure (e.g. an unhandled runtime crash).
        run: async () => {
          throw new Error("fatal agent loop failure");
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
        resetOverflowRecovery: () => {},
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
    modeSessions: mockUnownedModeSessions(),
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

type Context = Conversation;

describe("runAgentLoopImpl fatal-failure cleanup (ATL-1009)", () => {
  beforeEach(() => {
    // no-op; each test builds its own ctx
  });

  afterAll(() => {
    // restore nothing — disk pressure stays disabled for this suite
  });

  test("clears the processing flag before the turn-boundary commit, so a commit that throws cannot latch it", async () => {
    const events: AssistantEvent[] = [];
    // The turn-boundary commit throwing inside the `finally` is precisely the
    // ATL-1007 failure mode. Because the flag is cleared first, the throw can
    // no longer leave `processing_started_at` latched.
    const commitTurnChanges = mock(() => {
      throw new Error("commit crashed (simulated Bun memoryUsage bug)");
    });
    const ctx = makeCtx({
      commitTurnChanges: commitTurnChanges,
    });

    // The commit throw still surfaces (it runs after the clear), but the flag
    // was already released.
    await expect(
      runAgentLoopImpl(ctx, "background task", "msg-fatal", (event) =>
        events.push(event),
      ),
    ).rejects.toThrow("commit crashed");

    // The commit was reached (turn was marked started before the loop threw).
    expect(commitTurnChanges).toHaveBeenCalled();
    // The processing flag was cleared despite the commit throwing — the
    // conversation is no longer wedged mid-turn.
    expect(ctx.isProcessing()).toBe(false);
    expect(ctx.abortController).toBeNull();
    // The user still saw a terminal error for the fatal failure.
    expect(events.some((event) => event.type === "error")).toBe(true);
  });

  test("clears the processing flag on a clean fatal failure (commit succeeds)", async () => {
    const events: AssistantEvent[] = [];
    const drainQueue = mock(async (_reason: unknown) => {});
    const commitTurnChanges = mock(async () => {});
    const ctx = makeCtx({
      drainQueue,
      commitTurnChanges: commitTurnChanges,
    });

    await runAgentLoopImpl(ctx, "background task", "msg-fatal-2", (event) =>
      events.push(event),
    );

    expect(ctx.isProcessing()).toBe(false);
    expect(ctx.abortController).toBeNull();
    expect(drainQueue).toHaveBeenCalledWith("loop_complete");
  });
});

// ---------------------------------------------------------------------------
// Turn-scoped view state
//
// The app the client has on screen rides in on a message's transport. Nothing
// tells the daemon when the user closes it, so leaving the value on the
// conversation would let a later turn with no fresh client transport (a
// scheduled wake, a background follow-up) assert the user is looking at an app
// they closed. This suite reuses the loop harness above because the clear
// lives in the loop's per-turn teardown.
// ---------------------------------------------------------------------------

describe("runAgentLoopImpl per-turn view state", () => {
  test("clears the reported visible app at turn end so a later turn cannot inherit it", async () => {
    const events: AssistantEvent[] = [];
    const ctx = makeCtx({
      visibleAppId: "app-on-screen",
      commitTurnChanges: mock(async () => {}),
    });

    await runAgentLoopImpl(ctx, "background task", "msg-visible-app", (event) =>
      events.push(event),
    );

    expect(ctx.visibleAppId).toBeUndefined();
    expect(ctx.currentTurnVisibleAppId).toBeUndefined();
  });
});
