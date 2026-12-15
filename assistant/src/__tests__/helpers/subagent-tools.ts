import { readFileSync } from "node:fs";
import { join } from "node:path";

import { getDb } from "../../persistence/db-connection.js";
import { migrateCreateSubagentsTable } from "../../persistence/migrations/311-create-subagents-table.js";
import { migrateAddSubagentParentToolUseId } from "../../persistence/migrations/356-add-subagent-parent-tool-use-id.js";
import { migrateAddSubagentBudgetStopReason } from "../../persistence/migrations/377-add-subagent-budget-stop-reason.js";
import {
  type SubagentRecord,
  upsertSubagentRecord,
} from "../../persistence/subagent-store.js";
import { getSubagentManager, SubagentManager } from "../../subagent/manager.js";
import { type SubagentState } from "../../subagent/types.js";
import { asConversation } from "./mock-conversation.js";

// The tools fall back to the durable table for a subagent the manager does not
// hold, so every executor here reaches it. Idempotent; the table may already
// exist from a prior run.
migrateCreateSubagentsTable();
migrateAddSubagentParentToolUseId(getDb());
migrateAddSubagentBudgetStopReason(getDb());

// Load tool definitions from the bundled skill TOOLS.json
const toolsJson = JSON.parse(
  readFileSync(
    join(
      import.meta.dirname,
      "../../config/bundled-skills/subagent/TOOLS.json",
    ),
    "utf-8",
  ),
);
export const findTool = (name: string) =>
  toolsJson.tools.find((t: { name: string }) => t.name === name);

const testDrainStates = new WeakMap<object, QueuedTurnDrainState>();

/**
 * Inject a fake subagent into the singleton manager so tool executors
 * can find it.
 *
 * `rehydrated` is a manager-entry property rather than a state field, so it is
 * passed alongside the state overrides and applied to the entry.
 */
export function injectSubagent(
  manager: SubagentManager,
  subagentId: string,
  parentConversationId: string,
  status: SubagentState["status"] = "running",
  overrides: Partial<SubagentState> & { rehydrated?: boolean } = {},
): SubagentState {
  const { rehydrated, ...stateOverrides } = overrides;
  const state: SubagentState = {
    config: {
      id: subagentId,
      parentConversationId,
      label: "Test",
      objective: "test",
    },
    status,
    conversationId: `conv-${subagentId}`,
    isFork: false,
    createdAt: Date.now(),
    usage: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    ...stateOverrides,
  };
  const drain: QueuedTurnDrainState = { processing: false, queueDepth: 0 };
  const fakeConversation = asConversation({
    abort: () => {},
    dispose: () => {},
    messages: [],
    sendToClient: () => {},
    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    enqueueMessage: () => ({ queued: false, requestId: "test-request" }),
    persistUserMessage: async () => ({ id: "msg-1", deduplicated: false }),
    runAgentLoop: async () => {},
    // The live counters a retained conversation keeps, seeded to agree with
    // any injected `stats`: in production that field is only ever a reading of
    // THIS conversation's counters, and readers re-read them while the
    // conversation is around.
    subagentToolStats: {
      calls: state.stats?.calls ?? 0,
      succeeded: state.stats?.succeeded ?? 0,
      filesWritten: new Set(
        Array.from(
          { length: state.stats?.filesWritten ?? 0 },
          (_unused, i) => `/written-${i}.ts`,
        ),
      ),
    },
    // Drain state, as the queued-turn settle wait observes it. Idle here, so
    // an injected subagent reads as having nothing left to run; a test that
    // wants a follow-up turn in flight drives it through `queuedFollowUpTurn`.
    isProcessing(): boolean {
      return drain.processing;
    },
    hasQueuedMessages(): boolean {
      return drain.queueDepth > 0;
    },
    async waitForIdle({ timeoutMs }: { timeoutMs: number }): Promise<boolean> {
      // Resolve in slices rather than sitting on the caller's whole budget, so
      // the settle loop re-observes and a turn a test ends on a timer is
      // picked up promptly.
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(timeoutMs, 5)),
      );
      return !drain.processing;
    },
  });
  testDrainStates.set(fakeConversation, drain);
  // A rehydrated entry is metadata rebuilt from the durable row, so it never
  // has a live conversation behind it.
  manager["subagents"].set(subagentId, {
    conversation: rehydrated ? null : fakeConversation,
    state,
    parentSendToClient: () => {},
    ...(rehydrated ? { rehydrated: true } : {}),
  });
  if (!manager["parentToChildren"].has(parentConversationId)) {
    manager["parentToChildren"].set(parentConversationId, new Set());
  }
  manager["parentToChildren"].get(parentConversationId)!.add(subagentId);

  // Populate label index so label-based lookups work in tests.
  const label = state.config.label;
  manager["labelIndex"].set(
    `${parentConversationId}:${label.toLowerCase().trim()}`,
    subagentId,
  );

  return state;
}

/**
 * The live tool-call counters behind an injected subagent's fake conversation,
 * so a test can move them the way a queued follow-up turn does after the run's
 * own harvest.
 */
export function liveToolStats(
  manager: SubagentManager,
  subagentId: string,
): { calls: number; succeeded: number; filesWritten: Set<string> } {
  return manager["subagents"].get(subagentId)!.conversation!.subagentToolStats;
}

/** The drain state a test drives to stand in for a queued follow-up turn. */
interface QueuedTurnDrainState {
  /** Messages waiting in the child's queue. */
  queueDepth: number;
  /** Whether the child is mid-turn. */
  processing: boolean;
}

/**
 * Put an injected subagent into the window that opens when guidance is queued
 * during its run: the subagent is terminal because its own run returned, but
 * the queued turn is still ahead of it on a conversation the manager retains.
 *
 * Returns the drain state so the test can move the turn through it. Queued and
 * not yet dispatched to start with, which is where the drain sits at the
 * moment the parent is told to read.
 */
export function queuedFollowUpTurn(
  manager: SubagentManager,
  subagentId: string,
): QueuedTurnDrainState {
  const managed = manager["subagents"].get(subagentId)!;
  managed.hadEnqueuedMessages = true;
  const drain = managed.conversation
    ? testDrainStates.get(managed.conversation)
    : undefined;
  if (!drain) {
    throw new Error("Expected a subagent conversation with a test drain state");
  }
  drain.queueDepth = 1;
  return drain;
}

export function makeContext(
  conversationId: string,
  extras: Record<string, unknown> = {},
) {
  return {
    workingDir: "/tmp",
    conversationId,
    trustClass: "guardian" as const,
    ...extras,
  } satisfies import("../../tools/types.js").ToolContext;
}

// ── Durable fallback past the rehydration bound ─────────────────────

/** Mirrors `MAX_REHYDRATED_TERMINAL_RECORDS` in `subagent/manager.ts`. */
export const REHYDRATION_CAP = 200;

export const beyondCapParent = "beyond-cap-parent";
export const beyondCapOtherParent = "beyond-cap-other-parent";
export const reusedLabel = "Reused beyond cap";

export function terminalRecord(over: Partial<SubagentRecord>): SubagentRecord {
  return {
    id: "seed",
    parentConversationId: beyondCapParent,
    conversationId: "conv-seed",
    label: "seed",
    objective: "seeded objective",
    role: "builder",
    isFork: false,
    sendResultToUser: true,
    parentToolUseId: null,
    status: "completed",
    error: null,
    createdAt: 1,
    startedAt: 2,
    completedAt: 3,
    inputTokens: 11,
    outputTokens: 22,
    estimatedCost: 0.33,
    ...over,
  };
}

export function seedBeyondCap() {
  // Two runs reused one label, both older than a full cap's worth of finished
  // subagents, so the rehydration leaves them out of memory entirely.
  upsertSubagentRecord(
    terminalRecord({
      id: "reused-cap-old",
      conversationId: "conv-reused-cap-old",
      label: reusedLabel,
      createdAt: 1_000,
      completedAt: 2_000,
    }),
  );
  upsertSubagentRecord(
    terminalRecord({
      id: "reused-cap-new",
      conversationId: "conv-reused-cap-new",
      label: reusedLabel,
      createdAt: 3_000,
      completedAt: 4_000,
    }),
  );
  for (let i = 0; i < REHYDRATION_CAP; i++) {
    upsertSubagentRecord(
      terminalRecord({
        id: `cap-filler-${i}`,
        conversationId: `conv-cap-filler-${i}`,
        label: `cap filler ${i}`,
        createdAt: 10_000 + i,
        completedAt: 20_000 + i,
      }),
    );
  }

  const manager = getSubagentManager();
  manager.rehydrateFromDb();

  return manager;
}
