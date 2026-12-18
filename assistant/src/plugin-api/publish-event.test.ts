/**
 * Tests for the plugin-facing {@link publishEvent} helper. It is a thin wrapper
 * over the capability-restricted event-hub facade, so these assert the two
 * behaviours a caller relies on: a plain event reaches hub subscribers, and a
 * host-proxy control event is rejected.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import type { AssistantEventEnvelope } from "../api/index.js";
import * as ipc from "../ipc/events-publish-client.js";
import { assistantEventHub } from "../runtime/assistant-event-hub.js";
import * as role from "../runtime/process-role.js";
import { publishEvent } from "./publish-event.js";

// A test process defaults to "main daemon" (set by the test preload), so the
// hub publishes locally here rather than forwarding.

function syncEvent(): AssistantEventEnvelope {
  return {
    id: "evt-1",
    conversationId: "conv-1",
    emittedAt: "2026-01-01T00:00:00.000Z",
    message: {
      type: "sync_changed",
      tags: ["my-app:items"],
    } satisfies AssistantEventEnvelope["message"],
  };
}

describe("publishEvent", () => {
  test("delivers a plain event to hub subscribers", async () => {
    const received: AssistantEventEnvelope[] = [];
    const sub = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        received.push(event);
      },
    });
    try {
      await publishEvent(syncEvent());
    } finally {
      sub.dispose();
    }
    expect(received).toHaveLength(1);
    expect(received[0].message.type).toBe("sync_changed");
  });

  test("rejects a host-proxy control event", async () => {
    const hostEvent: AssistantEventEnvelope = {
      id: "evt-2",
      emittedAt: "2026-01-01T00:00:00.000Z",
      message: {
        type: "host_bash_cancel",
        requestId: "request-1",
        conversationId: "conversation-1",
      },
    };
    await expect(publishEvent(hostEvent)).rejects.toThrow(/host-proxy/);
  });
});

function collectLocalDeliveries(): {
  received: AssistantEventEnvelope[];
  dispose: () => void;
} {
  const received: AssistantEventEnvelope[] = [];
  const sub = assistantEventHub.subscribe({
    type: "process",
    callback: (event) => {
      received.push(event);
    },
  });
  return { received, dispose: () => sub.dispose() };
}

describe("publishEvent — daemon vs side-process routing", () => {
  let sideProcess = false;
  const forwardCalls: Array<{
    event: AssistantEventEnvelope;
    options: unknown;
  }> = [];

  beforeEach(() => {
    sideProcess = false;
    forwardCalls.length = 0;
    spyOn(role, "isMainDaemonProcess").mockImplementation(() => !sideProcess);
    spyOn(ipc, "forwardEventPublishToDaemon").mockImplementation(
      async (event, options) => {
        forwardCalls.push({ event, options });
      },
    );
  });
  afterEach(() => {
    mock.restore();
  });

  test("in the daemon, publishes on the local hub (no IPC forward)", async () => {
    sideProcess = false;
    const local = collectLocalDeliveries();
    try {
      await publishEvent(syncEvent());
    } finally {
      local.dispose();
    }
    expect(local.received).toHaveLength(1);
    expect(local.received[0].message.type).toBe("sync_changed");
    expect(forwardCalls).toHaveLength(0);
  });

  test("in a side process, forwards to the daemon (no local publish)", async () => {
    sideProcess = true;
    const local = collectLocalDeliveries();
    try {
      await publishEvent(syncEvent());
    } finally {
      local.dispose();
    }
    expect(forwardCalls).toHaveLength(1);
    expect(forwardCalls[0].event.message.type).toBe("sync_changed");
    // The local hub reaches no SSE subscriber in a side process, so nothing is
    // delivered locally.
    expect(local.received).toHaveLength(0);
  });

  test("rejects a host-proxy event before forwarding, even in a side process", async () => {
    sideProcess = true;
    const hostEvent: AssistantEventEnvelope = {
      id: "evt-2",
      emittedAt: "2026-01-01T00:00:00.000Z",
      message: {
        type: "host_bash_cancel",
        requestId: "request-1",
        conversationId: "conversation-1",
      },
    };
    await expect(publishEvent(hostEvent)).rejects.toThrow(/host-proxy/);
    expect(forwardCalls).toHaveLength(0);
  });
});
