import {
  afterAll,
  afterEach,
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
  loadAllSubagentRecords,
  type SubagentRecord,
  upsertSubagentRecord,
} from "../persistence/subagent-store.js";
import { CallSiteRoutingProvider } from "../providers/call-site-routing.js";
import { getProvider as getProviderImport } from "../providers/registry.js";
import { setBroadcastOverrideForTesting } from "../runtime/assistant-event-hub.js";
import { executeSubagentSpawn } from "../tools/subagent/spawn.js";
import type { ToolContext } from "../tools/types.js";
import { getSubagentManager, SubagentManager } from "./manager.js";
import type { SubagentState } from "./types.js";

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
): SubagentState {
  return {
    config: {
      id: subagentId,
      parentConversationId: "parent-sess-1",
      label: "Test subagent",
      objective: "Do something",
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
    _systemPrompt: string,
    _maxTokens: number,
    _sendToClient: (msg: AssistantEvent) => void,
  ) {
    capturedProvider = provider;
    this.capturedState = {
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
  hasSystemPromptOverride = false;
  setSubagentAllowedTools() {}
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
  persistUserMessage() {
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
