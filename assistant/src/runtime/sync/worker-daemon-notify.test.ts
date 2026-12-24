/**
 * The worker → daemon notify is fire-and-forget: it hands a conversation id to
 * the daemon over IPC and must never surface a failure to the caller (a busy or
 * down daemon just leaves the anchor stale until the client repairs it). IPC is
 * mocked — no daemon process is spawned.
 */

import { beforeEach, describe, expect, test } from "bun:test";

import { useCliRequests } from "../../__tests__/requests-mock.js";
import {
  NOTIFY_ACTIVATION_PROGRESS_CHANGED_IPC_METHOD,
  NOTIFY_CONVERSATION_LIST_CHANGED_IPC_METHOD,
  NOTIFY_CONVERSATION_PERSISTED_IPC_METHOD,
  NOTIFY_DOCUMENTS_CHANGED_IPC_METHOD,
  notifyDaemonActivationProgressChanged,
  notifyDaemonConversationListChanged,
  notifyDaemonConversationPersisted,
  notifyDaemonDocumentsChanged,
} from "./worker-daemon-notify.js";
const ipc = useCliRequests();
let nextResult: { ok: boolean; error?: string };
let shouldThrow: boolean;
beforeEach(() => {
  nextResult = { ok: true };
  shouldThrow = false;
  for (const method of [
    NOTIFY_ACTIVATION_PROGRESS_CHANGED_IPC_METHOD,
    NOTIFY_CONVERSATION_LIST_CHANGED_IPC_METHOD,
    NOTIFY_CONVERSATION_PERSISTED_IPC_METHOD,
    NOTIFY_DOCUMENTS_CHANGED_IPC_METHOD,
  ]) {
    ipc.on(method, () => {
      if (shouldThrow) {
        throw new Error("connection refused");
      }
      return nextResult;
    });
  }
});

describe("notifyDaemonConversationListChanged", () => {
  test("hands the reason and ids to the daemon over the shared IPC method", async () => {
    await notifyDaemonConversationListChanged("reordered", ["conv-1"]);

    expect(ipc.calls()).toHaveLength(1);
    expect(ipc.calls()[0]!.method).toBe(
      NOTIFY_CONVERSATION_LIST_CHANGED_IPC_METHOD,
    );
    expect(ipc.calls()[0]!.params).toEqual({
      body: { reason: "reordered", conversationIds: ["conv-1"] },
    });
  });

  test("swallows a thrown IPC error (best-effort, no throw)", async () => {
    shouldThrow = true;

    const result = await notifyDaemonConversationListChanged("reordered", [
      "conv-1",
    ]);
    expect(result).toBeUndefined();
    expect(ipc.calls()).toHaveLength(1);
  });
});

describe("notifyDaemonConversationPersisted", () => {
  test("hands the conversation id to the daemon over the shared IPC method", async () => {
    await notifyDaemonConversationPersisted("conv-1");

    expect(ipc.calls()).toHaveLength(1);
    expect(ipc.calls()[0]!.method).toBe(
      NOTIFY_CONVERSATION_PERSISTED_IPC_METHOD,
    );
    expect(ipc.calls()[0]!.params).toEqual({
      body: { conversationId: "conv-1" },
    });
  });

  test("swallows a failed IPC result (best-effort, no throw)", async () => {
    nextResult = { ok: false, error: "daemon unreachable" };

    const result = await notifyDaemonConversationPersisted("conv-1");
    expect(result).toBeUndefined();
    expect(ipc.calls()).toHaveLength(1);
  });

  test("swallows a thrown IPC error (best-effort, no throw)", async () => {
    shouldThrow = true;

    const result = await notifyDaemonConversationPersisted("conv-1");
    expect(result).toBeUndefined();
    expect(ipc.calls()).toHaveLength(1);
  });
});

describe("notifyDaemonDocumentsChanged", () => {
  test("asks the daemon to republish over the shared IPC method", async () => {
    await notifyDaemonDocumentsChanged();

    expect(ipc.calls()).toHaveLength(1);
    expect(ipc.calls()[0]!.method).toBe(NOTIFY_DOCUMENTS_CHANGED_IPC_METHOD);
    expect(ipc.calls()[0]!.params).toEqual({ body: {} });
  });

  test("swallows a failed IPC result (best-effort, no throw)", async () => {
    nextResult = { ok: false, error: "daemon unreachable" };

    const result = await notifyDaemonDocumentsChanged();
    expect(result).toBeUndefined();
    expect(ipc.calls()).toHaveLength(1);
  });

  test("swallows a thrown IPC error (best-effort, no throw)", async () => {
    shouldThrow = true;

    const result = await notifyDaemonDocumentsChanged();
    expect(result).toBeUndefined();
    expect(ipc.calls()).toHaveLength(1);
  });
});

describe("notifyDaemonActivationProgressChanged", () => {
  test("asks the daemon to republish over the shared IPC method", async () => {
    await notifyDaemonActivationProgressChanged();

    expect(ipc.calls()).toHaveLength(1);
    expect(ipc.calls()[0]!.method).toBe(
      NOTIFY_ACTIVATION_PROGRESS_CHANGED_IPC_METHOD,
    );
    expect(ipc.calls()[0]!.params).toEqual({ body: {} });
  });

  test("swallows a failed IPC result (best-effort, no throw)", async () => {
    nextResult = { ok: false, error: "daemon unreachable" };

    const result = await notifyDaemonActivationProgressChanged();
    expect(result).toBeUndefined();
    expect(ipc.calls()).toHaveLength(1);
  });

  test("swallows a thrown IPC error (best-effort, no throw)", async () => {
    shouldThrow = true;

    const result = await notifyDaemonActivationProgressChanged();
    expect(result).toBeUndefined();
    expect(ipc.calls()).toHaveLength(1);
  });
});
