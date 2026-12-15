import assert from "node:assert/strict";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { z } from "zod";

import { mockAuthContext } from "../__tests__/helpers/mock-actor-context.js";
import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import type { AssistantEvent } from "../api/index.js";
import type { Conversation } from "../daemon/conversation.js";
import {
  clearConversations,
  setConversation,
} from "../daemon/conversation-registry.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import { getDb } from "../persistence/db-connection.js";
import { migrateCreateSubagentsTable } from "../persistence/migrations/311-create-subagents-table.js";
import { migrateAddSubagentParentToolUseId } from "../persistence/migrations/356-add-subagent-parent-tool-use-id.js";
import { migrateAddSubagentBudgetStopReason } from "../persistence/migrations/377-add-subagent-budget-stop-reason.js";
import { resetTestTables } from "../persistence/raw-query.js";
import {
  getSubagentRecordById,
  getSubagentRecordByLabel,
  loadAllSubagentRecords,
  type SubagentRecord,
  upsertSubagentRecord,
} from "../persistence/subagent-store.js";
import { CallSiteRoutingProvider } from "../providers/call-site-routing.js";
import { getProvider as getProviderImport } from "../providers/registry.js";
import type { Message } from "../providers/types.js";
import { setBroadcastOverrideForTesting } from "../runtime/assistant-event-hub.js";
import { executeSubagentSpawn } from "../tools/subagent/spawn.js";
import type { ToolContext } from "../tools/types.js";
import {
  buildSubagentSystemPrompt,
  buildSubagentTerminalMessage,
  getSubagentManager,
  mergeSkillIds,
  SubagentAbortedError,
  SubagentManager,
  SubagentSpawnCancelledError,
  subagentStateFromRecord,
} from "./manager.js";
import type { SubagentConfig, SubagentRole, SubagentState } from "./types.js";
import {
  normalizeSubagentLabel,
  settleUnsupervisedStatus,
  SUBAGENT_ROLE_REGISTRY,
} from "./types.js";

/**
 * Captured messages from injectMessageIntoParent → findConversation → enqueueMessage.
 * Only notification tests register a parent in the conversation registry.
 */
const capturedNotifications: {
  parentConversationId: string;
  message: string;
  cronRunId?: string | null;
}[] = [];

setBroadcastOverrideForTesting(() => {});
afterEach(clearConversations);
afterAll(() => setBroadcastOverrideForTesting());

function registerNotificationParent(): void {
  capturedNotifications.length = 0;
  const id = "parent-sess-1";
  setConversation(
    id,
    asConversation({
      conversationId: id,
      isStale: () => false,
      hasInFlightWork: () => false,
      enqueueMessage: (options) => {
        capturedNotifications.push({
          parentConversationId: id,
          message: options.content,
          cronRunId: options.cronRunId,
        });
        return { queued: true, requestId: "test-request" };
      },
      kickDrainQueue: async () => {},
    }),
  );
}

describe("SubagentManager abort notification", () => {
  test("abort notifies parent with do-not-respawn message", () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const clientMessages: AssistantEvent[] = [];
    const sendToClient = (msg: AssistantEvent) => clientMessages.push(msg);

    const result = manager.abort(subagentId, sendToClient);

    expect(result).toBe(true);
    expect(state.status).toBe("aborted");
    expect(capturedNotifications).toHaveLength(1);
    expect(capturedNotifications[0].message).toContain("explicitly aborted");
    expect(capturedNotifications[0].message).toContain("Do NOT re-spawn");
  });

  test("abort notification goes to parent conversation via findConversation", () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId); // parentConversationId = 'parent-sess-1'

    // The parent's stored sender (set at spawn time).
    const parentSender = () => {};
    injectFakeSubagent(manager, subagentId, state, parentSender);

    // A different sender (simulating abort from a different thread's socket).
    const abortingSender: (msg: AssistantEvent) => void = (
      _msg: AssistantEvent,
    ) => {};

    manager.abort(subagentId, abortingSender);

    // Notification should be routed to the parent conversation via findConversation.
    expect(capturedNotifications).toHaveLength(1);
    expect(capturedNotifications[0].parentConversationId).toBe("parent-sess-1");
  });

  test("abort sends subagent_status_changed to client", () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";

    const clientMessages: AssistantEvent[] = [];
    const sendToClient = (msg: AssistantEvent) => clientMessages.push(msg);

    // Pass the sender as parentSendToClient so the stored sender receives the status update.
    injectFakeSubagent(
      manager,
      subagentId,
      makeState(subagentId),
      sendToClient,
    );

    manager.abort(subagentId, sendToClient);

    const statusMsg = clientMessages.find(
      (m): m is Extract<AssistantEvent, { type: "subagent_status_changed" }> =>
        m.type === "subagent_status_changed",
    );
    expect(statusMsg).toBeDefined();
    expect(statusMsg!.subagentId).toBe(subagentId);
    expect(statusMsg!.status).toBe("aborted");
  });

  test("reannounce sends each child's current status through the stored sender", () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";

    const clientMessages: AssistantEvent[] = [];
    const sendToClient = (msg: AssistantEvent) => clientMessages.push(msg);
    injectFakeSubagent(
      manager,
      subagentId,
      makeState(subagentId),
      sendToClient,
    );

    manager.reannounceChildStatuses("parent-sess-1");

    const statusMsg = clientMessages.find(
      (m): m is Extract<AssistantEvent, { type: "subagent_status_changed" }> =>
        m.type === "subagent_status_changed",
    );
    expect(statusMsg).toBeDefined();
    expect(statusMsg!.subagentId).toBe(subagentId);
    expect(statusMsg!.status).toBe("running");
  });

  test("abort returns false for unknown subagent", () => {
    const manager = new SubagentManager();
    const result = manager.abort("nonexistent");
    expect(result).toBe(false);
  });

  test("abort returns false for already-terminal subagent", () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    injectFakeSubagent(
      manager,
      subagentId,
      makeState(subagentId, { status: "completed" }),
    );

    const result = manager.abort(subagentId, () => {});
    expect(result).toBe(false);
  });

  test("abort without sendToClient sets status but does not notify", () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const result = manager.abort(subagentId);

    expect(result).toBe(true);
    expect(state.status).toBe("aborted");
    // Without parentSendToClient, abort skips both the status update and notification.
    expect(capturedNotifications).toHaveLength(0);
  });

  test("abort rejects when callerConversationId does not match parent", () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId); // parentConversationId = 'parent-sess-1'
    injectFakeSubagent(manager, subagentId, state);

    const result = manager.abort(subagentId, () => {}, "different-session");

    expect(result).toBe(false);
    expect(state.status).toBe("running"); // unchanged
  });

  test("abort succeeds when callerConversationId matches parent", () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const result = manager.abort(subagentId, () => {}, "parent-sess-1");

    expect(result).toBe(true);
    expect(state.status).toBe("aborted");
  });

  test("abort succeeds without callerConversationId (no ownership check)", () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    // No callerConversationId — internal calls (eviction, abortAllForParent) skip ownership check
    const result = manager.abort(subagentId, () => {});

    expect(result).toBe(true);
    expect(state.status).toBe("aborted");
  });

  test("abort with suppressNotification skips parent notification", () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const result = manager.abort(subagentId, () => {}, undefined, {
      suppressNotification: true,
    });

    expect(result).toBe(true);
    expect(state.status).toBe("aborted");
    expect(capturedNotifications).toHaveLength(0);
  });
});

describe("SubagentManager notifyParent (via runSubagent)", () => {
  test("completed subagent notifies parent to use subagent_read", async () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    // Patch the fake conversation to simulate a successful agent loop.
    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {};

    await manager["runSubagent"](subagentId, "Do something");

    expect(state.status).toBe("completed");
    expect(state.usage).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      estimatedCost: 0.005,
    });
    expect(capturedNotifications).toHaveLength(1);
    expect(capturedNotifications[0].parentConversationId).toBe("parent-sess-1");
    expect(capturedNotifications[0].message).toContain(
      '[Subagent "Test subagent" completed]',
    );
    expect(capturedNotifications[0].message).toContain("subagent_read");

    manager["stopSweep"]();
  });

  test("a scheduled child's terminal notification carries the firing's run id", async () => {
    // The continuation this notification starts is the firing's work too, so
    // its LLM spend belongs on the same `cron_run_id`. Without it the row is
    // written with a null run id and the schedule's cost is undercounted.
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-cron";
    const state = makeState(subagentId);
    state.config.cronRunId = "cron-run-42";
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {};

    await manager["runSubagent"](subagentId, "Do something");

    expect(capturedNotifications).toHaveLength(1);
    expect(capturedNotifications[0].cronRunId).toBe("cron-run-42");

    manager["stopSweep"]();
  });

  test("an unscheduled child's notification carries no run id", async () => {
    // The guard must not invent an attribution for turns no firing produced.
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-no-cron";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {};

    await manager["runSubagent"](subagentId, "Do something");

    expect(capturedNotifications).toHaveLength(1);
    expect(capturedNotifications[0].cronRunId).toBeUndefined();

    manager["stopSweep"]();
  });

  test("failed subagent notifies parent with error and asks user before retry", async () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    // Patch the fake conversation to simulate a failure.
    const managed = manager["subagents"].get(subagentId)!;

    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {
      throw new Error("API rate limit exceeded");
    };

    await manager["runSubagent"](subagentId, "Do something");

    expect(state.status).toBe("failed");
    expect(state.error).toBe("API rate limit exceeded");
    expect(state.usage).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      estimatedCost: 0.005,
    });
    expect(capturedNotifications).toHaveLength(1);
    expect(capturedNotifications[0].message).toContain("failed");
    expect(capturedNotifications[0].message).toContain(
      "API rate limit exceeded",
    );
    expect(capturedNotifications[0].message).toContain("Do NOT re-spawn");

    manager["stopSweep"]();
  });

  test("a settled run's notification carries what it actually ran", async () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-stats";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {
      const counters = managed.conversation!.subagentToolStats;
      counters.calls += 2;
      counters.succeeded += 2;
      counters.filesWritten.add("/report.md");
    };

    await manager["runSubagent"](subagentId, "Do something");

    expect(capturedNotifications[0].message).toContain(
      "[stats: 2 tool calls, 2 succeeded, files written via file_write/file_edit: 1]",
    );

    manager["stopSweep"]();
  });

  test("a queued follow-up turn's tool calls reach the reported stats", async () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-queued-stats";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {
      const counters = managed.conversation!.subagentToolStats;
      counters.calls += 2;
      counters.succeeded += 2;
    };
    // Guidance arrived while the run was processing: the conversation is
    // retained past the run so it can drain that turn afterwards.
    managed.hadEnqueuedMessages = true;

    await manager["runSubagent"](subagentId, "Do something");

    // The run's own harvest only ever sees its own calls.
    expect(state.stats).toEqual({ calls: 2, succeeded: 2, filesWritten: 0 });
    // Quoting it in a message that is never rewritten would under-report the
    // queued turn permanently, so the deferred notification quotes nothing and
    // sends the parent to subagent_read instead.
    expect(capturedNotifications[0].message).toContain(
      "Queued follow-up guidance is still being processed",
    );
    expect(capturedNotifications[0].message).not.toContain("[stats:");

    // The queued turn now drains, into the same retained conversation.
    const counters = managed.conversation!.subagentToolStats;
    counters.calls += 3;
    counters.succeeded += 2;
    counters.filesWritten.add("/queued-turn.md");

    expect(manager.currentToolStats(subagentId)).toEqual({
      kind: "counted",
      stats: { calls: 5, succeeded: 4, filesWritten: 1 },
    });

    manager["stopSweep"]();
  });

  test("releasing the conversation freezes the settled counters", async () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-release-stats";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {
      managed.conversation!.subagentToolStats.calls += 1;
      managed.conversation!.subagentToolStats.succeeded += 1;
    };
    managed.hadEnqueuedMessages = true;

    await manager["runSubagent"](subagentId, "Do something");

    const counters = managed.conversation!.subagentToolStats;
    counters.calls += 4;
    counters.succeeded += 3;

    // The sweep releases the retained conversation once the drain has had its
    // window; the last reading is taken on the way out and stands afterwards.
    manager["releaseConversation"](managed);

    expect(managed.conversation).toBeNull();
    expect(manager.currentToolStats(subagentId)).toEqual({
      kind: "counted",
      stats: { calls: 5, succeeded: 4, filesWritten: 0 },
    });

    manager["stopSweep"]();
  });

  test("a run that never harvested reports nothing rather than a zero", () => {
    const manager = new SubagentManager();
    const subagentId = "sub-unharvested";
    injectFakeSubagent(manager, subagentId, makeState(subagentId));

    // Still running: its counters are mid-flight, and a zero read off them now
    // would read as "this subagent used no tools".
    expect(manager.currentToolStats(subagentId)).toEqual({
      kind: "unmeasured",
    });
  });

  test("an id the manager never held reports its counters unrecoverable", () => {
    const manager = new SubagentManager();

    // The counters exist nowhere but memory, so a caller holding a
    // record-derived state for this id can never get them, and reporting zero
    // calls would read as "this subagent did nothing".
    expect(manager.currentToolStats("sub-not-in-manager")).toEqual({
      kind: "unrecoverable",
    });
  });

  test("failed subagent does not notify if already aborted", async () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId, { status: "aborted" });
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;

    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {
      throw new Error("Conversation aborted");
    };

    await manager["runSubagent"](subagentId, "Do something");

    // Should NOT notify — status was already terminal (aborted).
    expect(capturedNotifications).toHaveLength(0);

    manager["stopSweep"]();
  });
});

describe("SubagentManager hasActiveChildren", () => {
  test("is true for pending, running, and awaiting_input children", () => {
    const manager = new SubagentManager();
    injectFakeSubagent(
      manager,
      "sub-running",
      makeState("sub-running", { status: "running" }),
    );

    expect(manager.hasActiveChildren("parent-sess-1")).toBe(true);

    manager["subagents"].get("sub-running")!.state.status = "awaiting_input";
    expect(manager.hasActiveChildren("parent-sess-1")).toBe(true);

    manager["subagents"].get("sub-running")!.state.status = "pending";
    expect(manager.hasActiveChildren("parent-sess-1")).toBe(true);
  });

  test("scopes active and unwinding children to their schedule owner", () => {
    const manager = new SubagentManager();
    const owned = makeState("sub-owned");
    owned.config.cronRunId = "run-owned";
    injectFakeSubagent(manager, "sub-owned", owned);
    injectFakeSubagent(manager, "sub-user", makeState("sub-user"));
    expect(manager.hasActiveChildren("parent-sess-1", "run-owned")).toBe(true);
    expect(manager.hasActiveChildren("parent-sess-1", "run-other")).toBe(false);
    const managed = manager["subagents"].get("sub-owned")!;
    managed.state.status = "completed";
    managed.runInFlight = true;
    expect(manager.hasActiveChildren("parent-sess-1", "run-owned")).toBe(true);
    managed.runInFlight = false;
    expect(manager.hasActiveChildren("parent-sess-1", "run-owned")).toBe(false);
    expect(manager.hasActiveChildren("parent-sess-1")).toBe(true);
  });

  test("is false when every child is terminal or the parent has none", () => {
    const manager = new SubagentManager();
    expect(manager.hasActiveChildren("parent-sess-1")).toBe(false);

    injectFakeSubagent(
      manager,
      "sub-done",
      makeState("sub-done", { status: "completed" }),
    );
    injectFakeSubagent(
      manager,
      "sub-aborted",
      makeState("sub-aborted", { status: "aborted" }),
    );

    expect(manager.hasActiveChildren("parent-sess-1")).toBe(false);
  });
});

describe("SubagentManager abortAllForParent", () => {
  test("aborts active children but keeps every child's state readable", () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    injectFakeSubagent(manager, "sub-1", makeState("sub-1"));
    injectFakeSubagent(manager, "sub-2", makeState("sub-2"));
    injectFakeSubagent(
      manager,
      "sub-3",
      makeState("sub-3", { status: "completed" }),
    );

    const count = manager.abortAllForParent("parent-sess-1", () => {});

    expect(count).toBe(2); // sub-1 and sub-2, not sub-3 (already completed)
    expect(capturedNotifications).toHaveLength(2);

    // The parent conversation lives on (stop/eviction/rebuild), so every
    // child stays tracked: aborted ones as terminal metadata, and the
    // completed one still readable via subagent_read.
    expect(manager.getState("sub-1")?.status).toBe("aborted");
    expect(manager.getState("sub-2")?.status).toBe("aborted");
    expect(manager.getState("sub-3")?.status).toBe("completed");
    expect(manager.getChildrenOf("parent-sess-1")).toHaveLength(3);
  });

  test("returns 0 for unknown parent", () => {
    const manager = new SubagentManager();
    const count = manager.abortAllForParent("nonexistent");
    expect(count).toBe(0);
  });
});

describe("SubagentManager disposeAllForParent", () => {
  test("aborts and removes all children — parent data is going away", () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    injectFakeSubagent(manager, "sub-1", makeState("sub-1"));
    injectFakeSubagent(
      manager,
      "sub-2",
      makeState("sub-2", { status: "completed" }),
    );

    const count = manager.disposeAllForParent("parent-sess-1", () => {});

    expect(count).toBe(1); // only sub-1 was still in flight
    expect(manager.getState("sub-1")).toBeUndefined();
    expect(manager.getState("sub-2")).toBeUndefined();
    expect(manager.getChildrenOf("parent-sess-1")).toHaveLength(0);
  });

  test("returns 0 for unknown parent", () => {
    const manager = new SubagentManager();
    const count = manager.disposeAllForParent("nonexistent");
    expect(count).toBe(0);
  });
});

describe("SubagentManager disposeAllForAllParents", () => {
  test("removes retained children across every parent — clear-all semantics", () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    // Two parents; only one would appear in the in-memory conversation store
    // during a clear-all — the other models an evicted parent whose terminal
    // children are still retained.
    injectFakeSubagent(manager, "sub-a", makeState("sub-a"));
    injectFakeSubagent(
      manager,
      "sub-b",
      makeState("sub-b", {
        config: {
          id: "sub-b",
          parentConversationId: "parent-evicted",
          label: "Evicted parent child",
          objective: "Do something",
        },
        status: "completed",
      }),
    );

    manager.disposeAllForAllParents();

    expect(manager.getState("sub-a")).toBeUndefined();
    expect(manager.getState("sub-b")).toBeUndefined();
    expect(manager.getChildrenOf("parent-sess-1")).toHaveLength(0);
    expect(manager.getChildrenOf("parent-evicted")).toHaveLength(0);
  });
});

describe("SubagentManager sharedRequestTimestamps", () => {
  test("defaults to an empty array", () => {
    const manager = new SubagentManager();
    expect(manager.sharedRequestTimestamps).toEqual([]);
  });

  test("uses the assigned shared array (not a copy)", () => {
    const manager = new SubagentManager();
    const shared: number[] = [100, 200, 300];
    manager.sharedRequestTimestamps = shared;

    // Should be the same reference, so mutations are shared globally.
    expect(manager.sharedRequestTimestamps).toBe(shared);
    shared.push(400);
    expect(manager.sharedRequestTimestamps).toHaveLength(4);
  });
});

describe("SubagentManager abort race guard", () => {
  test("completed subagent does not notify if already aborted", async () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId, { status: "aborted" });
    injectFakeSubagent(manager, subagentId, state);

    // Patch conversation to simulate successful completion after abort.
    const managed = manager["subagents"].get(subagentId)!;

    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {};
    managed.conversation!.messages = [
      { role: "assistant", content: [{ type: "text", text: "Done!" }] },
    ];

    await manager["runSubagent"](subagentId, "Do something");

    // Should NOT notify — status was already terminal (aborted) when loop finished.
    expect(capturedNotifications).toHaveLength(0);
    // Status should remain aborted, not overwritten to completed.
    expect(state.status).toBe("aborted");

    manager["stopSweep"]();
  });
});

describe("SubagentManager sendMessage validation", () => {
  test("rejects empty content without throwing", async () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    injectFakeSubagent(manager, subagentId, makeState(subagentId));

    expect(await manager.sendMessage(subagentId, "")).toBe("empty");
    expect(await manager.sendMessage(subagentId, "   ")).toBe("empty");
    expect(await manager.sendMessage(subagentId, "\n\t")).toBe("empty");
  });
});

describe("scheduled subagent cancellation", () => {
  for (const owned of [true, false]) {
    test(`cancels only run-owned child work (owned=${owned})`, () => {
      const manager = new SubagentManager();
      const state = makeState("task-schedule");
      state.config.cronRunId = owned ? "run-timeout" : "run-other";
      injectFakeSubagent(manager, "task-schedule", state);
      const child = manager["subagents"].get("task-schedule")!.conversation!;
      const abort = mock(() => {});
      const abortScheduledRun = mock((_runId: string) => {});
      child.abort = abort;
      child.abortScheduledRun = abortScheduledRun;
      expect(
        manager.abort("task-schedule", undefined, undefined, {
          cronRunId: "run-timeout",
        }),
      ).toBe(owned);
      expect(abort).not.toHaveBeenCalled();
      expect(abortScheduledRun).toHaveBeenCalledTimes(owned ? 1 : 0);
      if (owned) {
        expect(abortScheduledRun).toHaveBeenCalledWith("run-timeout");
      }
      expect(state.status).toBe(owned ? "aborted" : "running");
      manager["stopSweep"]();
    });
  }
});

function makeFakeConversation(): Conversation {
  return asConversation({
    abort: () => {},
    dispose: () => {},
    messages: [],
    sendToClient: () => {},
    usageStats: { inputTokens: 100, outputTokens: 50, estimatedCost: 0.005 },
    subagentDeniedToolNames: new Set<string>(),
    subagentToolStats: {
      calls: 0,
      succeeded: 0,
      filesWritten: new Set<string>(),
    },
  });
}

function injectFakeSubagent(
  manager: SubagentManager,
  subagentId: string,
  state: SubagentState,
  parentSendToClient?: (msg: AssistantEvent) => void,
  conversation?: Conversation | null,
): void {
  manager["subagents"].set(subagentId, {
    conversation:
      conversation === undefined ? makeFakeConversation() : conversation,
    state,
    parentSendToClient: parentSendToClient ?? (() => {}),
  });

  const parentId = state.config.parentConversationId;
  if (!manager["parentToChildren"].has(parentId)) {
    manager["parentToChildren"].set(parentId, new Set());
  }
  manager["parentToChildren"].get(parentId)!.add(subagentId);
  manager["labelIndex"].set(
    `${parentId}:${state.config.label.toLowerCase().trim()}`,
    subagentId,
  );
}

function makeState(
  subagentId: string,
  overrides: Partial<SubagentState> = {},
  configOverrides: Partial<SubagentConfig> = {},
): SubagentState {
  return {
    config: {
      id: subagentId,
      parentConversationId: "parent-sess-1",
      label: "Test subagent",
      objective: "Do something",
      ...configOverrides,
    },
    status: "running",
    conversationId: "conv-sub-1",
    isFork: false,
    createdAt: Date.now(),
    usage: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    ...overrides,
  };
}

describe("SubagentManager terminal disposal", () => {
  test("completed subagent has conversation === null but state is preserved", async () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {};

    await manager["runSubagent"](subagentId, "Do something");

    expect(state.status).toBe("completed");
    expect(managed.conversation).toBeNull();
    // State is still accessible via getState.
    expect(manager.getState(subagentId)).toBeDefined();
    expect(manager.getState(subagentId)!.status).toBe("completed");
    expect(managed.retainedUntil).toBeGreaterThan(Date.now());

    // Cleanup
    manager["stopSweep"]();
  });

  test("failed subagent releases live conversation", async () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {
      throw new Error("LLM error");
    };

    await manager["runSubagent"](subagentId, "Do something");

    expect(state.status).toBe("failed");
    expect(managed.conversation).toBeNull();
    expect(manager.getState(subagentId)).toBeDefined();

    manager["stopSweep"]();
  });

  test("aborted subagent releases conversation when runSubagent catches", async () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId, { status: "aborted" });
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {
      throw new Error("Conversation aborted");
    };

    await manager["runSubagent"](subagentId, "Do something");

    expect(managed.conversation).toBeNull();

    manager["stopSweep"]();
  });

  test("sendMessage returns 'terminal' after conversation is released", async () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {};

    await manager["runSubagent"](subagentId, "Do something");

    expect(managed.conversation).toBeNull();
    const result = await manager.sendMessage(subagentId, "hello");
    expect(result).toBe("terminal");

    manager["stopSweep"]();
  });

  test("parent disposal removes terminal child state", () => {
    const manager = new SubagentManager();
    injectFakeSubagent(
      manager,
      "sub-1",
      makeState("sub-1", { status: "completed" }),
      undefined,
      null, // already released
    );
    manager["subagents"].get("sub-1")!.retainedUntil = Date.now() + 1000;

    // Verify the terminal subagent exists.
    expect(manager.getState("sub-1")).toBeDefined();

    // Parent disposal should remove it.
    manager.disposeAllForParent("parent-sess-1");

    expect(manager.getState("sub-1")).toBeUndefined();
    expect(manager.getChildrenOf("parent-sess-1")).toHaveLength(0);
  });

  test("parent cancel keeps a completed child readable within its retention window", () => {
    const manager = new SubagentManager();
    injectFakeSubagent(
      manager,
      "sub-done",
      makeState("sub-done", { status: "completed" }),
      undefined,
      null, // conversation released, metadata retained
    );
    manager["subagents"].get("sub-done")!.retainedUntil = Date.now() + 60_000;

    // A user stop / idle eviction aborts in-flight children only.
    manager.abortAllForParent("parent-sess-1");

    // The completed child's result must remain resolvable by id and by label
    // so the parent can still subagent_read it after the cancel.
    expect(manager.getState("sub-done")?.status).toBe("completed");
    expect(
      manager.getByLabel("Test subagent", "parent-sess-1")?.config.id,
    ).toBe("sub-done");
    expect(manager.getChildrenOf("parent-sess-1")).toHaveLength(1);
  });

  test("TTL sweep removes expired terminal entries but not active subagents", () => {
    const manager = new SubagentManager();

    // Terminal entry with expired retention.
    injectFakeSubagent(
      manager,
      "sub-expired",
      makeState("sub-expired", { status: "completed" }),
      undefined,
      null,
    );
    manager["subagents"].get("sub-expired")!.retainedUntil = Date.now() - 1000; // already expired

    // Active subagent — no retainedUntil.
    injectFakeSubagent(
      manager,
      "sub-active",
      makeState("sub-active", { status: "running" }),
    );

    // Terminal but not yet expired.
    injectFakeSubagent(
      manager,
      "sub-fresh",
      makeState("sub-fresh", { status: "completed" }),
      undefined,
      null,
    );
    manager["subagents"].get("sub-fresh")!.retainedUntil = Date.now() + 60_000;

    manager["sweepTerminal"]();

    expect(manager.getState("sub-expired")).toBeUndefined();
    expect(manager.getState("sub-active")).toBeDefined();
    expect(manager.getState("sub-fresh")).toBeDefined();

    manager["stopSweep"]();
  });

  test("dispose handles already-released conversation gracefully", () => {
    const manager = new SubagentManager();
    injectFakeSubagent(
      manager,
      "sub-1",
      makeState("sub-1", { status: "completed" }),
      undefined,
      null, // conversation already released
    );

    // Should not throw.
    manager.dispose("sub-1");
    expect(manager.getState("sub-1")).toBeUndefined();
  });

  test("usage stats are preserved after conversation release", async () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.usageStats = {
      inputTokens: 500,
      outputTokens: 200,
      estimatedCost: 0.05,
    };
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {};

    await manager["runSubagent"](subagentId, "Do something");

    expect(managed.conversation).toBeNull();
    expect(state.usage).toEqual({
      inputTokens: 500,
      outputTokens: 200,
      estimatedCost: 0.05,
    });

    manager["stopSweep"]();
  });

  test("defers release when messages were enqueued during run", async () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {};
    // Simulate that a message was enqueued during the run.
    managed.hadEnqueuedMessages = true;

    await manager["runSubagent"](subagentId, "Do something");

    // Conversation should NOT be released — drain may still be active.
    expect(managed.conversation).not.toBeNull();
    // But retainedUntil should be set for eventual TTL cleanup.
    expect(managed.retainedUntil).toBeGreaterThan(Date.now());
    expect(state.status).toBe("completed");

    manager["stopSweep"]();
  });
});

describe("durable record lifetime across disposal paths", () => {
  beforeEach(() => {
    // Idempotent; the table may already exist from a prior run.
    migrateCreateSubagentsTable();
    migrateAddSubagentParentToolUseId(getDb());
    migrateAddSubagentBudgetStopReason(getDb());
    resetTestTables("subagents");
  });

  function seedRecord(
    id: string,
    parentConversationId = "parent-sess-1",
  ): void {
    const rec: SubagentRecord = {
      id,
      parentConversationId,
      conversationId: "conv-sub-1",
      label: "Test subagent",
      objective: "Do something",
      role: "generalist",
      isFork: false,
      sendResultToUser: null,
      status: "completed",
      error: null,
      parentToolUseId: null,
      createdAt: 1000,
      startedAt: 1001,
      completedAt: 2000,
      inputTokens: 5,
      outputTokens: 7,
      estimatedCost: 0.01,
    };
    upsertSubagentRecord(rec);
  }

  test("TTL sweep frees in-memory metadata but keeps the durable row", () => {
    const manager = new SubagentManager();
    seedRecord("sub-swept");
    injectFakeSubagent(
      manager,
      "sub-swept",
      makeState("sub-swept", { status: "completed" }),
      undefined,
      null, // conversation already released
    );
    manager["subagents"].get("sub-swept")!.retainedUntil = Date.now() - 1000; // expired

    manager["sweepTerminal"]();

    // Metadata is gone…
    expect(manager.getState("sub-swept")).toBeUndefined();
    // …but the row survives, so getSubagentDetail can still resolve the child
    // conversation for a client that missed `subagent_spawned`.
    expect(getSubagentRecordById("sub-swept")?.conversationId).toBe(
      "conv-sub-1",
    );

    manager["stopSweep"]();
  });

  test("disposeAllForParent deletes the durable row", () => {
    const manager = new SubagentManager();
    seedRecord("sub-parent-gone");
    injectFakeSubagent(
      manager,
      "sub-parent-gone",
      makeState("sub-parent-gone", { status: "completed" }),
      undefined,
      null,
    );

    // The parent conversation's data is going away. the child goes with it.
    manager.disposeAllForParent("parent-sess-1");

    expect(manager.getState("sub-parent-gone")).toBeUndefined();
    expect(getSubagentRecordById("sub-parent-gone")).toBeUndefined();

    manager["stopSweep"]();
  });

  test("disposeAllForParent deletes rows the sweep already evicted", () => {
    const manager = new SubagentManager();
    seedRecord("sub-swept-then-deleted");
    seedRecord("sub-other-parent", "parent-sess-2");
    injectFakeSubagent(
      manager,
      "sub-swept-then-deleted",
      makeState("sub-swept-then-deleted", { status: "completed" }),
      undefined,
      null,
    );
    manager["subagents"].get("sub-swept-then-deleted")!.retainedUntil =
      Date.now() - 1000; // expired

    // The sweep frees the in-memory entry, so `parentToChildren` no longer
    // names this child: only a by-parent delete can still reach its row.
    manager["sweepTerminal"]();
    expect(getSubagentRecordById("sub-swept-then-deleted")).toBeDefined();

    manager.disposeAllForParent("parent-sess-1");

    expect(getSubagentRecordById("sub-swept-then-deleted")).toBeUndefined();
    // Another parent's rows are untouched.
    expect(getSubagentRecordById("sub-other-parent")).toBeDefined();

    manager["stopSweep"]();
  });

  test("clear-all deletes rows for a parent with no live children", () => {
    const manager = new SubagentManager();
    seedRecord("sub-orphan-row", "parent-sess-3");

    // No in-memory entry at all, so `parentToChildren` holds no key for this
    // parent and iterating it would skip the row entirely.
    manager.disposeAllForAllParents();

    expect(loadAllSubagentRecords()).toHaveLength(0);
  });

  test("shutdown disposal keeps the row for rehydration", () => {
    const manager = new SubagentManager();
    seedRecord("sub-shutdown");
    injectFakeSubagent(
      manager,
      "sub-shutdown",
      makeState("sub-shutdown", { status: "running" }),
      undefined,
      null,
    );

    manager.disposeAll();

    expect(manager.getState("sub-shutdown")).toBeUndefined();
    expect(getSubagentRecordById("sub-shutdown")).toBeDefined();
  });
});

describe("SubagentManager.abort usage", () => {
  test("emits the conversation's latest usage on abort, not zeros", () => {
    const manager = new SubagentManager();
    const sent: AssistantEvent[] = [];
    const sender = (msg: AssistantEvent) => sent.push(msg);

    const subagentId = "sa-abort-usage";
    // state.usage starts at {0,0,0}; the live (fake) conversation has accrued
    // usage (makeFakeConversation → {100, 50, 0.005}). Wire `sender` as the
    // stored parent sender so `setStatus` routes the terminal event through it.
    injectFakeSubagent(manager, subagentId, makeState(subagentId), sender);

    const aborted = manager.abort(subagentId, sender, undefined, {
      suppressNotification: true,
    });
    expect(aborted).toBe(true);

    const statusMsg = sent.find(
      (m): m is Extract<AssistantEvent, { type: "subagent_status_changed" }> =>
        m.type === "subagent_status_changed",
    );
    expect(statusMsg).toBeDefined();
    expect(statusMsg!.status).toBe("aborted");
    // The emitted usage is the conversation's accrued total — NOT the {0,0,0}
    // init — so the client doesn't flush the token panel to zero on stop.
    expect(statusMsg!.usage).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      estimatedCost: 0.005,
    });

    manager["stopSweep"]();
  });

  test("keeps the last-known state.usage when the conversation was already released", () => {
    const manager = new SubagentManager();
    const sent: AssistantEvent[] = [];
    const sender = (msg: AssistantEvent) => sent.push(msg);

    const subagentId = "sa-abort-no-conv";
    // No live conversation (released), but state carries a last-known usage —
    // the abort must surface that, not overwrite it.
    const state = makeState(subagentId, {
      usage: { inputTokens: 320, outputTokens: 80, estimatedCost: 0.004 },
    });
    injectFakeSubagent(manager, subagentId, state, sender, null);

    manager.abort(subagentId, sender, undefined, {
      suppressNotification: true,
    });

    const statusMsg = sent.find(
      (m): m is Extract<AssistantEvent, { type: "subagent_status_changed" }> =>
        m.type === "subagent_status_changed",
    );
    expect(statusMsg!.usage).toEqual({
      inputTokens: 320,
      outputTokens: 80,
      estimatedCost: 0.004,
    });

    manager["stopSweep"]();
  });
});

interface CapturedRunAgentLoopOptions {
  callSite?: string;
  overrideProfile?: string;
  forceOverrideProfile?: boolean;
  cronRunId?: string | null;
}

const capturedRunAgentLoopOptions: CapturedRunAgentLoopOptions[] = [];

// When set, `runAgentLoop` never settles, so the spawned subagent stays in a
// non-terminal state and can accept a follow-up `sendMessage`.
let holdRunAgentLoop = false;
let queueFollowup = false;
const capturedQueuedOptions: Array<{
  content: string;
  cronRunId?: string | null;
}> = [];

/**
 * Regression test for the subagent provider routing fix.
 *
 * Before the fix, `SubagentManager.spawn()` constructed the Conversation with
 * a `getProvider()` lookup of the default provider directly, which meant
 * per-call `llm.callSites.subagentSpawn.provider` overrides only changed the
 * request *metadata* the downstream client saw — the actual HTTP transport
 * still belonged to the default provider. After the fix, the provider is
 * wrapped in `CallSiteRoutingProvider`, which consults the resolver per call
 * and routes to the resolved provider's transport when it differs from the
 * default.
 *
 * This test stubs the `Conversation` constructor and the provider registry
 * so we can capture the provider that `SubagentManager` passes into
 * `Conversation`, then verify it's a `CallSiteRoutingProvider` that selects
 * the right transport for the `subagentSpawn` callSite.
 */

// Capture the provider passed to Conversation.
let capturedProvider: unknown = undefined;
interface CapturedConversationState {
  systemPrompt: string;
  hasSystemPromptOverride: boolean;
  allowedTools: Set<string> | undefined;
  /** Content of every user message the run persisted, in order. */
  userMessages: string[];

  trustContext: unknown;
  authContext: unknown;
  assistantId: string | undefined;
  enabledPlugins: string[] | null | undefined;
}

const capturedConversations: CapturedConversationState[] = [];

// Stub Conversation so spawn() doesn't try to actually run an agent loop —
// we only care about what provider it was constructed with.
class FakeConversation {
  private readonly capturedState: CapturedConversationState;

  constructor(
    _id: string,
    provider: unknown,
    systemPrompt: string,
    _maxTokens: number,
    _sendToClient: (msg: AssistantEvent) => void,
  ) {
    capturedProvider = provider;
    this.capturedState = {
      systemPrompt,
      hasSystemPromptOverride: false,
      allowedTools: undefined,
      userMessages: [],
      trustContext: undefined,
      authContext: undefined,
      assistantId: undefined,
      enabledPlugins: undefined,
    };
    capturedConversations.push(this.capturedState);
  }
  updateClient() {}

  setTrustContext(ctx: unknown) {
    this.capturedState.trustContext = ctx ?? undefined;
  }
  setAuthContext(ctx: unknown) {
    this.capturedState.authContext = ctx ?? undefined;
  }
  getAuthContext() {
    return this.capturedState.authContext;
  }
  setAssistantId(assistantId: string | null) {
    this.capturedState.assistantId = assistantId ?? undefined;
  }
  setEnabledPlugins(plugins: string[] | null) {
    this.capturedState.enabledPlugins = plugins;
  }
  get hasSystemPromptOverride() {
    return this.capturedState.hasSystemPromptOverride;
  }
  set hasSystemPromptOverride(value: boolean) {
    this.capturedState.hasSystemPromptOverride = value;
  }
  setSubagentAllowedTools(tools: Set<string>) {
    this.capturedState.allowedTools = tools;
  }
  setSubagentDenySideEffects() {}
  setSubagentSuppressParentNotifications() {}
  setPreactivatedSkillIds() {}
  preactivateSkills() {}
  preactivateSkillsAsync() {}
  setSpawnHints() {}
  injectInheritedContext() {}
  setActiveBranchId() {}
  setBranchTag() {}
  setForkPolicy() {}
  setForkParentMessageCount() {}
  setForkParentSystemPrompt() {}
  enqueueMessage(options: { content: string; cronRunId?: string | null }) {
    capturedQueuedOptions.push(options);
    return { rejected: false, queued: queueFollowup };
  }
  abort() {}
  dispose() {}
  messages = [];
  subagentDeniedToolNames: string[] = [];
  usageStats = { inputTokens: 0, outputTokens: 0, estimatedCost: 0 };
  sendToClient() {}
  loadFromDb() {
    return Promise.resolve();
  }
  persistUserMessage(args: { content: string }) {
    this.capturedState.userMessages.push(args.content);
    return Promise.resolve({ id: "msg-id", deduplicated: false });
  }
  runAgentLoop(
    _content: string,
    _userMessageId: string,
    options?: CapturedRunAgentLoopOptions,
  ) {
    capturedRunAgentLoopOptions.push({ ...(options ?? {}) });
    if (holdRunAgentLoop) {
      return new Promise<void>(() => {});
    }
    return Promise.resolve();
  }
  getCurrentSystemPrompt() {
    return "system";
  }
}

mock.module("../daemon/conversation.js", () => ({
  Conversation: FakeConversation,
}));

mock.module("../persistence/conversation-bootstrap.js", () => ({
  bootstrapConversation: () => ({ id: "conv-id" }),
}));

mock.module("../prompts/system-prompt.js", () => ({
  buildSystemPrompt: () => "system prompt",
  buildSubagentSystemPrompt: () => "subagent system",
}));

// Provider registry + connection resolver — routing goes through
// `provider_connection` exclusively. `getProvider` throws while this file's
// tests run (the production code under test must not call it), and delegates
// to the real registry afterwards: `mock.module` patches persist for the rest
// of the `bun test` process, and later test files (e.g. the cloud-proxy
// integration suite) call the real `getProvider`. The real function is
// snapshotted before `mock.module` rebinds the import.
const anthropicStub = { name: "anthropic" };
const openaiStub = { name: "openai" };

const realGetProvider = getProviderImport;
let legacyGetProviderGuardArmed = true;
afterAll(() => {
  legacyGetProviderGuardArmed = false;
});

mock.module("../providers/registry.js", () => ({
  listProviders: () => ["anthropic"],
  getProvider: (name: string) => {
    if (legacyGetProviderGuardArmed) {
      throw new Error(`legacy getProvider should not be called: ${name}`);
    }
    return realGetProvider(name);
  },
  resolveProviderFromConnection: async (connection: { name: string }) => {
    if (connection.name === "anthropic-conn") {
      return anthropicStub;
    }
    if (connection.name === "openai-conn") {
      return openaiStub;
    }
    return null;
  },
  clearConnectionProviderCache: () => {},
}));

// Resolve the two connections used by the routing fixtures.
mock.module("../providers/inference/connections.js", () => ({
  getConnection: (_db: unknown, name: string) => {
    if (name === "anthropic-conn") {
      return {
        name: "anthropic-conn",
        provider: "anthropic",
        auth: { type: "platform" },
      };
    }
    if (name === "openai-conn") {
      return {
        name: "openai-conn",
        provider: "openai",
        auth: { type: "platform" },
      };
    }
    return null;
  },
}));

// ── Imports (after mocks) ───────────────────────────────────────────────────

// Seed the workspace `llm` config per-case. The real loader schema-merges the
// raw fragment over defaults exactly as the code path reads it.
function setLlmConfig(raw: unknown): void {
  setConfig("llm", raw);
}

/**
 * Base LLM fixture: the workspace's default identity is a complete
 * (provider + model) active profile carrying the `provider_connection` —
 * `activeProfile` wins mainAgent resolution, and connections can only be
 * declared on profiles (see the note on the second test below).
 */
function makeLlmFixture(
  extras: {
    profiles?: Record<string, unknown>;
    callSites?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  return {
    profiles: {
      primary: {
        source: "user",
        provider: "anthropic",
        provider_connection: "anthropic-conn",
        model: "claude-opus-4-7",
      },
      ...extras.profiles,
    },
    activeProfile: "primary",
    ...(extras.callSites ? { callSites: extras.callSites } : {}),
  };
}

describe("SubagentManager — provider call-site routing", () => {
  test("wraps the default provider in CallSiteRoutingProvider", async () => {
    setLlmConfig(makeLlmFixture());

    capturedProvider = undefined;
    const manager = new SubagentManager();
    await manager.spawn(
      {
        parentConversationId: "parent-1",
        label: "test",
        objective: "test objective",
      },
      () => {},
    );

    expect(capturedProvider).toBeInstanceOf(CallSiteRoutingProvider);
  });

  test("the wrapped provider exposes the default provider's name (stable identity for outer wrappers)", async () => {
    // Note: `provider_connection` lives on `ProfileEntry` and `LLMConfigBase`,
    // NOT on `LLMCallSiteConfig` (which is `LLMConfigFragment.extend({
    // profile })`). Setting `provider_connection` directly on a `callSites.*`
    // entry would be silently stripped by Zod. The correct shape for an
    // alternate-provider call-site override is a profile reference, defined
    // here as `altOpenai`.
    setLlmConfig(
      makeLlmFixture({
        profiles: {
          altOpenai: {
            provider: "openai",
            provider_connection: "openai-conn",
            model: "gpt-5.4",
          },
        },
        callSites: {
          subagentSpawn: { profile: "altOpenai" },
        },
      }),
    );

    capturedProvider = undefined;
    const manager = new SubagentManager();
    await manager.spawn(
      {
        parentConversationId: "parent-2",
        label: "test",
        objective: "test objective",
      },
      () => {},
    );

    // The wrapper exposes the *default* provider's name (so wrappers further
    // out — e.g. RateLimitProvider — see a stable identity), but routes the
    // actual sendMessage to the resolved provider. The routing behavior
    // itself is exercised in the next describe block with a fully-stubbed
    // provider pair.
    expect(capturedProvider).toBeInstanceOf(CallSiteRoutingProvider);
    const wrapper = z.looseObject({ name: z.string() }).parse(capturedProvider);
    expect(wrapper.name).toBe("anthropic");
  });

  test("falls back to default provider when subagentSpawn callSite is absent", async () => {
    // No subagentSpawn override.
    setLlmConfig(makeLlmFixture());

    capturedProvider = undefined;
    const manager = new SubagentManager();
    await manager.spawn(
      {
        parentConversationId: "parent-3",
        label: "test",
        objective: "test objective",
      },
      () => {},
    );

    expect(capturedProvider).toBeInstanceOf(CallSiteRoutingProvider);
    // Default provider's name surfaces.
    expect(capturedProvider).toHaveProperty("name", "anthropic");
  });

  test("copies parent guardian and auth context into spawned conversation", async () => {
    setLlmConfig(makeLlmFixture());

    const parentTrustContext: TrustContext = {
      sourceChannel: "cadet",
      trustClass: "guardian",
      guardianPrincipalId: "guardian-1",
      guardianExternalUserId: "guardian-1",
    };
    const parentAuthContext = mockAuthContext({
      subject: "local:self:parent-perms",
      actorPrincipalId: "guardian-1",
    });

    capturedConversations.length = 0;
    clearConversations();
    const manager = new SubagentManager();
    setConversation(
      "parent-perms",
      asConversation({
        trustContext: parentTrustContext,
        getAuthContext: () => parentAuthContext,
        assistantId: "self",
        getCurrentSystemPrompt: () => "parent system",
      }),
    );

    await manager.spawn(
      {
        parentConversationId: "parent-perms",
        label: "permissions",
        objective: "use web_fetch",
      },
      () => {},
    );

    const createdConversation = capturedConversations[0];
    expect(createdConversation).toBeDefined();
    if (!createdConversation) {
      throw new Error("Expected subagent conversation to be constructed");
    }
    expect(createdConversation.trustContext).toEqual(parentTrustContext);
    expect(createdConversation.authContext).toEqual(parentAuthContext);
    expect(createdConversation.assistantId).toBe("self");
    expect(createdConversation.trustContext).not.toBe(parentTrustContext);
    expect(createdConversation.authContext).not.toBe(parentAuthContext);
  });

  test("copies the parent's plugin scope into the spawned conversation (by value)", async () => {
    setLlmConfig(makeLlmFixture());

    const parentScope = ["caveman", "data"];

    capturedConversations.length = 0;
    clearConversations();
    const manager = new SubagentManager();
    setConversation(
      "parent-scoped",
      asConversation({
        enabledPlugins: parentScope,
        getAuthContext: () => undefined,
        getCurrentSystemPrompt: () => "parent system",
      }),
    );

    await manager.spawn(
      {
        parentConversationId: "parent-scoped",
        label: "scoped",
        objective: "use a plugin skill",
      },
      () => {},
    );

    const createdConversation = capturedConversations[0];
    // The subagent inherits the parent chat's plugin scope so it can't reach
    // plugins the user deselected in the parent.
    expect(createdConversation?.enabledPlugins).toEqual(["caveman", "data"]);
    // Copied by value so later parent/child edits don't alias one another.
    expect(createdConversation?.enabledPlugins).not.toBe(parentScope);
  });

  test("propagates a null (unrestricted) parent scope unchanged", async () => {
    setLlmConfig(makeLlmFixture());

    capturedConversations.length = 0;
    clearConversations();
    const manager = new SubagentManager();
    setConversation(
      "parent-unscoped",
      asConversation({
        enabledPlugins: null,
        getAuthContext: () => undefined,
        getCurrentSystemPrompt: () => "parent system",
      }),
    );

    await manager.spawn(
      {
        parentConversationId: "parent-unscoped",
        label: "unscoped",
        objective: "use anything",
      },
      () => {},
    );

    expect(capturedConversations[0]?.enabledPlugins).toBeNull();
  });
});

// ── Direct unit test for CallSiteRoutingProvider's selection logic ─────────

describe("CallSiteRoutingProvider — selectProvider behavior", () => {
  test("routes to the resolved provider when callSite resolves to a profile with provider_connection", async () => {
    setLlmConfig({
      profiles: {
        altOpenai: {
          provider: "openai",
          provider_connection: "openai-conn",
          model: "gpt-5.4",
        },
      },
      callSites: {
        subagentSpawn: { profile: "altOpenai" },
      },
    });

    let calledOnDefault = false;
    let calledOnAlternative = false;

    const defaultProvider = {
      name: "anthropic",
      sendMessage: async () => {
        calledOnDefault = true;
        return {
          content: [],
          model: "anthropic",
          usage: { inputTokens: 0, outputTokens: 0 },
          stopReason: "end_turn" as const,
        };
      },
    };
    const altProvider = {
      name: "openai",
      sendMessage: async () => {
        calledOnAlternative = true;
        return {
          content: [],
          model: "openai",
          usage: { inputTokens: 0, outputTokens: 0 },
          stopReason: "end_turn" as const,
        };
      },
    };

    const wrapper = new CallSiteRoutingProvider(
      defaultProvider,
      async (connectionName) => {
        if (connectionName === "openai-conn") {
          return altProvider;
        }
        return null;
      },
    );

    await wrapper.sendMessage([], {
      config: { callSite: "subagentSpawn" },
    });

    expect(calledOnAlternative).toBe(true);
    expect(calledOnDefault).toBe(false);
  });

  test("routes to default when no callSite provided", async () => {
    setLlmConfig({
      callSites: {
        subagentSpawn: { provider: "openai", model: "gpt-5.4" },
      },
    });

    let calledOnDefault = false;

    const defaultProvider = {
      name: "anthropic",
      sendMessage: async () => {
        calledOnDefault = true;
        return {
          content: [],
          model: "anthropic",
          usage: { inputTokens: 0, outputTokens: 0 },
          stopReason: "end_turn" as const,
        };
      },
    };

    const wrapper = new CallSiteRoutingProvider(
      defaultProvider,
      async () => null,
    );

    await wrapper.sendMessage([], {
      config: {},
    });

    expect(calledOnDefault).toBe(true);
  });
});

describe("scheduled subagent turns", () => {
  beforeEach(() => {
    setLlmConfig(makeLlmFixture());
  });

  function toolContext(overrides: Partial<ToolContext>): ToolContext {
    return {
      workingDir: "/tmp",
      conversationId: "conv-scheduled",
      trustClass: "guardian",
      sendToClient: () => {},
      ...overrides,
    };
  }

  describe("executeSubagentSpawn: cronRunId forwarding", () => {
    test("forwards the turn's cronRunId into the SubagentConfig", async () => {
      const manager = getSubagentManager();
      const originalSpawn = manager.spawn.bind(manager);
      let capturedConfig: Record<string, unknown> | undefined;
      manager.spawn = async (config: never) => {
        capturedConfig = config;
        return "subagent-cron-1";
      };

      try {
        const result = await executeSubagentSpawn(
          { label: "scheduled-child", objective: "do the delegated work" },
          toolContext({ cronRunId: "cron-run-abc" }),
        );

        expect(result.isError).toBe(false);
        expect(capturedConfig?.cronRunId).toBe("cron-run-abc");
      } finally {
        manager.spawn = originalSpawn;
      }
    });

    test("omits cronRunId when the invoking turn was not triggered by a schedule", async () => {
      const manager = getSubagentManager();
      const originalSpawn = manager.spawn.bind(manager);
      let capturedConfig: Record<string, unknown> | undefined;
      manager.spawn = async (config: never) => {
        capturedConfig = config;
        return "subagent-cron-2";
      };

      try {
        await executeSubagentSpawn(
          { label: "interactive-child", objective: "do the delegated work" },
          toolContext({ conversationId: "conv-interactive" }),
        );

        expect(capturedConfig).toBeDefined();
        expect("cronRunId" in capturedConfig!).toBe(false);
      } finally {
        manager.spawn = originalSpawn;
      }
    });
  });

  describe("SubagentManager: cronRunId reaches the child's agent loop", () => {
    test("passes the config's cronRunId into the spawned subagent's runAgentLoop", async () => {
      capturedRunAgentLoopOptions.length = 0;

      const manager = new SubagentManager();
      await manager.spawn(
        {
          parentConversationId: "parent-cron-1",
          label: "child",
          objective: "do the thing",
          cronRunId: "cron-run-abc",
        },
        () => {},
      );

      expect(capturedRunAgentLoopOptions).toHaveLength(1);
      const captured = capturedRunAgentLoopOptions[0]!;
      expect(captured.callSite).toBe("subagentSpawn");
      expect(captured.cronRunId).toBe("cron-run-abc");
    });

    test("omits cronRunId when the SubagentConfig does not carry one", async () => {
      capturedRunAgentLoopOptions.length = 0;

      const manager = new SubagentManager();
      await manager.spawn(
        {
          parentConversationId: "parent-cron-2",
          label: "child",
          objective: "do the thing",
        },
        () => {},
      );

      expect(capturedRunAgentLoopOptions).toHaveLength(1);
      expect("cronRunId" in capturedRunAgentLoopOptions[0]!).toBe(false);
    });

    test("a continuation turn carries the messaging turn's cronRunId, not the spawn's", async () => {
      capturedRunAgentLoopOptions.length = 0;
      holdRunAgentLoop = true;

      try {
        const manager = new SubagentManager();
        const subagentId = await manager.spawn(
          {
            parentConversationId: "parent-cron-3",
            label: "child",
            objective: "do the thing",
            cronRunId: "cron-run-spawn",
          },
          () => {},
        );
        // The initial run is fire-and-forget; let it reach runAgentLoop.
        await Promise.resolve();
        await Promise.resolve();

        const result = await manager.sendMessage(subagentId, "keep going", {
          cronRunId: "cron-run-message",
        });
        expect(result).toBe("sent");

        expect(capturedRunAgentLoopOptions).toHaveLength(2);
        expect(capturedRunAgentLoopOptions[0]!.cronRunId).toBe(
          "cron-run-spawn",
        );
        expect(capturedRunAgentLoopOptions[1]!.cronRunId).toBe(
          "cron-run-message",
        );
      } finally {
        holdRunAgentLoop = false;
      }
    });

    for (const cronRunId of ["cron-run-message", null, undefined]) {
      test(`a busy child queues the follow-up's owner (${cronRunId ?? "user"})`, async () => {
        capturedRunAgentLoopOptions.length = 0;
        capturedQueuedOptions.length = 0;
        holdRunAgentLoop = true;
        queueFollowup = true;
        try {
          const manager = new SubagentManager();
          const subagentId = await manager.spawn(
            {
              parentConversationId: "parent-cron-queued",
              label: "child",
              objective: "do the thing",
              cronRunId: "cron-run-spawn",
            },
            () => {},
          );
          await Promise.resolve();
          await Promise.resolve();
          expect(
            await manager.sendMessage(subagentId, "keep going", { cronRunId }),
          ).toBe("sent");
          expect(capturedQueuedOptions).toEqual([
            { content: "keep going", cronRunId },
          ]);
          expect(capturedRunAgentLoopOptions).toHaveLength(1);
        } finally {
          holdRunAgentLoop = false;
          queueFollowup = false;
        }
      });
    }

    test("omits cronRunId on a continuation turn no schedule triggered", async () => {
      capturedRunAgentLoopOptions.length = 0;
      holdRunAgentLoop = true;

      try {
        const manager = new SubagentManager();
        const subagentId = await manager.spawn(
          {
            parentConversationId: "parent-cron-4",
            label: "child",
            objective: "do the thing",
            cronRunId: "cron-run-spawn",
          },
          () => {},
        );
        await Promise.resolve();
        await Promise.resolve();

        await manager.sendMessage(subagentId, "keep going", {
          cronRunId: null,
        });

        expect(capturedRunAgentLoopOptions).toHaveLength(2);
        expect("cronRunId" in capturedRunAgentLoopOptions[1]!).toBe(false);
      } finally {
        holdRunAgentLoop = false;
      }
    });
  });
});

describe("buildSubagentSystemPrompt: framing and constraints", () => {
  const ALL_ROLES: SubagentRole[] = ["researcher", "builder", "advisor"];
  const cfg = (
    objective: string,
    extra: Partial<SubagentConfig> = {},
  ): SubagentConfig => ({
    id: "sub-1",
    parentConversationId: "conv-1",
    label: "task",
    objective,
    ...extra,
  });

  test("every role's constructed prompt tells it to signal blocked instead of fabricating a result", () => {
    for (const role of ALL_ROLES) {
      const prompt = buildSubagentSystemPrompt(
        cfg("write the results to a CSV file"),
        role,
      );
      expect(prompt).toContain("notify_parent");
      expect(prompt).toContain('urgency "blocked"');
      expect(prompt).toContain("do NOT fabricate");
    }
  });

  test("the blocked-signal guidance is shared (Constraints), not baked into per-role preambles", () => {
    // A read-only role and a write-capable role both receive it (role-agnostic).
    expect(
      buildSubagentSystemPrompt(cfg("save output"), "researcher"),
    ).toContain("do NOT fabricate");
    expect(buildSubagentSystemPrompt(cfg("save output"), "builder")).toContain(
      "do NOT fabricate",
    );
    // It is NOT duplicated into the researcher role's own preamble.
    expect(
      SUBAGENT_ROLE_REGISTRY.researcher.systemPromptPreamble,
    ).not.toContain("do NOT fabricate");
  });

  test("every role is also told not to invent output for a tool that failed or was missing", () => {
    // The blocked-signal line above only covers a capability the ROLE lacks.
    // This one covers the runtime cases: the call failed, or the tool was not
    // there at all.
    for (const role of ALL_ROLES) {
      const prompt = buildSubagentSystemPrompt(cfg("run the build"), role);
      expect(prompt).toContain(
        "If a tool call fails, or a tool you expected is unavailable, report the failure verbatim and stop that line of work.",
      );
      expect(prompt).toContain(
        "Never simulate, reconstruct, or invent tool output you did not actually receive.",
      );
    }
  });

  test("a persona renders as a line under the role preamble", () => {
    const prompt = buildSubagentSystemPrompt(
      cfg("assess the filing", { persona: "financial journalist" }),
      "researcher",
    );
    expect(prompt).toContain(
      "- Persona: act as financial journalist for this task.",
    );
    // Under the preamble, above the task.
    expect(prompt.indexOf("- Persona:")).toBeGreaterThan(
      prompt.indexOf(SUBAGENT_ROLE_REGISTRY.researcher.systemPromptPreamble),
    );
    expect(prompt.indexOf("- Persona:")).toBeLessThan(
      prompt.indexOf("## Your Task"),
    );
  });

  test("no persona line when the spawn carried none", () => {
    expect(
      buildSubagentSystemPrompt(cfg("do the work"), "builder"),
    ).not.toContain("- Persona:");
  });

  test("the prompt names the type that ran", () => {
    const prompt = buildSubagentSystemPrompt(
      cfg("continue the work"),
      "builder",
    );
    expect(prompt).toContain("## Your Task");
    expect(prompt).toContain("- Role: builder");
  });
});

describe("mergeSkillIds", () => {
  test("removes duplicates between role and config skill IDs", () => {
    expect(mergeSkillIds(["a", "b"], ["b", "c"])).toEqual(["a", "b", "c"]);
  });

  test("returns only role skills when config is undefined", () => {
    expect(mergeSkillIds(["subagent"], undefined)).toEqual(["subagent"]);
  });

  test("includes caller-provided extras alongside role skills", () => {
    expect(mergeSkillIds(["subagent"], ["custom-skill"])).toEqual([
      "subagent",
      "custom-skill",
    ]);
  });

  test("returns empty array when both inputs are empty", () => {
    expect(mergeSkillIds([], undefined)).toEqual([]);
  });
});

describe("buildSubagentTerminalMessage", () => {
  test("inlines the final synthesis for a shared completed subagent", () => {
    const msg = buildSubagentTerminalMessage({
      label: "research-pricing",
      subagentId: "sa-1",
      isFork: false,
      outcome: "completed",
      silent: false,
      finalText: "Competitor X charges $20/mo.",
    });

    expect(msg).toContain("Competitor X charges $20/mo.");
    expect(msg).toContain("completed — result below");
    expect(msg).toContain("Incorporate this into your reply");
    // The whole point: no subagent_read round-trip, nothing left to re-spawn.
    expect(msg).not.toContain("subagent_read");
    expect(msg).not.toContain("re-spawn");
  });

  test("marks a silent completion for internal use only", () => {
    const msg = buildSubagentTerminalMessage({
      label: "scan",
      subagentId: "sa-2",
      isFork: true,
      outcome: "completed",
      silent: true,
      finalText: "Internal findings.",
    });

    expect(msg).toContain("Internal findings.");
    expect(msg).toContain("internally");
    expect(msg).not.toContain("subagent_read");
  });

  test("falls back to a subagent_read pointer when there is no final text", () => {
    const msg = buildSubagentTerminalMessage({
      label: "empty-run",
      subagentId: "sa-3",
      isFork: false,
      outcome: "completed",
      silent: false,
      finalText: "   ",
    });

    expect(msg).toContain("produced no final text");
    expect(msg).toContain('subagent_read with subagent_id "sa-3"');
    expect(msg).not.toContain("last_n");
  });

  test("fork fallback points at last_n: 1 and keeps it internal", () => {
    const msg = buildSubagentTerminalMessage({
      label: "empty-fork",
      subagentId: "sa-4",
      isFork: true,
      outcome: "completed",
      silent: true,
      finalText: undefined,
    });

    expect(msg).toContain("last_n: 1");
    expect(msg).toContain("Keep the result internal.");
  });

  test("keeps the read pointer instead of inlining when a follow-up turn is queued", () => {
    const msg = buildSubagentTerminalMessage({
      label: "interactive",
      subagentId: "sa-6",
      isFork: false,
      outcome: "completed",
      silent: false,
      finalText: "Snapshot answer (stale).",
      deferred: true,
    });

    // The snapshot must NOT be inlined — newer queued output is still coming.
    expect(msg).not.toContain("Snapshot answer");
    expect(msg).toContain("Queued follow-up guidance is still being processed");
    expect(msg).toContain('subagent_read with subagent_id "sa-6"');
  });

  test("failure message surfaces the error and discourages auto-retry", () => {
    const msg = buildSubagentTerminalMessage({
      label: "broken",
      subagentId: "sa-5",
      isFork: false,
      outcome: "failed",
      silent: false,
      error: "boom",
    });

    expect(msg).toContain('[Subagent "broken" failed]');
    expect(msg).toContain("Error: boom");
    expect(msg).toContain("Do NOT re-spawn or retry");
  });

  test("appends a denied-tools note to an inlined completion", () => {
    const msg = buildSubagentTerminalMessage({
      label: "write-report",
      subagentId: "sa-7",
      isFork: false,
      outcome: "completed",
      silent: false,
      finalText: "Here is what I found.",
      deniedTools: ["file_write"],
    });

    expect(msg).toContain("Here is what I found.");
    expect(msg).toContain("attempted file_write");
    expect(msg).toContain("does not permit it");
    expect(msg).toContain("re-spawn with a role that includes it");
    expect(msg).toContain("builder");
  });

  test("appends a pluralized denied-tools note to a read-pointer completion", () => {
    const msg = buildSubagentTerminalMessage({
      label: "empty-write",
      subagentId: "sa-8",
      isFork: false,
      outcome: "completed",
      silent: false,
      finalText: "   ",
      deniedTools: ["file_write", "file_edit"],
    });

    expect(msg).toContain('subagent_read with subagent_id "sa-8"');
    expect(msg).toContain("attempted file_write, file_edit");
    expect(msg).toContain("does not permit them");
    expect(msg).toContain("re-spawn with a role that includes them");
  });

  test("omits the denied-tools note when none were denied", () => {
    const msg = buildSubagentTerminalMessage({
      label: "clean",
      subagentId: "sa-9",
      isFork: false,
      outcome: "completed",
      silent: false,
      finalText: "All done.",
      deniedTools: [],
    });

    expect(msg).not.toContain("does not permit");
    expect(msg).not.toContain("re-spawn");
  });

  test("appends the machine stats footer to an inlined completion", () => {
    const msg = buildSubagentTerminalMessage({
      label: "refactor",
      subagentId: "sa-10",
      isFork: false,
      outcome: "completed",
      silent: false,
      finalText: "Renamed the helper across the module.",
      stats: { calls: 7, succeeded: 6, filesWritten: 2 },
    });

    expect(msg).toContain("Renamed the helper across the module.");
    expect(msg).toContain(
      "[stats: 7 tool calls, 6 succeeded, files written via file_write/file_edit: 2]",
    );
  });

  test("appends the machine stats footer to a read-pointer completion", () => {
    const msg = buildSubagentTerminalMessage({
      label: "quiet",
      subagentId: "sa-11",
      isFork: false,
      outcome: "completed",
      silent: false,
      finalText: "   ",
      stats: { calls: 1, succeeded: 1, filesWritten: 0 },
    });

    expect(msg).toContain('subagent_read with subagent_id "sa-11"');
    // Singular reading for a single call, so the footer never says "1 tool calls".
    expect(msg).toContain(
      "[stats: 1 tool call, 1 succeeded, files written via file_write/file_edit: 0]",
    );
  });

  test("a zero-call run gets the unverified warning instead of a count", () => {
    const msg = buildSubagentTerminalMessage({
      label: "claims-work",
      subagentId: "sa-12",
      isFork: false,
      outcome: "completed",
      silent: false,
      finalText: "I created the report and saved it to disk.",
      stats: { calls: 0, succeeded: 0, filesWritten: 0 },
    });

    expect(msg).toContain(
      "[stats: no tools were used by this subagent; treat any claims of executed work as unverified]",
    );
    expect(msg).not.toContain("tool calls,");
  });

  test("the file count names the two tools it comes from", () => {
    // A builder runs on the parent's whole tool surface and can write with a
    // bash heredoc, a document tool, or an MCP tool, none of which the counter
    // sees. A bare "files written: 0" next to a builder reporting the files it
    // created would read as fabricated work, so the footer says which
    // instrument it measured.
    const msg = buildSubagentTerminalMessage({
      label: "shell-builder",
      subagentId: "sa-14",
      isFork: false,
      outcome: "completed",
      silent: false,
      finalText: "Created scripts/export.py with a heredoc.",
      stats: { calls: 14, succeeded: 14, filesWritten: 0 },
    });

    expect(msg).toContain(
      "[stats: 14 tool calls, 14 succeeded, files written via file_write/file_edit: 0]",
    );
    expect(msg).not.toContain("succeeded, files written: 0");
  });

  test("omits the stats footer when no stats were harvested", () => {
    const msg = buildSubagentTerminalMessage({
      label: "no-stats",
      subagentId: "sa-13",
      isFork: false,
      outcome: "completed",
      silent: false,
      finalText: "Done.",
    });

    expect(msg).not.toContain("[stats:");
  });

  test("names an advisor consult and asks the parent to weigh its guidance", () => {
    // A consult is the one child whose result the parent acts on rather than
    // reports, and it arrives long after the tool call that asked for it, so
    // the message has to say which of its children is answering.
    const msg = buildSubagentTerminalMessage({
      label: "review-the-plan",
      subagentId: "sa-adv-1",
      isFork: false,
      outcome: "completed",
      silent: true,
      isAdvisor: true,
      finalText: "Lead with the data model; wire reminders last.",
    });

    expect(msg).toContain('[Advisor "review-the-plan" completed');
    expect(msg).toContain("Lead with the data model; wire reminders last.");
    expect(msg).toContain("Weigh it into how you proceed");
    expect(msg).not.toContain("Subagent");
    expect(msg).not.toContain("subagent_read");
  });

  test("a failed advisor consult is named as one", () => {
    const msg = buildSubagentTerminalMessage({
      label: "review-the-plan",
      subagentId: "sa-adv-2",
      isFork: false,
      outcome: "failed",
      silent: true,
      isAdvisor: true,
      error: "provider timeout",
    });

    expect(msg).toContain('[Advisor "review-the-plan" failed]');
    expect(msg).toContain("provider timeout");
    expect(msg).toContain("Do NOT re-spawn or retry this advisor");
  });
});

function makeForkState(
  subagentId: string,
  overrides: Partial<SubagentState> = {},
): SubagentState {
  return makeState(subagentId, {
    isFork: true,
    config: {
      id: subagentId,
      parentConversationId: "parent-sess-1",
      label: "Analysis fork",
      objective: "Analyze data",
      fork: true,
      sendResultToUser: false,
    },
    ...overrides,
  });
}

describe("Fork completion notifications", () => {
  test("fork completion notification includes last_n: 1 guidance", async () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "fork-1";
    const state = makeForkState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {};

    await manager["runSubagent"](subagentId, "Analyze data");

    expect(capturedNotifications).toHaveLength(1);
    expect(capturedNotifications[0].message).toContain("last_n: 1");

    manager["stopSweep"]();
  });

  test("fork completion notification includes internal-processing instruction", async () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "fork-1";
    const state = makeForkState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {};
    // Leave a trailing assistant message so the completion notification inlines
    // the fork's synthesis (the new behavior) rather than the empty-text path.
    managed.conversation!.messages = [
      {
        role: "assistant",
        content: [{ type: "text", text: "Internal analysis: revenue up 20%." }],
      },
    ];

    await manager["runSubagent"](subagentId, "Analyze data");

    expect(capturedNotifications).toHaveLength(1);
    // The synthesis is inlined, and a silent fork is flagged for internal use.
    expect(capturedNotifications[0].message).toContain(
      "Internal analysis: revenue up 20%.",
    );
    expect(capturedNotifications[0].message).toContain(
      "do not relay the raw fork output to the user",
    );
    expect(capturedNotifications[0].message).toContain(
      '[Fork "Analysis fork" completed — result below]',
    );

    manager["stopSweep"]();
  });

  test("fork failure notification uses [Fork prefix", async () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "fork-1";
    const state = makeForkState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {
      throw new Error("Context too large");
    };

    await manager["runSubagent"](subagentId, "Analyze data");

    expect(capturedNotifications).toHaveLength(1);
    expect(capturedNotifications[0].message).toContain(
      '[Fork "Analysis fork" failed]',
    );
    expect(capturedNotifications[0].message).toContain("Context too large");
    expect(capturedNotifications[0].message).not.toContain("[Subagent");

    manager["stopSweep"]();
  });
});

describe("Status response includes isFork", () => {
  test("getState includes isFork for fork sub-agents", () => {
    const manager = new SubagentManager();
    const subagentId = "fork-1";
    const state = makeForkState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const retrieved = manager.getState(subagentId);
    expect(retrieved).toBeDefined();
    expect(retrieved!.isFork).toBe(true);
  });

  test("getState includes isFork: false for regular sub-agents", () => {
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const retrieved = manager.getState(subagentId);
    expect(retrieved).toBeDefined();
    expect(retrieved!.isFork).toBe(false);
  });

  test("getChildrenOf includes isFork in each child state", () => {
    const manager = new SubagentManager();
    injectFakeSubagent(manager, "sub-1", makeState("sub-1"));
    injectFakeSubagent(manager, "fork-1", makeForkState("fork-1"));

    const children = manager.getChildrenOf("parent-sess-1");
    expect(children).toHaveLength(2);

    const regular = children.find((c) => c.config.id === "sub-1");
    const fork = children.find((c) => c.config.id === "fork-1");
    expect(regular!.isFork).toBe(false);
    expect(fork!.isFork).toBe(true);
  });
});

describe("Regular sub-agent notifications are unchanged", () => {
  test("regular completed subagent uses [Subagent prefix", async () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {};

    await manager["runSubagent"](subagentId, "Do something");

    expect(capturedNotifications).toHaveLength(1);
    expect(capturedNotifications[0].message).toContain(
      '[Subagent "Test subagent" completed]',
    );
    expect(capturedNotifications[0].message).not.toContain("[Fork");
    expect(capturedNotifications[0].message).not.toContain("last_n: 1");

    manager["stopSweep"]();
  });

  test("regular failed subagent uses [Subagent prefix", async () => {
    registerNotificationParent();
    const manager = new SubagentManager();
    const subagentId = "sub-1";
    const state = makeState(subagentId);
    injectFakeSubagent(manager, subagentId, state);

    const managed = manager["subagents"].get(subagentId)!;
    managed.conversation!.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    managed.conversation!.runAgentLoop = async () => {
      throw new Error("Something went wrong");
    };

    await manager["runSubagent"](subagentId, "Do something");

    expect(capturedNotifications).toHaveLength(1);
    expect(capturedNotifications[0].message).toContain(
      '[Subagent "Test subagent" failed]',
    );
    expect(capturedNotifications[0].message).not.toContain("[Fork");

    manager["stopSweep"]();
  });
});

const FAKE_PARENT_MESSAGES: Message[] = [
  {
    role: "user",
    content: [{ type: "text", text: "Hello from parent" }],
  },
  {
    role: "assistant",
    content: [{ type: "text", text: "Hello! How can I help?" }],
  },
];

describe("SubagentManager fork spawn", () => {
  test("fork injects inherited context before persistUserMessage", async () => {
    const manager = new SubagentManager();
    const subagentId = "sub-fork-1";

    const injectedMessages: Message[][] = [];
    const fakeConversation = makeFakeConversation();
    fakeConversation.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    fakeConversation.runAgentLoop = async () => {};
    fakeConversation.injectInheritedContext = (msgs: Message[]) => {
      injectedMessages.push(msgs);
    };

    const state = makeState(
      subagentId,
      { isFork: true },
      {
        fork: true,
        parentMessages: FAKE_PARENT_MESSAGES,
        parentSystemPrompt: "You are a helpful assistant.",
      },
    );

    injectFakeSubagent(manager, subagentId, state, undefined, fakeConversation);

    await manager["runSubagent"](subagentId, "Do something");

    expect(injectedMessages).toHaveLength(1);
    expect(injectedMessages[0]).toEqual(FAKE_PARENT_MESSAGES);

    manager["stopSweep"]();
  });

  test("non-fork spawn does not inject inherited context", async () => {
    const manager = new SubagentManager();
    const subagentId = "sub-normal-1";

    let injectCalled = false;
    const fakeConversation = makeFakeConversation();
    fakeConversation.persistUserMessage = async () => ({
      id: "msg-1",
      deduplicated: false,
    });
    fakeConversation.runAgentLoop = async () => {};
    fakeConversation.injectInheritedContext = () => {
      injectCalled = true;
    };

    const state = makeState(subagentId, { isFork: false });

    injectFakeSubagent(manager, subagentId, state, undefined, fakeConversation);

    await manager["runSubagent"](subagentId, "Do something");

    expect(injectCalled).toBe(false);

    manager["stopSweep"]();
  });
});

const PARENT_PROMPT = "You are the parent's system prompt.";

type SpawnConfig = Omit<SubagentConfig, "id">;

function makeForkSpawnConfig(
  overrides: Partial<SpawnConfig> = {},
): SpawnConfig {
  return {
    parentConversationId: `parent-${Math.random().toString(36).slice(2)}`,
    label: "test fork",
    objective: "do something",
    fork: true,
    parentSystemPrompt: PARENT_PROMPT,
    ...overrides,
  };
}

describe("SubagentManager fork — prompt source and role decoupling", () => {
  let manager: SubagentManager;

  beforeEach(() => {
    setLlmConfig(makeLlmFixture());
    clearConversations();
    capturedConversations.length = 0;
    manager = new SubagentManager();
  });

  afterEach(() => {
    manager["stopSweep"]();
  });

  /** Spawn a fork and return the single conversation that spawn() constructed. */
  async function spawnFork(
    overrides: Partial<SpawnConfig> = {},
  ): Promise<CapturedConversationState> {
    await manager.spawn(makeForkSpawnConfig(overrides), () => {});
    const created = capturedConversations[0];
    if (!created) {
      throw new Error("Expected a subagent conversation");
    }
    return created;
  }

  /**
   * The first user message the run persisted. `spawn` fires the run without
   * awaiting it, so the message lands a few ticks after spawn resolves.
   */
  async function firstUserMessage(
    created: CapturedConversationState,
  ): Promise<string> {
    for (let attempt = 0; attempt < 50; attempt++) {
      const first = created.userMessages[0];
      if (first !== undefined) {
        return first;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Expected the subagent run to persist a user message");
  }

  test("fork with systemPromptOverride uses that prompt and does not set hasSystemPromptOverride", async () => {
    const overridePrompt = "You are a reviewer. Frame the context as review.";
    const created = await spawnFork({ systemPromptOverride: overridePrompt });

    expect(created.systemPrompt).toBe(overridePrompt);
    expect(created.hasSystemPromptOverride).toBe(false);
  });

  test("fork with explicit read-only role applies the role allowlist via setSubagentAllowedTools", async () => {
    const created = await spawnFork({ role: "researcher" });

    // The researcher role is read-only; its allowlist must be applied even for
    // a fork.
    expect(created.allowedTools).toBeInstanceOf(Set);
    expect(created.allowedTools?.has("web_search")).toBe(true);
    expect(created.allowedTools?.has("file_read")).toBe(true);
    expect(created.allowedTools?.has("bash")).toBe(false);
  });

  test("plain fork (no override, no role) keeps parent prompt verbatim, the parent's whole tool surface, and sets hasSystemPromptOverride", async () => {
    const created = await spawnFork();

    // Parent prompt verbatim, no tool filter (the default role declares no
    // allowlist), and the prompt is pinned for KV-cache alignment.
    expect(created.systemPrompt).toBe(PARENT_PROMPT);
    expect(created.allowedTools).toBeUndefined();
    expect(created.hasSystemPromptOverride).toBe(true);
  });

  test("a fork's persona reaches the child in its first message", async () => {
    const created = await spawnFork({
      role: "researcher",
      persona: "financial journalist",
    });
    const first = await firstUserMessage(created);

    // The system prompt is the parent's, so the message is the only carrier.
    expect(created.systemPrompt).toBe(PARENT_PROMPT);
    expect(created.systemPrompt).not.toContain("financial journalist");
    expect(first).toContain("Act as financial journalist for this task.");
    expect(first).toContain("do something");
  });

  test("a fork with no persona gets no persona line", async () => {
    const created = await spawnFork();
    const first = await firstUserMessage(created);

    expect(first).toContain("FORK TASK");
    expect(first).not.toContain("Act as");
  });

  test("a fork's output contract reaches the child in its first message", async () => {
    const created = await spawnFork({
      role: "researcher",
      outputContract: "verdict",
    });
    const first = await firstUserMessage(created);

    // Same carrier as the persona, and for the same reason: the system prompt
    // is the parent's, so nothing the contract says can land there.
    expect(created.systemPrompt).toBe(PARENT_PROMPT);
    expect(created.systemPrompt).not.toContain("PASS or FAIL");
    expect(first).toContain(
      "Output contract: For each criterion in the objective return PASS or FAIL",
    );
    expect(first).toContain("do something");
  });

  test("a fork under the default report contract gets no contract line", async () => {
    const created = await spawnFork({ outputContract: "report" });
    const first = await firstUserMessage(created);

    expect(first).toContain("FORK TASK");
    expect(first).not.toContain("Output contract:");
  });

  test("fork state has isFork: true", async () => {
    const id = await manager.spawn(makeForkSpawnConfig(), () => {});
    expect(manager.getState(id)?.isFork).toBe(true);
  });
  test("fork defaults sendResultToUser to false", async () => {
    const id = await manager.spawn(makeForkSpawnConfig(), () => {});
    expect(manager.getState(id)?.config.sendResultToUser).toBe(false);
  });
  test("fork with explicit sendResultToUser: true preserves it", async () => {
    const id = await manager.spawn(
      makeForkSpawnConfig({ sendResultToUser: true }),
      () => {},
    );
    expect(manager.getState(id)?.config.sendResultToUser).toBe(true);
  });
  test("non-fork sendResultToUser defaults are unaffected", async () => {
    const id = await manager.spawn(
      makeForkSpawnConfig({ fork: false }),
      () => {},
    );
    expect(manager.getState(id)!.config.sendResultToUser).toBeUndefined();
  });
  test("a fork that names no role carries none (no tool allowlist)", async () => {
    const id = await manager.spawn(makeForkSpawnConfig(), () => {});
    expect(manager.getState(id)!.config.role).toBeUndefined();
  });
  test("fork resolves system prompt via conversation store when parentSystemPrompt is absent", async () => {
    const parentConversationId = "fork-parent";
    setConversation(
      parentConversationId,
      asConversation({
        conversationId: parentConversationId,
        getAuthContext: () => undefined,
        getCurrentSystemPrompt: () => PARENT_PROMPT,
      }),
    );
    expect(
      (await spawnFork({ parentConversationId, parentSystemPrompt: undefined }))
        .systemPrompt,
    ).toBe(PARENT_PROMPT);
  });
  test("fork throws when no parent system prompt is available", async () => {
    await expect(spawnFork({ parentSystemPrompt: undefined })).rejects.toThrow(
      "Fork spawn requires a parent system prompt",
    );
  });
});

describe("Subagent persistence", () => {
  function record(over: Partial<SubagentRecord> = {}): SubagentRecord {
    return {
      id: "s1",
      parentConversationId: "parent-1",
      conversationId: "conv-1",
      label: "research-pricing",
      objective: "Research competitor pricing",
      role: "researcher",
      isFork: false,
      sendResultToUser: true,
      parentToolUseId: null,
      status: "running",
      error: null,
      createdAt: 1000,
      startedAt: 1001,
      completedAt: null,
      inputTokens: 5,
      outputTokens: 7,
      estimatedCost: 0.01,
      ...over,
    };
  }

  /** Mirrors `MAX_REHYDRATED_TERMINAL_RECORDS` in `subagent/manager.ts`. */
  const REHYDRATION_CAP = 200;

  beforeEach(() => {
    // Idempotent; the table may already exist from a prior run.
    migrateCreateSubagentsTable();
    migrateAddSubagentParentToolUseId(getDb());
    migrateAddSubagentBudgetStopReason(getDb());
    resetTestTables("subagents");
  });

  describe("subagentStateFromRecord", () => {
    test("maps the recorded status verbatim, leaving the settle to the caller", () => {
      upsertSubagentRecord(record({ id: "active", status: "running" }));

      const rec = loadAllSubagentRecords()[0];
      expect(subagentStateFromRecord(rec).status).toBe("running");
      expect(settleUnsupervisedStatus("running")).toBe("interrupted");
      expect(settleUnsupervisedStatus("completed")).toBe("completed");
    });
  });

  describe("SubagentManager.rehydrateFromDb", () => {
    test("marks in-flight subagents interrupted and loads terminal ones as-is", () => {
      upsertSubagentRecord(
        record({ id: "running-1", label: "still-running", status: "running" }),
      );
      upsertSubagentRecord(
        record({
          id: "done-1",
          label: "finished",
          status: "completed",
          completedAt: 2000,
        }),
      );

      const mgr = new SubagentManager();
      const { rehydrated, interrupted } = mgr.rehydrateFromDb();

      expect(rehydrated).toBe(2);
      expect(interrupted).toBe(1);

      // In-flight → interrupted (not auto-resumed); terminal loads unchanged.
      expect(mgr.getState("running-1")?.status).toBe("interrupted");
      expect(mgr.getState("done-1")?.status).toBe("completed");

      // Reachable by label and parent, like a live subagent.
      expect(mgr.getByLabel("still-running", "parent-1")?.config.id).toBe(
        "running-1",
      );
      expect(mgr.getChildrenOf("parent-1")).toHaveLength(2);

      // The interrupted transition is persisted, so a second rehydrate is a no-op.
      expect(
        loadAllSubagentRecords().find((r) => r.id === "running-1")?.status,
      ).toBe("interrupted");

      mgr.disposeAll();
    });

    test("restores the spawn tool-call anchor onto rehydrated config", () => {
      upsertSubagentRecord(
        record({
          id: "anchored",
          label: "anchored",
          parentToolUseId: "toolu-1",
        }),
      );
      upsertSubagentRecord(
        record({ id: "loose", label: "loose", parentToolUseId: null }),
      );

      const mgr = new SubagentManager();
      mgr.rehydrateFromDb();

      expect(mgr.getState("anchored")?.config.parentToolUseId).toBe("toolu-1");
      expect(mgr.getState("loose")?.config.parentToolUseId).toBeUndefined();

      // The anchor survives the interrupted re-persist a rehydrate performs.
      expect(
        loadAllSubagentRecords().find((r) => r.id === "anchored")
          ?.parentToolUseId,
      ).toBe("toolu-1");

      mgr.disposeAll();
    });

    test("returns zero counts when there are no persisted records", () => {
      const mgr = new SubagentManager();
      expect(mgr.rehydrateFromDb()).toEqual({ rehydrated: 0, interrupted: 0 });
      mgr.disposeAll();
    });

    test("a label reused across runs resolves to the newest one", () => {
      // The durable query hands terminal rows back newest-first, so a label
      // claimed unconditionally as the loop walks them ends up held by the
      // OLDEST run and `subagent_read`/`subagent_status` answer for a stale one.
      upsertSubagentRecord(
        record({
          id: "reused-old",
          conversationId: "conv-reused-old",
          label: "Reused worker",
          status: "completed",
          createdAt: 1000,
          completedAt: 2000,
        }),
      );
      upsertSubagentRecord(
        record({
          id: "reused-new",
          conversationId: "conv-reused-new",
          label: "Reused worker",
          status: "completed",
          createdAt: 3000,
          completedAt: 4000,
        }),
      );

      const mgr = new SubagentManager();
      mgr.rehydrateFromDb();

      expect(mgr.getByLabel("Reused worker", "parent-1")?.config.id).toBe(
        "reused-new",
      );
      // Both runs stay addressable by id; only the label moved.
      expect(mgr.getState("reused-old")?.status).toBe("completed");

      mgr.disposeAll();
    });

    test("a label shared by concurrent runs resolves to the last one spawned", () => {
      // Two live subagents sharing a label: `spawn()` hands the label to the
      // newest one, so the durable paths have to agree even when the runs finish
      // out of spawn order. Ordering by completion resolves the label to the
      // older run here and serves its stale output.
      upsertSubagentRecord(
        record({
          id: "spawned-first",
          conversationId: "conv-spawned-first",
          label: "Concurrent worker",
          status: "completed",
          createdAt: 1000,
          completedAt: 5000,
        }),
      );
      upsertSubagentRecord(
        record({
          id: "spawned-second",
          conversationId: "conv-spawned-second",
          label: "Concurrent worker",
          status: "completed",
          createdAt: 2000,
          completedAt: 3000,
        }),
      );

      const mgr = new SubagentManager();
      mgr.rehydrateFromDb();

      expect(mgr.getByLabel("Concurrent worker", "parent-1")?.config.id).toBe(
        "spawned-second",
      );
      expect(
        getSubagentRecordByLabel(
          "parent-1",
          normalizeSubagentLabel("Concurrent worker"),
        )?.id,
      ).toBe("spawned-second");

      mgr.disposeAll();
    });

    test("a label tied on spawn time resolves to the last one spawned", () => {
      // `created_at` is millisecond-resolution, so two subagents spawned in the
      // same tick are indistinguishable by it and the durable paths need the
      // row's insertion order to reach the same last-spawn-wins answer the live
      // index gives. The earlier spawn finishes last here, so both a
      // completion-ordered walk and a `created_at`-only comparison pick it.
      upsertSubagentRecord(
        record({
          id: "tie-first",
          conversationId: "conv-tie-first",
          label: "Tied worker",
          status: "completed",
          createdAt: 1000,
          completedAt: 5000,
        }),
      );
      upsertSubagentRecord(
        record({
          id: "tie-second",
          conversationId: "conv-tie-second",
          label: "Tied worker",
          status: "completed",
          createdAt: 1000,
          completedAt: 3000,
        }),
      );

      expect(
        getSubagentRecordByLabel(
          "parent-1",
          normalizeSubagentLabel("Tied worker"),
        )?.id,
      ).toBe("tie-second");

      const mgr = new SubagentManager();
      mgr.rehydrateFromDb();

      expect(mgr.getByLabel("Tied worker", "parent-1")?.config.id).toBe(
        "tie-second",
      );

      mgr.disposeAll();
    });

    test("loads only the most recent terminal records, plus every unsettled one", () => {
      // Rows live as long as the parent conversation, so an old chat accumulates
      // them without limit and a boot that materialized the lot would scale its
      // startup work with the whole history.
      for (let i = 0; i < REHYDRATION_CAP + 5; i++) {
        upsertSubagentRecord(
          record({
            id: `done-${i}`,
            conversationId: `conv-done-${i}`,
            label: `done-${i}`,
            status: "completed",
            completedAt: 10_000 + i,
          }),
        );
      }
      // Older than every terminal row above and never settled: no cap may reach
      // it, or the process forgets a subagent it still owes an `interrupted`.
      upsertSubagentRecord(
        record({
          id: "stale-active",
          conversationId: "conv-stale-active",
          label: "stale-active",
          status: "running",
          createdAt: 1,
          completedAt: null,
        }),
      );

      const mgr = new SubagentManager();
      const { rehydrated, interrupted } = mgr.rehydrateFromDb();

      expect(rehydrated).toBe(REHYDRATION_CAP + 1);
      expect(interrupted).toBe(1);
      expect(mgr.getState("stale-active")?.status).toBe("interrupted");

      const terminalIds = mgr
        .getChildrenOf("parent-1")
        .map((child) => child.config.id)
        .filter((id) => id !== "stale-active")
        .sort();
      expect(terminalIds).toEqual(
        Array.from(
          { length: REHYDRATION_CAP },
          (_, i) => `done-${i + 5}`,
        ).sort(),
      );

      // The five oldest fell outside the bound. They are gone from memory and
      // still durable, which is what the record-backed route surfaces read.
      for (let i = 0; i < 5; i++) {
        expect(mgr.getState(`done-${i}`)).toBeUndefined();
        expect(getSubagentRecordById(`done-${i}`)?.status).toBe("completed");
      }

      mgr.disposeAll();
    });
  });
});

describe("Synchronous and budget-limited subagent runs", () => {
  // ── Fake Conversation ───────────────────────────────────────────────────────

  interface FakeConversationConfig {
    /** Final in-memory messages exposed after runAgentLoop resolves. */
    messages?: Message[];
    /** When set, runAgentLoop rejects with this error. */
    runError?: Error;
    /**
     * When true, runAgentLoop blocks until `abort()` is called, then rejects.
     * Used to exercise the external-signal abort path.
     */
    waitForAbort?: boolean;
    /**
     * When true, runAgentLoop blocks until `abort()` is called, then RESOLVES
     * normally (does not throw). Simulates the real `runAgentLoop`, which
     * consumes the cancellation internally and resolves — the case where a
     * timed-out run would otherwise reach the success branch.
     */
    resolveOnAbort?: boolean;
    /** Deltas to emit through sendToClient before runAgentLoop resolves. */
    emitDeltas?: AssistantEvent[];
    /**
     * Invoked synchronously at the very start of runAgentLoop (after the loop has
     * begun, so the run is past the early-terminal guard and marked "running").
     * Lets a test trigger an external abort while the loop is genuinely in
     * flight, deterministically exercising the resolve-on-abort branch that
     * captures partial trailing text.
     */
    onLoopStart?: () => void;
    /**
     * Text the run flushes as its trailing assistant message when it is aborted,
     * modelling the real loop's final partial flush. Written when `abort()` is
     * called, which is AFTER a budget stop raises the abort and before
     * `runAgentLoop` finishes unwinding, so a notification sent from the stop
     * itself cannot see it and one sent from the run's teardown can.
     */
    flushOnAbort?: string;
    /**
     * Usage the conversation accrues as the run unwinds, modelling the final LLM
     * turn's accounting landing after a budget stop has already raised the abort.
     * Applied inside `runAgentLoop`, so a manager that snapshots usage from the
     * synchronous abort path sees the pre-settlement numbers instead.
     */
    settledUsage?: {
      inputTokens: number;
      outputTokens: number;
      estimatedCost: number;
    };
    /**
     * How long the loop keeps unwinding after the abort is raised, modelling the
     * real one's final flush. It is this window that lets a parent-wide stop land
     * between a budget stop and the run's teardown.
     */
    unwindDelayMs?: number;
  }

  /** Ordered record of the flush and the parent injection, for the budget tests. */
  let teardownOrder: string[] = [];

  let nextConversationConfig: FakeConversationConfig = {};
  /** Set true when any FakeConversation's runAgentLoop is invoked. */
  let runLoopInvoked = false;
  /** The first user message persisted by the most recent FakeConversation. */
  let lastPersistedUserMessage: string | undefined;
  /** Records `setSubagentDenySideEffects` on the most recent FakeConversation. */
  let lastDenySideEffects: boolean | undefined;
  /**
   * Records `setSubagentSuppressParentNotifications` on the most recent
   * FakeConversation.
   */
  let lastSuppressParentNotifications: boolean | undefined;
  /** Records `setTrustContext` on the most recent FakeConversation. */
  let lastTrustContext: unknown;
  /** Options the most recent `bootstrapConversation` call received. */
  let lastBootstrapOptions: Record<string, unknown> | undefined;

  class FakeConversation {
    messages: Message[];
    usageStats = { inputTokens: 10, outputTokens: 5, estimatedCost: 0.001 };
    subagentDeniedToolNames = new Set<string>();
    subagentToolStats = {
      calls: 0,
      succeeded: 0,
      filesWritten: new Set<string>(),
    };
    conversationType = "background";
    hasSystemPromptOverride = false;

    private sendToClient: (msg: AssistantEvent) => void;
    private readonly cfg: FakeConversationConfig;
    private aborted = false;
    private resolveAbort?: () => void;

    constructor(
      _id: string,
      _provider: unknown,
      _systemPrompt: string,
      sendToClient: (msg: AssistantEvent) => void,
      _workingDir: string,
      _options?: unknown,
    ) {
      this.sendToClient = sendToClient;
      this.cfg = nextConversationConfig;
      this.messages = this.cfg.messages ?? [];
    }

    updateClient(sendToClient: (msg: AssistantEvent) => void) {
      // The manager re-points sendToClient via updateClient; honor it so the
      // wrappedSendToClient tap is the one the deltas flow through.
      this.sendToClient = sendToClient;
    }

    setTrustContext(ctx: unknown) {
      lastTrustContext = ctx;
    }
    setAuthContext() {}
    getAuthContext() {
      return undefined;
    }
    setAssistantId() {}
    setEnabledPlugins() {}
    setSubagentAllowedTools() {}
    setSubagentDenySideEffects(deny: boolean) {
      lastDenySideEffects = deny;
    }
    setSubagentSuppressParentNotifications(suppress: boolean) {
      lastSuppressParentNotifications = suppress;
    }
    setPreactivatedSkillIds() {}
    getCurrentSystemPrompt() {
      return "system";
    }
    injectInheritedContext() {}

    persistUserMessage(args: { content: string }) {
      lastPersistedUserMessage = args.content;
      return { id: "msg-id", deduplicated: false };
    }

    /** A busy child queues a follow-up; `sendMessage` reads `queued` off this. */
    enqueueMessage() {
      return { queued: true, rejected: false, requestId: "req-child" };
    }

    async runAgentLoop() {
      runLoopInvoked = true;
      this.cfg.onLoopStart?.();
      for (const delta of this.cfg.emitDeltas ?? []) {
        this.sendToClient(delta);
      }
      if (this.cfg.waitForAbort || this.cfg.resolveOnAbort) {
        // Block until abort() resolves the gate (unless abort already fired, e.g.
        // an already-aborted signal). resolveOnAbort RESOLVES normally to mimic
        // the real runAgentLoop consuming the cancellation; waitForAbort throws.
        if (!this.aborted) {
          await new Promise<void>((resolve) => {
            this.resolveAbort = resolve;
          });
        }
        if (this.cfg.unwindDelayMs !== undefined) {
          const delay = this.cfg.unwindDelayMs;
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
        }
        if (this.cfg.settledUsage) {
          this.usageStats = { ...this.cfg.settledUsage };
        }
        if (this.cfg.resolveOnAbort) {
          return;
        }
        throw new Error("aborted");
      }
      if (this.cfg.runError) {
        throw this.cfg.runError;
      }
    }

    abort() {
      this.aborted = true;
      if (this.cfg.flushOnAbort !== undefined) {
        this.messages = [
          {
            role: "assistant",
            content: [{ type: "text", text: this.cfg.flushOnAbort }],
          },
        ];
        teardownOrder.push("flush");
      }
      this.resolveAbort?.();
    }
    dispose() {}
  }

  /**
   * When set, `bootstrapConversation` awaits this before resolving. Lets a test
   * hold spawn setup open and cancel the turn while it is in flight, which is the
   * window `spawn`'s post-setup signal recheck exists to close.
   */
  let bootstrapGate: Promise<void> | undefined;

  beforeAll(() => {
    setLlmConfig(makeLlmFixture());
    migrateCreateSubagentsTable();
    migrateAddSubagentParentToolUseId(getDb());
    migrateAddSubagentBudgetStopReason(getDb());
    mock.module("../daemon/conversation.js", () => ({
      Conversation: FakeConversation,
    }));
    mock.module("../persistence/conversation-bootstrap.js", () => ({
      bootstrapConversation: async (opts: Record<string, unknown>) => {
        lastBootstrapOptions = opts;
        if (bootstrapGate) {
          await bootstrapGate;
        }
        return { id: `conv-${Math.random()}` };
      },
    }));
  });
  function makeConfig(overrides: Record<string, unknown> = {}) {
    return {
      parentConversationId: `parent-${Math.random()}`,
      label: "test",
      objective: "do the thing",
      ...overrides,
    };
  }

  /** Statuses broadcast to the parent via `subagent_status_changed` events. */
  function broadcastStatuses(events: AssistantEvent[]): string[] {
    return events
      .filter((m) => m.type === "subagent_status_changed")
      .map((m) => z.looseObject({ status: z.string() }).parse(m).status);
  }

  /** A fake parent conversation that records injected (enqueued) messages. */
  function registerFakeParent(parentConversationId: string): {
    enqueuedCount: () => number;
    messages: () => string[];
    /**
     * What `hasActiveChildren` answered at each delivery. The real
     * `Conversation.hasInFlightWork()` folds that in, and the notify path skips
     * its stale-instance rebuild when it is true, so this is the value that
     * decides whether a reloaded parent gets the continuation on a fresh
     * instance. Wire it with `watchChildrenOf`.
     */
    inFlightAtDelivery: () => boolean[];
    watchChildrenOf: (manager: SubagentManager) => void;
  } {
    const enqueued: string[] = [];
    const inFlight: boolean[] = [];
    let watched: SubagentManager | undefined;
    setConversation(
      parentConversationId,
      asConversation({
        // Accessors read by setUpSubagent when copying trust/auth context.
        trustContext: undefined,
        getAuthContext: () => undefined,
        assistantId: undefined,
        enqueueMessage: (options: { content: string }) => {
          enqueued.push(options.content);
          if (watched) {
            inFlight.push(watched.hasActiveChildren(parentConversationId));
          }
          teardownOrder.push("notify");
          return { rejected: false, queued: true, requestId: "req-fake" };
        },
      }),
    );
    return {
      enqueuedCount: () => enqueued.length,
      messages: () => enqueued,
      inFlightAtDelivery: () => inFlight,
      watchChildrenOf: (manager: SubagentManager) => {
        watched = manager;
      },
    };
  }

  describe("SubagentManager.spawnAndAwait", () => {
    // Reset outside the test body so TypeScript does not narrow the module var to
    // `undefined` across the opaque spawnAndAwait call.
    beforeEach(() => {
      lastDenySideEffects = undefined;
      lastSuppressParentNotifications = undefined;
      lastTrustContext = undefined;
    });

    test("wires denySideEffectTools onto the subagent conversation (read-only)", async () => {
      nextConversationConfig = {};

      const manager = new SubagentManager();
      await manager.spawnAndAwait(
        makeConfig({ denySideEffectTools: true }),
        () => {},
      );

      expect(lastDenySideEffects).toBe(true);
    });

    test("leaves denySideEffectTools off by default", async () => {
      nextConversationConfig = {};

      const manager = new SubagentManager();
      await manager.spawnAndAwait(makeConfig(), () => {});

      expect(lastDenySideEffects).toBeUndefined();
    });

    test("an explicit config trustContext lands on the subagent conversation", async () => {
      nextConversationConfig = {};

      const manager = new SubagentManager();
      // No parent conversation is registered here, so inheritance would leave
      // trust unset — the explicit config value must be applied regardless (the
      // live-voice continuation path, where the parent's per-turn trust has
      // already been cleared at spawn time).
      await manager.spawnAndAwait(
        makeConfig({
          trustContext: { sourceChannel: "cadet", trustClass: "guardian" },
        }),
        () => {},
      );

      expect(lastTrustContext).toMatchObject({
        sourceChannel: "cadet",
        trustClass: "guardian",
      });
    });

    test("suppresses mid-run parent notifications on the synchronous path", async () => {
      nextConversationConfig = {};

      const manager = new SubagentManager();
      await manager.spawnAndAwait(makeConfig(), () => {});

      // The awaiting caller is the child's only parent channel: notify_parent
      // must not inject a user-role turn into the live parent mid-await.
      expect(lastSuppressParentNotifications).toBe(true);
    });

    test("stamps the parent conversation id on the subagent's conversation", async () => {
      nextConversationConfig = {};

      const manager = new SubagentManager();
      const config = makeConfig();
      await manager.spawnAndAwait(config, () => {});

      expect(lastBootstrapOptions?.parentConversationId).toBe(
        config.parentConversationId,
      );
    });

    test("resolves to the child's final assistant text", async () => {
      nextConversationConfig = {
        messages: [
          { role: "user", content: [{ type: "text", text: "do the thing" }] },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Final " },
              { type: "text", text: "answer." },
            ],
          },
        ],
      };

      const manager = new SubagentManager();
      const text = await manager.spawnAndAwait(makeConfig(), () => {});

      expect(text).toBe("Final answer.");
    });

    test("returns empty string when the final assistant message has no text", async () => {
      nextConversationConfig = {
        messages: [
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "t1", name: "noop", input: {} }],
          },
        ],
      };

      const manager = new SubagentManager();
      const text = await manager.spawnAndAwait(makeConfig(), () => {});

      expect(text).toBe("");
    });

    test("does NOT inject a terminal notification into the parent (synchronous path)", async () => {
      clearConversations();
      const cfg = makeConfig();
      const parent = registerFakeParent(cfg.parentConversationId);

      nextConversationConfig = {
        messages: [
          {
            role: "assistant",
            content: [{ type: "text", text: "result" }],
          },
        ],
      };

      const manager = new SubagentManager();
      await manager.spawnAndAwait(cfg, () => {});

      expect(parent.enqueuedCount()).toBe(0);
      clearConversations();
    });

    test("aborting the provided signal rejects the run", async () => {
      nextConversationConfig = { waitForAbort: true };

      const controller = new AbortController();
      const manager = new SubagentManager();
      const promise = manager.spawnAndAwait(makeConfig(), () => {}, {
        signal: controller.signal,
      });

      // Abort on the next tick so the run is in flight.
      queueMicrotask(() => controller.abort());

      await expect(promise).rejects.toThrow();
    });

    test("an already-aborted signal aborts the run immediately", async () => {
      nextConversationConfig = { waitForAbort: true };

      const controller = new AbortController();
      controller.abort();

      const manager = new SubagentManager();
      await expect(
        manager.spawnAndAwait(makeConfig(), () => {}, {
          signal: controller.signal,
        }),
      ).rejects.toThrow();
    });

    test("a live-signal abort records status 'aborted', never broadcasts 'completed'", async () => {
      // runAgentLoop RESOLVES normally on abort (the real loop consumes the
      // cancellation). Before the fix, runSubagent's success branch then
      // recorded the run as "completed"; the manager-routed abort must mark it
      // terminal first so this is recorded and broadcast as "aborted".
      nextConversationConfig = { resolveOnAbort: true };

      const events: AssistantEvent[] = [];
      const controller = new AbortController();
      const manager = new SubagentManager();
      const promise = manager.spawnAndAwait(
        makeConfig(),
        (msg) => events.push(msg),
        { signal: controller.signal },
      );

      // Abort once the run is in flight (runAgentLoop is awaiting the gate).
      queueMicrotask(() => controller.abort());

      await expect(promise).rejects.toThrow();

      const statuses = broadcastStatuses(events);
      expect(statuses).toContain("aborted");
      expect(statuses).not.toContain("completed");
    });

    test("an abort carries the partial assistant text on the rejection", async () => {
      // The real runAgentLoop consumes the cancellation and resolves, so the
      // success branch captures whatever trailing assistant text was streamed
      // before the abort. A timed-out caller (e.g. the advisor consult) must be
      // able to recover that partial text rather than have it discarded.
      const controller = new AbortController();
      nextConversationConfig = {
        resolveOnAbort: true,
        messages: [
          {
            role: "assistant",
            content: [{ type: "text", text: "partial advice so far" }],
          },
        ],
        // Abort once the loop is in flight (past the early-terminal guard, status
        // "running") so we exercise the partial-capture branch, not the
        // aborted-before-start early return.
        onLoopStart: () => controller.abort(),
      };

      const manager = new SubagentManager();
      const err = await manager
        .spawnAndAwait(makeConfig(), () => {}, { signal: controller.signal })
        .then(
          () => undefined,
          (e) => e,
        );
      assert(
        err instanceof SubagentAbortedError,
        "Expected SubagentAbortedError",
      );
      expect(err.partialText).toContain("partial advice so far");
    });

    test("an already-aborted signal does not run the agent loop", async () => {
      nextConversationConfig = { resolveOnAbort: true };
      runLoopInvoked = false;

      const controller = new AbortController();
      controller.abort();

      const events: AssistantEvent[] = [];
      const manager = new SubagentManager();
      await expect(
        manager.spawnAndAwait(makeConfig(), (msg) => events.push(msg), {
          signal: controller.signal,
        }),
      ).rejects.toThrow();

      // The early-return guard fires before setStatus("running") and before the
      // agent loop starts: no loop invocation, no "running"/"completed" broadcast.
      expect(runLoopInvoked).toBe(false);
      const statuses = broadcastStatuses(events);
      expect(statuses).not.toContain("running");
      expect(statuses).not.toContain("completed");
      expect(statuses).toContain("aborted");
    });

    test("a failing run rejects (does not silently resolve)", async () => {
      nextConversationConfig = { runError: new Error("boom") };

      const manager = new SubagentManager();
      await expect(
        manager.spawnAndAwait(makeConfig(), () => {}),
      ).rejects.toThrow("boom");
    });
  });

  describe("SubagentManager — first user message framing", () => {
    const advisorTrailingText = {
      messages: [
        {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: "advice" }],
        },
      ],
    };

    beforeEach(() => {
      lastPersistedUserMessage = undefined;
    });

    test("advisor consult sends the bare advice request (no FORK TASK wrapper)", async () => {
      nextConversationConfig = advisorTrailingText;

      const manager = new SubagentManager();
      await manager.spawnAndAwait(
        makeConfig({
          objective: "Please advise.",
          role: "advisor",
          spawnMode: "advisor_consult",
          // The advisor always supplies its own framing; setUpSubagent uses it
          // in place of a built subagent preamble.
          systemPromptOverride: "You are a senior advisor.",
        }),
        () => {},
      );

      // The consult's user turn is the brief itself: the fork directive would
      // fight the advisor system prompt. Framing is shared by both entry points,
      // so awaiting here exercises the same path the advisor's own spawn takes.
      expect(lastPersistedUserMessage).toBe("Please advise.");
      expect(lastPersistedUserMessage).not.toContain("FORK TASK");
    });

    test("a non-advisor fork still wraps the objective in FORK TASK framing", async () => {
      nextConversationConfig = advisorTrailingText;

      const manager = new SubagentManager();
      await manager.spawnAndAwait(
        makeConfig({
          objective: "Investigate the bug.",
          fork: true,
          parentSystemPrompt: "Parent prompt.",
          parentMessages: [
            { role: "user", content: [{ type: "text", text: "prior turn" }] },
          ],
        }),
        () => {},
      );

      expect(lastPersistedUserMessage).toContain("FORK TASK");
      expect(lastPersistedUserMessage).toContain("Investigate the bug.");
    });

    test("a non-fork subagent sends the bare objective (no FORK TASK wrapper)", async () => {
      nextConversationConfig = advisorTrailingText;

      const manager = new SubagentManager();
      await manager.spawnAndAwait(
        makeConfig({ objective: "Do the thing." }),
        () => {},
      );

      expect(lastPersistedUserMessage).toBe("Do the thing.");
      expect(lastPersistedUserMessage).not.toContain("FORK TASK");
    });
  });

  describe("SubagentManager.spawn (fire-and-forget) — unaffected", () => {
    test("spawn returns the subagent id synchronously and does not throw on a normal run", async () => {
      nextConversationConfig = {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
        ],
      };

      const manager = new SubagentManager();
      const id = await manager.spawn(makeConfig(), () => {});

      expect(typeof id).toBe("string");
      expect(id.length).toBeGreaterThan(0);
    });

    test("spawn still injects a terminal notification into the parent", async () => {
      clearConversations();
      const cfg = makeConfig();
      const parent = registerFakeParent(cfg.parentConversationId);

      nextConversationConfig = {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
        ],
      };

      const manager = new SubagentManager();
      await manager.spawn(cfg, () => {});

      // The run kicks off asynchronously; let the microtask/macrotask queue drain.
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(parent.enqueuedCount()).toBeGreaterThan(0);
      clearConversations();
    });
  });

  // ── Cancellation during spawn setup ─────────────────────────────────────────

  describe("SubagentManager.spawn cancellation", () => {
    beforeEach(() => {
      runLoopInvoked = false;
      bootstrapGate = undefined;
    });

    test("an already-cancelled turn spawns nothing at all", async () => {
      nextConversationConfig = {};
      const controller = new AbortController();
      controller.abort();

      const manager = new SubagentManager();
      await expect(
        manager.spawn(makeConfig(), () => {}, { signal: controller.signal }),
      ).rejects.toBeInstanceOf(SubagentSpawnCancelledError);

      // Not merely "did not run": no conversation was bootstrapped either, so the
      // stopped turn costs nothing.
      expect(runLoopInvoked).toBe(false);
    });

    test("cancelling during setup leaves the child terminal and never runs it", async () => {
      // The race this closes: setup is async, so `abortAllForParent` can sweep the
      // parent while this child is not yet in the manager to be swept. Without the
      // post-setup recheck the abandoned promise would launch a run afterwards.
      clearConversations();
      nextConversationConfig = {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
        ],
      };
      const controller = new AbortController();
      let openGate: () => void = () => {};
      bootstrapGate = new Promise<void>((resolve) => {
        openGate = resolve;
      });

      const parentConversationId = "parent-cancelled-mid-setup";
      const manager = new SubagentManager();
      const spawning = manager.spawn(
        makeConfig({ parentConversationId }),
        () => {},
        {
          signal: controller.signal,
        },
      );

      // Stop the turn while the child conversation is still being built, then let
      // setup finish.
      controller.abort();
      openGate();
      // The child is terminal before its loop can start, so the caller hears the
      // cancellation rather than an id it would report as a pending subagent.
      await expect(spawning).rejects.toBeInstanceOf(
        SubagentSpawnCancelledError,
      );

      await new Promise((resolve) => setTimeout(resolve, 10));

      const children = manager.getChildrenOf(parentConversationId);
      expect(runLoopInvoked).toBe(false);
      expect(children).toHaveLength(1);
      expect(children[0]?.status).toBe("aborted");
      clearConversations();
    });

    test("a live turn spawns normally", async () => {
      // The guard must cost an uncancelled spawn nothing.
      nextConversationConfig = {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
        ],
      };
      const controller = new AbortController();

      const manager = new SubagentManager();
      const subagentId = await manager.spawn(makeConfig(), () => {}, {
        signal: controller.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(runLoopInvoked).toBe(true);
      expect(manager.getState(subagentId)?.status).toBe("completed");
    });
  });

  // ── Advisor follow-ups ──────────────────────────────────────────────────────

  describe("SubagentManager.sendMessage on an advisor", () => {
    beforeEach(() => {
      clearConversations();
      bootstrapGate = undefined;
    });

    test("an advisor refuses a follow-up rather than running an unbudgeted turn", async () => {
      // A queued follow-up drains after `runSubagent` has already settled the run
      // and cleared the runtime timer, so it would run on the premium profile
      // under neither the time nor the tool-call ceiling. The advisor is
      // documented as one-shot, so the refusal is the consistent answer.
      const cfg = makeConfig({ role: "advisor", maxToolCalls: 8 });
      registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = { waitForAbort: true };

      const manager = new SubagentManager();
      const subagentId = await manager.spawn(cfg, () => {});
      // Mid-run, which is exactly when a follow-up would be queued.
      expect(manager.getState(subagentId)?.status).toBe("running");

      await expect(
        manager.sendMessage(subagentId, "one more thing"),
      ).resolves.toBe("one_shot");

      // Nothing was queued, so no drained turn can escape the budget later.
      expect(manager.getState(subagentId)?.status).toBe("running");
      manager.abort(subagentId, () => {}, undefined, {
        suppressNotification: true,
      });
      clearConversations();
    });

    test("other roles still take follow-ups", async () => {
      // The refusal is the advisor's alone: delegated work is steerable mid-run,
      // which is what subagent_message is for.
      const cfg = makeConfig({ role: "researcher" });
      registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = { waitForAbort: true };

      const manager = new SubagentManager();
      const subagentId = await manager.spawn(cfg, () => {});

      await expect(
        manager.sendMessage(subagentId, "also check the queue"),
      ).resolves.not.toBe("one_shot");

      manager.abort(subagentId, () => {}, undefined, {
        suppressNotification: true,
      });
      clearConversations();
    });
  });

  // ── Run budgets ─────────────────────────────────────────────────────────────

  describe("SubagentManager run budgets", () => {
    /** One child tool call, as the agent loop emits it. */
    function toolCallEvent(toolUseId: string): AssistantEvent {
      return {
        type: "tool_use_start",
        toolName: "file_read",
        toolUseId,
        input: {},
      };
    }

    beforeEach(() => {
      clearConversations();
      bootstrapGate = undefined;
      teardownOrder = [];
      resetTestTables("subagents");
    });

    test("a budget stop persists the usage the run settled on", async () => {
      // The stop aborts the child from a timer while `runAgentLoop` is still
      // awaited, so the record written there carries the tokens spent so far.
      // The final turn's accounting lands as the loop unwinds; without a second
      // write the durable row keeps the pre-settlement numbers and the stopped
      // child's cost is undercounted forever.
      const cfg = makeConfig({ maxRuntimeMs: 20 });
      registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = {
        waitForAbort: true,
        settledUsage: {
          inputTokens: 900,
          outputTokens: 400,
          estimatedCost: 0.42,
        },
      };

      const manager = new SubagentManager();
      const subagentId = await manager.spawn(cfg, () => {});
      await new Promise((resolve) => setTimeout(resolve, 80));

      const row = getSubagentRecordById(subagentId);
      expect(row?.status).toBe("aborted");
      expect(row).toMatchObject({
        inputTokens: 900,
        outputTokens: 400,
        estimatedCost: 0.42,
      });
      // The in-memory state and the durable row agree, so a reader gets the
      // same numbers either way.
      expect(manager.getState(subagentId)?.usage).toEqual({
        inputTokens: 900,
        outputTokens: 400,
        estimatedCost: 0.42,
      });
      clearConversations();
    });

    test("a budget stop sends the settled usage to the client too", async () => {
      // The durable row is only half the story. The terminal event went out from
      // inside the abort, carrying the same pre-settlement totals, so a client
      // that never re-reads the record would keep showing them.
      const cfg = makeConfig({ maxRuntimeMs: 20 });
      registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = {
        waitForAbort: true,
        settledUsage: {
          inputTokens: 900,
          outputTokens: 400,
          estimatedCost: 0.42,
        },
      };

      const statusEvents: {
        status: string;
        usage?: { inputTokens: number; outputTokens: number };
      }[] = [];
      const manager = new SubagentManager();
      await manager.spawn(cfg, (msg) => {
        if (msg.type === "subagent_status_changed") {
          statusEvents.push(msg);
        }
      });
      await new Promise((resolve) => setTimeout(resolve, 80));

      const aborted = statusEvents.filter((e) => e.status === "aborted");
      // Two: the prompt one from the abort, then the settled one from teardown.
      // The prompt one is what keeps the stop responsive, so it must still fire.
      expect(aborted.length).toBe(2);
      expect(aborted[aborted.length - 1].usage).toMatchObject({
        inputTokens: 900,
        outputTokens: 400,
      });
      clearConversations();
    });

    test("a parent stopped mid-run gets no deferred budget notification", async () => {
      // The stop marks the child terminal, so the parent's abort sweep cannot
      // suppress the notification the usual way: `abort` returns early on a
      // terminal child. Without the sweep dropping it, the run's teardown injects
      // into a conversation the user has just stopped.
      const cfg = makeConfig({ maxRuntimeMs: 20 });
      const parent = registerFakeParent(cfg.parentConversationId);
      // The loop keeps unwinding after the budget stop raises its abort, which is
      // the window the parent's stop has to land in.
      nextConversationConfig = { waitForAbort: true, unwindDelayMs: 60 };

      const manager = new SubagentManager();
      const subagentId = await manager.spawn(cfg, () => {});
      // Let the budget timer mark the child aborted, with its loop still unwinding.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(manager.getState(subagentId)?.status).toBe("aborted");

      // The user presses Stop on the parent.
      manager.abortAllForParent(cfg.parentConversationId, () => {}, {
        userCancelled: true,
      });

      // Let the child's run finish unwinding and reach its teardown.
      await new Promise((resolve) => setTimeout(resolve, 120));

      expect(parent.messages().join("\n")).not.toContain(
        "stopped at its budget",
      );
      clearConversations();
    });

    test("an evicted parent still gets its deferred budget notification", async () => {
      // Eviction, stale rebuild, and config-reload teardown all sweep the same
      // way, but none of them means the user stopped anything: the conversation
      // id lives on and its next turn still wants to know its child hit a
      // ceiling. Only a stop suppresses.
      const cfg = makeConfig({ maxRuntimeMs: 20 });
      const parent = registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = { waitForAbort: true, unwindDelayMs: 60 };

      const manager = new SubagentManager();
      const subagentId = await manager.spawn(cfg, () => {});
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(manager.getState(subagentId)?.status).toBe("aborted");

      // The evictor's sweep: same call, no user cancel.
      manager.abortAllForParent(cfg.parentConversationId, () => {});

      await new Promise((resolve) => setTimeout(resolve, 120));

      expect(parent.messages().join("\n")).toContain("stopped at its budget");
      clearConversations();
    });

    test("a completing child is not in-flight work when it notifies its parent", async () => {
      // The notify path rebuilds a stale idle parent so the continuation runs on
      // the current provider, prompt, and credentials, and it skips that rebuild
      // when the parent has in-flight work. `hasInFlightWork()` folds in this
      // parent's active children, so a child still reading as in-flight at
      // delivery would pin its own continuation to the instance a reload has
      // already replaced.
      const cfg = makeConfig();
      const parent = registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "done" }] },
        ],
      };

      const manager = new SubagentManager();
      parent.watchChildrenOf(manager);
      await manager.spawn(cfg, () => {});
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(parent.enqueuedCount()).toBe(1);
      expect(parent.inFlightAtDelivery()).toEqual([false]);
      clearConversations();
    });

    test("a budget-stopped child is not in-flight work when its notice is delivered", async () => {
      // The deferred notification runs from the teardown, where the marker that
      // held the parent against eviction is still set unless delivery clears it.
      const cfg = makeConfig({ maxRuntimeMs: 20 });
      const parent = registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = { waitForAbort: true, unwindDelayMs: 40 };

      const manager = new SubagentManager();
      parent.watchChildrenOf(manager);
      await manager.spawn(cfg, () => {});
      await new Promise((resolve) => setTimeout(resolve, 140));

      expect(parent.messages().join("\n")).toContain("stopped at its budget");
      expect(parent.inFlightAtDelivery()).toEqual([false]);
      clearConversations();
    });

    test("a budget-stopped child holds its parent against eviction until it unwinds", async () => {
      // `hasActiveChildren` is what the evictor's `shouldProtect` reads. The
      // budget stop makes the child terminal while its loop is still unwinding,
      // and that teardown still injects into the parent and releases the child's
      // conversation, so dropping protection there would let eviction race it.
      const cfg = makeConfig({ maxRuntimeMs: 20 });
      registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = { waitForAbort: true, unwindDelayMs: 60 };

      const manager = new SubagentManager();
      const subagentId = await manager.spawn(cfg, () => {});
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Terminal by status, but the run has not finished unwinding.
      expect(manager.getState(subagentId)?.status).toBe("aborted");
      expect(manager.hasActiveChildren(cfg.parentConversationId)).toBe(true);

      await new Promise((resolve) => setTimeout(resolve, 120));

      // Teardown done: the parent is evictable again.
      expect(manager.hasActiveChildren(cfg.parentConversationId)).toBe(false);
      clearConversations();
    });

    test("a child that outlives maxRuntimeMs is stopped and the parent told", async () => {
      const cfg = makeConfig({ maxRuntimeMs: 20 });
      const parent = registerFakeParent(cfg.parentConversationId);
      // Runs until something aborts it, which here is the budget timer.
      nextConversationConfig = { waitForAbort: true };

      const manager = new SubagentManager();
      const subagentId = await manager.spawn(cfg, () => {});
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(manager.getState(subagentId)?.status).toBe("aborted");
      const injected = parent.messages().join("\n");
      expect(injected).toContain("stopped at its budget");
      expect(injected).toContain("time limit");
      // Not the plain abort text: nobody cancelled this, and the output it did
      // produce is worth reading.
      expect(injected).not.toContain("cancelled on purpose");
      expect(injected).toContain("subagent_read");
      clearConversations();
    });

    test("a child that runs past maxToolCalls is stopped and the parent told", async () => {
      const cfg = makeConfig({ maxToolCalls: 2 });
      const parent = registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = {
        waitForAbort: true,
        // The budget is spent in full first: the third call is the one past the
        // ceiling of two, so both results inside the budget are kept.
        emitDeltas: [
          toolCallEvent("tool-1"),
          toolCallEvent("tool-2"),
          toolCallEvent("tool-3"),
        ],
      };

      const manager = new SubagentManager();
      const subagentId = await manager.spawn(cfg, () => {});
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(manager.getState(subagentId)?.status).toBe("aborted");
      const injected = parent.messages().join("\n");
      expect(injected).toContain("stopped at its budget");
      expect(injected).toContain("full budget of 2 tool calls");
      expect(injected).not.toContain("cancelled on purpose");
      clearConversations();
    });

    test("the budget notification waits for the run's final flush", async () => {
      // The stop is raised from a timer while `runAgentLoop` is still awaited, so
      // sending the notification there would point the parent at a transcript
      // that does not yet contain the guidance. The flush lands during teardown;
      // the notification must come after it, and must carry what it wrote.
      const cfg = makeConfig({ maxRuntimeMs: 20 });
      const parent = registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = {
        waitForAbort: true,
        flushOnAbort: "Lead with the data model.",
      };

      const manager = new SubagentManager();
      await manager.spawn(cfg, () => {});
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(teardownOrder).toEqual(["flush", "notify"]);
      // The inlined guidance is the proof the notification read the settled run:
      // sent from the stop itself, this text does not exist yet.
      const injected = parent.messages().join("\n");
      expect(injected).toContain("Lead with the data model.");
      expect(injected).toContain("stopped at its budget");
      clearConversations();
    });

    test("a tool-cap stop reports the guidance the child had written", async () => {
      // Same ordering on the other ceiling, which fires from the event tap rather
      // than a timer.
      const cfg = makeConfig({ maxToolCalls: 1 });
      const parent = registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = {
        waitForAbort: true,
        flushOnAbort: "Check the migration ordering first.",
        emitDeltas: [toolCallEvent("tool-1"), toolCallEvent("tool-2")],
      };

      const manager = new SubagentManager();
      const subagentId = await manager.spawn(cfg, () => {});
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(teardownOrder).toEqual(["flush", "notify"]);
      const injected = parent.messages().join("\n");
      expect(injected).toContain("Check the migration ordering first.");
      expect(injected).toContain("full budget of 1 tool calls");
      // What a read after the notification would find is the same text, because
      // the run had settled before the parent was told anything.
      expect(manager.getState(subagentId)?.status).toBe("aborted");
      clearConversations();
    });

    test("a stop with nothing written points at the read instead", async () => {
      const cfg = makeConfig({ maxRuntimeMs: 20 });
      const parent = registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = { waitForAbort: true };

      const manager = new SubagentManager();
      await manager.spawn(cfg, () => {});
      await new Promise((resolve) => setTimeout(resolve, 80));

      const injected = parent.messages().join("\n");
      expect(injected).toContain("before writing anything");
      expect(injected).toContain("subagent_read");
      clearConversations();
    });

    test("tool calls inside the ceiling leave the child running", async () => {
      const cfg = makeConfig({ maxToolCalls: 3 });
      registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "done" }] },
        ],
        emitDeltas: [
          toolCallEvent("tool-1"),
          toolCallEvent("tool-2"),
          toolCallEvent("tool-3"),
          // Non-tool traffic must not count against the ceiling.
          { type: "assistant_text_delta", text: "thinking" },
        ],
      };

      const manager = new SubagentManager();
      const subagentId = await manager.spawn(cfg, () => {});
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(manager.getState(subagentId)?.status).toBe("completed");
      clearConversations();
    });

    test("a child with no declared budget is bounded by neither", async () => {
      // Delegated work whose length is the point must not inherit the advisor's
      // ceilings, so an unbudgeted spawn runs to its own completion.
      const cfg = makeConfig();
      registerFakeParent(cfg.parentConversationId);
      nextConversationConfig = {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "done" }] },
        ],
        emitDeltas: Array.from({ length: 30 }, (_, i) =>
          toolCallEvent(`tool-${i}`),
        ),
      };

      const manager = new SubagentManager();
      const subagentId = await manager.spawn(cfg, () => {});
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(manager.getState(subagentId)?.status).toBe("completed");
      clearConversations();
    });
  });
});
