import { beforeEach, expect, test } from "bun:test";

import { useConversationRegistry } from "../__tests__/helpers/conversation-registry.js";
import { useBackgroundTool } from "../__tests__/helpers/notifications.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import type {
  QueuedDispatch,
  QueuedMessage,
} from "../daemon/conversation-queue-manager.js";
import {
  deleteAllSubagentRecords,
  upsertSubagentRecord,
} from "../persistence/subagent-store.js";
import {
  resetAgentWakeQueueForTests,
  trackAgentWake,
} from "../runtime/agent-wake-queue.js";

useWorkspaceDatabase();
function seedTasks(
  tasks: {
    isFork: boolean;
    sendResultToUser: boolean | null;
    createdAt?: number;
    role: string;
    status?: string;
  }[],
) {
  deleteAllSubagentRecords();
  tasks.forEach((t, i) =>
    upsertSubagentRecord({
      id: i ? "task-2" : "task-123",
      parentConversationId: "conv-123",
      conversationId: i ? "conv-2" : "conv-child",
      label: "worker",
      objective: "test",
      createdAt: 100,
      status: "running",
      startedAt: 100,
      completedAt: null,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCost: 0,
      error: null,
      parentToolUseId: null,
      ...t,
    }),
  );
}
let queued = false;
let processing = false;

let childProcessing = true;
let queuedMessages: QueuedMessage[] = [];
const parentDispatches = new Map<string | null, Set<QueuedDispatch>>();
const childDispatches = new Map<string | null, Set<QueuedDispatch>>();

const { startTool, stopTool } = useBackgroundTool("conv-123");
const registry = useConversationRegistry();
const { hasPendingBackgroundWork } =
  await import("./has-pending-background-work.js");

let parent: ReturnType<typeof registry.register>;
function registerChild() {
  registry.registerSubagent("conv-child", {
    parentConversationId: "conv-123",
    isProcessing: () => childProcessing,
    pendingQueuedDispatches: childDispatches,
    hasQueuedMessages: () => false,
  });
}
beforeEach(() => {
  parent = registry.register("conv-123", {
    isProcessing: () => processing,
    pendingQueuedDispatches: parentDispatches,
    hasQueuedMessages: () => queued || queuedMessages.length > 0,
    snapshotQueuedMessages: () => queuedMessages,
  });
  seedTasks([
    {
      role: "worker",
      isFork: false,
      sendResultToUser: true,
      status: "completed",
    },
  ]);
  queued = false;
  queuedMessages = [];
  processing = false;

  childProcessing = true;
  parentDispatches.clear();
  childDispatches.clear();
  resetAgentWakeQueueForTests();
});

test("silent work cannot suppress the user's reply", () => {
  seedTasks([
    { role: "worker", isFork: true, sendResultToUser: null },
    { role: "worker", isFork: false, sendResultToUser: false },
  ]);
  expect(hasPendingBackgroundWork("conv-123")).toBe(false);
});
test("a pending user-facing child, command, or parent continuation delays completion", () => {
  seedTasks([{ role: "worker", isFork: false, sendResultToUser: null }]);
  expect(hasPendingBackgroundWork("conv-123")).toBe(true);
  seedTasks([{ role: "worker", isFork: true, sendResultToUser: true }]);
  expect(hasPendingBackgroundWork("conv-123")).toBe(true);
  seedTasks([]);
  startTool();
  expect(hasPendingBackgroundWork("conv-123")).toBe(true);
  stopTool();
  queued = true;
  expect(hasPendingBackgroundWork("conv-123")).toBe(true);
  queued = false;
  processing = true;
  expect(hasPendingBackgroundWork("conv-123")).toBe(true);
  processing = false;
  expect(hasPendingBackgroundWork("conv-123")).toBe(false);
  trackAgentWake("conv-123", {});
  expect(hasPendingBackgroundWork("conv-123")).toBe(true);
  expect(hasPendingBackgroundWork("conv-123", { startedAfter: 200 })).toBe(
    false,
  );
});

test("a later ordinary reply ignores pending work from an earlier turn", () => {
  seedTasks([
    { role: "worker", isFork: false, sendResultToUser: true, createdAt: 100 },
  ]);
  startTool(100);
  expect(hasPendingBackgroundWork("conv-123", { startedAfter: 200 })).toBe(
    false,
  );
  seedTasks([
    { role: "worker", isFork: false, sendResultToUser: true, createdAt: 200 },
  ]);
  expect(hasPendingBackgroundWork("conv-123", { startedAfter: 200 })).toBe(
    true,
  );
  seedTasks([]);
  startTool(200);
  expect(hasPendingBackgroundWork("conv-123", { startedAfter: 200 })).toBe(
    true,
  );
  expect(hasPendingBackgroundWork("conv-123")).toBe(true);
});

test("a terminal child's queued follow-up must settle before completion", () => {
  registerChild();
  expect(hasPendingBackgroundWork("conv-123")).toBe(true);
  expect(hasPendingBackgroundWork("conv-other")).toBe(false);
  expect(hasPendingBackgroundWork("conv-123", { startedAfter: 200 })).toBe(
    false,
  );
});

test("a dequeued unscheduled continuation suppresses kickoff alerts before its processing claim", () => {
  parentDispatches.set(
    null,
    new Set([
      { controller: new AbortController(), messages: [queuedMessage(100)] },
    ]),
  );
  expect(hasPendingBackgroundWork("conv-123", { startedAfter: 100 })).toBe(
    true,
  );
  expect(hasPendingBackgroundWork("conv-123")).toBe(true);
  parentDispatches.clear();
  expect(hasPendingBackgroundWork("conv-123", { startedAfter: 100 })).toBe(
    false,
  );
});

test("a terminal child's dequeued continuation remains pending before its claim", () => {
  registerChild();
  childProcessing = false;
  childDispatches.set(
    null,
    new Set([
      { controller: new AbortController(), messages: [queuedMessage(100)] },
    ]),
  );
  expect(hasPendingBackgroundWork("conv-123", { startedAfter: 100 })).toBe(
    true,
  );
  expect(hasPendingBackgroundWork("conv-123", { startedAfter: 200 })).toBe(
    false,
  );
  childDispatches.clear();
  expect(hasPendingBackgroundWork("conv-123")).toBe(false);
});

function queuedMessage(
  sentAt: number,
  metadata?: Record<string, unknown>,
): QueuedMessage {
  return {
    content: "Continuation",
    attachments: [],
    requestId: "req-123",
    sentAt,
    metadata,
    onEvent: () => {},
  };
}

for (const state of ["queued", "dispatch", "active"] as const) {
  for (const source of ["user", "subagent", "command"] as const) {
    test(`a newer reply ignores older ${source} work while ${state}`, () => {
      const metadata =
        source === "subagent"
          ? { subagentNotification: { subagentId: "task-123" } }
          : source === "command"
            ? {
                backgroundEventSource: "background-tool",
                backgroundToolCompletion: { startedAt: 100 },
              }
            : undefined;
      const message = queuedMessage(source === "user" ? 100 : 300, metadata);
      if (state === "queued") {
        queuedMessages = [message];
      } else if (state === "active") {
        processing = true;
        parent.currentTurnWorkOrigins = [message];
      } else {
        parentDispatches.set(
          null,
          new Set([{ controller: new AbortController(), messages: [message] }]),
        );
      }
      expect(hasPendingBackgroundWork("conv-123")).toBe(true);
      expect(hasPendingBackgroundWork("conv-123", { startedAfter: 200 })).toBe(
        false,
      );
      expect(hasPendingBackgroundWork("conv-123", { startedAfter: 100 })).toBe(
        true,
      );
    });
  }
}

test("a mixed dispatch still suppresses the kickoff alert for newer work", () => {
  parentDispatches.set(
    null,
    new Set([
      {
        controller: new AbortController(),
        messages: [queuedMessage(100), queuedMessage(200)],
      },
    ]),
  );
  expect(hasPendingBackgroundWork("conv-123", { startedAfter: 200 })).toBe(
    true,
  );
});

test("pending command wakes use their originating work time", () => {
  trackAgentWake("conv-123", {});
  trackAgentWake("conv-123", { startedAt: 100 });
  expect(hasPendingBackgroundWork("conv-123", { startedAfter: 200 })).toBe(
    false,
  );
  trackAgentWake("conv-123", { startedAt: 200 });
  expect(hasPendingBackgroundWork("conv-123", { startedAfter: 200 })).toBe(
    true,
  );
});

test("an older active turn does not hide newer queued work", () => {
  processing = true;
  parent.currentTurnWorkOrigins = [queuedMessage(100)];
  queuedMessages = [queuedMessage(200)];
  expect(hasPendingBackgroundWork("conv-123", { startedAfter: 200 })).toBe(
    true,
  );
});
