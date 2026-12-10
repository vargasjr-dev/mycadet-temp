import assert from "node:assert/strict";
import { beforeEach, describe, expect, test } from "bun:test";

import { registerHubClient } from "../__tests__/helpers/hub-clients.js";
import type { AssistantEventEnvelope } from "../api/index.js";
import { SYNC_TAGS } from "../daemon/message-types/sync.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { buildAssistantEvent } from "./assistant-event.js";
import {
  AssistantEventHub,
  assistantEventHub,
  broadcastMessage,
  capabilityForMessageType,
} from "./assistant-event-hub.js";
import {
  _resetStreamStateForTesting,
  getReplayWindow,
} from "./assistant-stream-state.js";
import * as pendingInteractions from "./pending-interactions.js";
import { handleSubscribeAssistantEvents } from "./routes/events-routes.js";
import {
  buildSseShedReportContext,
  SseShedReason,
  SseSubscriberInstrumentation,
} from "./routes/events-routes.js";
import {
  publishConfigChanged,
  publishMcpChanged,
  publishSchedulesChanged,
  publishSoundsConfigUpdated,
} from "./sync/resource-sync-events.js";

function makeEvent(
  overrides: Partial<AssistantEventEnvelope> = {},
): AssistantEventEnvelope {
  return {
    id: "evt_test",
    conversationId: "sess_1",
    emittedAt: "2026-02-18T00:00:00.000Z",
    message: {
      type: "assistant_text_delta",
      conversationId: "sess_1",
      text: "hi",
    },
    ...overrides,
  };
}

// ── Fanout ────────────────────────────────────────────────────────────────────

describe("AssistantEventHub — fanout", async () => {
  test("delivers event to a single matching subscriber", async () => {
    const hub = new AssistantEventHub();
    const received: AssistantEventEnvelope[] = [];

    hub.subscribe({
      type: "process",
      callback: (e) => {
        received.push(e);
      },
    });
    await hub.publish(makeEvent());

    expect(received).toHaveLength(1);
    expect(received[0].id).toBe("evt_test");
  });

  test("delivers event to multiple subscribers in registration order", async () => {
    const hub = new AssistantEventHub();
    const order: string[] = [];

    hub.subscribe({
      type: "process",
      callback: () => {
        order.push("first");
      },
    });
    hub.subscribe({
      type: "process",
      callback: () => {
        order.push("second");
      },
    });
    hub.subscribe({
      type: "process",
      callback: () => {
        order.push("third");
      },
    });

    await hub.publish(makeEvent());

    expect(order).toEqual(["first", "second", "third"]);
  });

  test("conversationId filter further restricts delivery", async () => {
    const hub = new AssistantEventHub();
    const receivedA: AssistantEventEnvelope[] = [];
    const receivedB: AssistantEventEnvelope[] = [];

    hub.subscribe({
      type: "process",
      filter: { conversationId: "sess_A" },
      callback: (e) => {
        receivedA.push(e);
      },
    });
    hub.subscribe({
      type: "process",
      filter: { conversationId: "sess_B" },
      callback: (e) => {
        receivedB.push(e);
      },
    });

    await hub.publish(makeEvent({ conversationId: "sess_A" }));

    expect(receivedA).toHaveLength(1);
    expect(receivedB).toHaveLength(0);
  });

  test("subscriber without conversationId filter receives all conversations", async () => {
    const hub = new AssistantEventHub();
    const received: AssistantEventEnvelope[] = [];

    hub.subscribe({
      type: "process",
      callback: (e) => {
        received.push(e);
      },
    });

    await hub.publish(makeEvent({ conversationId: "sess_A" }));
    await hub.publish(makeEvent({ conversationId: "sess_B" }));
    await hub.publish(makeEvent({ conversationId: undefined }));

    expect(received).toHaveLength(3);
  });

  test("publish with no subscribers is a no-op", async () => {
    const hub = new AssistantEventHub();
    await expect(hub.publish(makeEvent())).resolves.toBeUndefined();
  });

  test("hasSubscribersForEvent returns true for unscoped subscribers", async () => {
    const hub = new AssistantEventHub();
    hub.subscribe({ type: "process", callback: () => {} });

    expect(
      hub.hasSubscribersForEvent({
        conversationId: "sess_A",
      }),
    ).toBe(true);
  });

  test("hasSubscribersForEvent honors conversation scoping", async () => {
    const hub = new AssistantEventHub();
    hub.subscribe({
      type: "process",
      filter: { conversationId: "sess_A" },
      callback: () => {},
    });

    expect(
      hub.hasSubscribersForEvent({
        conversationId: "sess_A",
      }),
    ).toBe(true);
    expect(
      hub.hasSubscribersForEvent({
        conversationId: "sess_B",
      }),
    ).toBe(false);
  });
});

// ── Unsubscribe / cleanup ────────────────────────────────────────────────────

describe("AssistantEventHub — unsubscribe cleanup", async () => {
  test("dispose stops event delivery", async () => {
    const hub = new AssistantEventHub();
    const received: AssistantEventEnvelope[] = [];

    const s = hub.subscribe({
      type: "process",
      callback: (e) => {
        received.push(e);
      },
    });
    await hub.publish(makeEvent());
    expect(received).toHaveLength(1);

    s.dispose();
    await hub.publish(makeEvent());
    expect(received).toHaveLength(1); // no new events
  });

  test("dispose is idempotent", async () => {
    const hub = new AssistantEventHub();
    const s = hub.subscribe({ type: "process", callback: () => {} });

    s.dispose();
    s.dispose(); // must not throw
    expect(s.active).toBe(false);
  });

  test("active reflects subscription state", async () => {
    const hub = new AssistantEventHub();
    const s = hub.subscribe({ type: "process", callback: () => {} });
    expect(s.active).toBe(true);

    s.dispose();
    expect(s.active).toBe(false);
  });

  test("assigns a distinct per-connection id to each subscription", async () => {
    const hub = new AssistantEventHub();

    // Two connections sharing one clientId (an old connection and the
    // reconnect that supersedes it) must be distinguishable by connection
    // id so logs can be attributed to a specific connection.
    const first = hub.subscribe({
      type: "client",
      clientId: "client-1",
      interfaceId: "macos",
      capabilities: [],
      callback: () => {},
    });
    const second = hub.subscribe({
      type: "client",
      clientId: "client-1",
      interfaceId: "macos",
      capabilities: [],
      callback: () => {},
    });

    expect(first.connectionId).not.toBe(second.connectionId);
    expect(second.connectionId).toMatch(/^conn-/);
  });

  test("subscriberCount reflects live subscriptions only", async () => {
    const hub = new AssistantEventHub();

    const s1 = hub.subscribe({ type: "process", callback: () => {} });
    const s2 = hub.subscribe({ type: "process", callback: () => {} });
    expect(hub.subscriberCount()).toBe(2);

    s1.dispose();
    expect(hub.subscriberCount()).toBe(1);

    s2.dispose();
    expect(hub.subscriberCount()).toBe(0);
  });

  test("disposing one subscription does not affect others", async () => {
    const hub = new AssistantEventHub();
    const received1: AssistantEventEnvelope[] = [];
    const received2: AssistantEventEnvelope[] = [];

    const s1 = hub.subscribe({
      type: "process",
      callback: (e) => {
        received1.push(e);
      },
    });
    hub.subscribe({
      type: "process",
      callback: (e) => {
        received2.push(e);
      },
    });

    s1.dispose();
    await hub.publish(makeEvent());

    expect(received1).toHaveLength(0);
    expect(received2).toHaveLength(1);
  });
});

// ── Exception isolation ───────────────────────────────────────────────────────

describe("AssistantEventHub — exception isolation", async () => {
  test("a throwing subscriber does not stop fanout to remaining subscribers", async () => {
    const hub = new AssistantEventHub();
    let secondCalled = false;

    hub.subscribe({
      type: "process",
      callback: () => {
        throw new Error("subscriber boom");
      },
    });
    hub.subscribe({
      type: "process",
      callback: () => {
        secondCalled = true;
      },
    });

    await expect(hub.publish(makeEvent())).rejects.toBeInstanceOf(
      AggregateError,
    );
    expect(secondCalled).toBe(true);
  });

  test("all subscriber errors are collected into AggregateError", async () => {
    const hub = new AssistantEventHub();

    hub.subscribe({
      type: "process",
      callback: () => {
        throw new Error("err-1");
      },
    });
    hub.subscribe({
      type: "process",
      callback: () => {
        throw new Error("err-2");
      },
    });

    const caught = await hub.publish(makeEvent()).catch((e) => e);
    assert(caught instanceof AggregateError, "Expected AggregateError");
    const agg = caught;
    expect(agg.errors.map((e: Error) => e.message)).toEqual(["err-1", "err-2"]);
  });

  test("async subscriber rejection is caught and collected", async () => {
    const hub = new AssistantEventHub();
    let syncRan = false;

    hub.subscribe({
      type: "process",
      callback: async () => {
        throw new Error("async-err");
      },
    });
    hub.subscribe({
      type: "process",
      callback: () => {
        syncRan = true;
      },
    });

    const caught = await hub.publish(makeEvent()).catch((e) => e);
    assert(caught instanceof AggregateError, "Expected AggregateError");
    expect(caught.errors[0]).toBeInstanceOf(Error);
    expect(syncRan).toBe(true);
  });

  test("publish resolves when all subscribers succeed", async () => {
    const hub = new AssistantEventHub();
    hub.subscribe({ type: "process", callback: () => {} });
    await expect(hub.publish(makeEvent())).resolves.toBeUndefined();
  });
});

// ── Re-entrancy (snapshot isolation) ─────────────────────────────────────────

describe("AssistantEventHub — re-entrancy / snapshot isolation", async () => {
  test("subscriber added during publish does not receive the in-flight event", async () => {
    const hub = new AssistantEventHub();
    const lateReceived: AssistantEventEnvelope[] = [];

    hub.subscribe({
      type: "process",
      callback: () => {
        hub.subscribe({
          type: "process",
          callback: (e) => {
            lateReceived.push(e);
          },
        });
      },
    });

    await hub.publish(makeEvent());

    // The newly added subscriber must NOT have received the in-flight event
    expect(lateReceived).toHaveLength(0);
  });

  test("subscriber that disposes itself mid-publish does not affect remaining subscribers", async () => {
    const hub = new AssistantEventHub();
    const received: AssistantEventEnvelope[] = [];
    let s: ReturnType<typeof hub.subscribe>;

    // eslint-disable-next-line prefer-const
    s = hub.subscribe({
      type: "process",
      callback: () => {
        s.dispose();
      },
    });
    hub.subscribe({
      type: "process",
      callback: (e) => {
        received.push(e);
      },
    });

    await hub.publish(makeEvent());
    expect(received).toHaveLength(1);
  });
});

// ── ClientEntry actorPrincipalId capture ────────────────────────────────────

describe("AssistantEventHub — actorPrincipalId on ClientEntry", async () => {
  test("stores actorPrincipalId provided at subscribe time", async () => {
    const hub = new AssistantEventHub();

    hub.subscribe({
      type: "client" as const,
      clientId: "client-with-principal",
      interfaceId: "macos",
      capabilities: ["host_bash"],
      actorPrincipalId: "user-A",
      callback: () => {},
    });

    expect(hub.getClientById("client-with-principal")?.actorPrincipalId).toBe(
      "user-A",
    );
    expect(hub.getActorPrincipalIdForClient("client-with-principal")).toBe(
      "user-A",
    );
  });

  test("actorPrincipalId is undefined when omitted at subscribe time", async () => {
    const hub = new AssistantEventHub();

    hub.subscribe({
      type: "client" as const,
      clientId: "client-no-principal",
      interfaceId: "macos",
      capabilities: ["host_bash"],
      callback: () => {},
    });

    expect(
      hub.getClientById("client-no-principal")?.actorPrincipalId,
    ).toBeUndefined();
    expect(
      hub.getActorPrincipalIdForClient("client-no-principal"),
    ).toBeUndefined();
  });

  test("getActorPrincipalIdForClient returns undefined for unknown clientId", async () => {
    const hub = new AssistantEventHub();
    expect(hub.getActorPrincipalIdForClient("does-not-exist")).toBeUndefined();
  });
});

// ── ClientEntry desktop presence ─────────────────────────────────────────────

describe("AssistantEventHub client presence", async () => {
  test("records presence on a matching client", async () => {
    const hub = new AssistantEventHub();
    registerHubClient({ hub, clientId: "mac-1" });

    expect(hub.setClientPresence("mac-1", "active")).toBe(true);

    const presence = hub.getClientById("mac-1")!.presence!;
    expect(presence.state).toBe("active");
  });

  test("reportedAt advances on every report", async () => {
    const hub = new AssistantEventHub();
    registerHubClient({ hub, clientId: "mac-1" });

    hub.setClientPresence("mac-1", "idle");
    const first = hub.getClientById("mac-1")!.presence!;

    await Bun.sleep(5);
    hub.setClientPresence("mac-1", "idle");
    const second = hub.getClientById("mac-1")!.presence!;

    expect(second.reportedAt.getTime()).toBeGreaterThan(
      first.reportedAt.getTime(),
    );
  });

  test("returns false for an unknown clientId", async () => {
    const hub = new AssistantEventHub();
    registerHubClient({ hub, clientId: "mac-1" });

    expect(hub.setClientPresence("does-not-exist", "active")).toBe(false);
    expect(hub.getClientById("mac-1")?.presence).toBeUndefined();
  });

  test("a disposed client no longer accepts presence", async () => {
    const hub = new AssistantEventHub();
    registerHubClient({ hub, clientId: "mac-1" });

    expect(hub.disposeClient("mac-1")).toBe(1);
    expect(hub.setClientPresence("mac-1", "active")).toBe(false);
    expect(hub.getClientById("mac-1")).toBeUndefined();
  });
});

// ── capabilityForMessageType — host-prefix routing ───────────────────────────

describe("capabilityForMessageType — host-prefix routing", async () => {
  test("two-segment domains map to their capability", async () => {
    expect(capabilityForMessageType("host_bash_request")).toBe("host_bash");
    expect(capabilityForMessageType("host_bash_cancel")).toBe("host_bash");
    expect(capabilityForMessageType("host_file_request")).toBe("host_file");
    expect(capabilityForMessageType("host_cu_request")).toBe("host_cu");
    expect(capabilityForMessageType("host_cu_cancel")).toBe("host_cu");
    expect(capabilityForMessageType("host_browser_request")).toBe(
      "host_browser",
    );
  });

  test("host_transfer_* piggybacks on host_file capability", async () => {
    expect(capabilityForMessageType("host_transfer_request")).toBe("host_file");
    expect(capabilityForMessageType("host_transfer_cancel")).toBe("host_file");
  });

  test("non-host messages return undefined (broadcast)", async () => {
    expect(capabilityForMessageType("assistant_text_delta")).toBeUndefined();
    expect(capabilityForMessageType("confirmation_request")).toBeUndefined();
    expect(
      capabilityForMessageType("conversation_list_invalidated"),
    ).toBeUndefined();
  });

  test("unknown host_<domain>_* prefixes return undefined", async () => {
    expect(capabilityForMessageType("host_unknown_request")).toBeUndefined();
  });
});

// ── broadcastMessage — pending interaction registration ─────────────────────
//
// Host proxy interactions (host_bash, host_cu, host_file, host_browser,
// host_transfer) are registered in pendingInteractions by
// the proxy itself (in its request() method), not by the event hub. This
// avoids overwriting the RPC lifecycle state (rpcResolve/rpcReject/timer)
// that the proxy stores alongside conversationId/kind.
//
// confirmation_request and secret_request are also NOT registered here — the
// prompters (PermissionPrompter, SecretPrompter) self-register in their
// prompt() methods, just like the host proxies. broadcastMessage is purely a
// message-delivery mechanism; it has no registration side effects.

describe("broadcastMessage — pending interaction registration", async () => {
  beforeEach(() => {
    pendingInteractions.clear();
  });

  test("does NOT register confirmation_request — PermissionPrompter self-registers", async () => {
    broadcastMessage({
      type: "confirmation_request",
      requestId: "req-confirm-1",
      conversationId: "conv-1",
      toolName: "bash",
      input: { command: "rm -rf /" },
      riskLevel: "high",
      executionTarget: "sandbox",
      allowlistOptions: [],
      scopeOptions: [],
    });

    expect(pendingInteractions.get("req-confirm-1")).toBeUndefined();
  });

  test("does NOT register secret_request — SecretPrompter self-registers", async () => {
    broadcastMessage({
      type: "secret_request",
      requestId: "req-secret-1",
      conversationId: "conv-1",
      service: "github",
      field: "token",
      label: "GitHub token",
    });

    expect(pendingInteractions.get("req-secret-1")).toBeUndefined();
  });

  test("does NOT register host proxy requests — proxies self-register", async () => {
    // host_bash, host_cu, host_file, host_browser, and host_transfer are
    // registered by the proxy in request(), not here.
    broadcastMessage({
      type: "host_bash_request",
      requestId: "req-bash-1",
      conversationId: "conv-1",
      command: "echo hi",
      timeout_seconds: 1,
    });

    expect(pendingInteractions.get("req-bash-1")).toBeUndefined();
  });
});

// ── broadcastMessage — SSE replay ring ───────────────────────────────────────
//
// Every conversation-scoped event is buffered into the replay ring — there are
// no per-type exceptions. `hook_event` replays on reconnect like any other
// event; clients treat it as transient UI state at render time.
describe("broadcastMessage — replay ring", async () => {
  beforeEach(() => {
    _resetStreamStateForTesting();
  });

  test("hook_event is buffered for replay like any other event", async () => {
    broadcastMessage({
      type: "hook_event",
      conversationId: "sess_1",
      hookName: "user-prompt-submit",
      owner: { kind: "plugin", id: "default-memory" },
      detail: { phase: "selecting" },
    });
    broadcastMessage({
      type: "assistant_text_delta",
      conversationId: "sess_1",
      text: "hi",
    });

    // Replaying from before either event: the ring holds both, in order.
    const replayed = getReplayWindow(0, undefined, "sess_1");
    expect(replayed?.map((e) => e.message.type)).toEqual([
      "hook_event",
      "assistant_text_delta",
    ]);
  });

  test("an unserializable payload does not throw and is not buffered", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    // The emit path must survive a payload JSON cannot represent — the event
    // is left unstamped (no seq gap) and skipped by the replay ring, while
    // later events buffer normally.
    expect(() =>
      broadcastMessage({
        type: "hook_event",
        conversationId: "sess_1",
        hookName: "user-prompt-submit",
        owner: { kind: "plugin", id: "default-memory" },
        detail: circular,
      }),
    ).not.toThrow();
    broadcastMessage({
      type: "assistant_text_delta",
      conversationId: "sess_1",
      text: "hi",
    });

    const replayed = getReplayWindow(0, undefined, "sess_1");
    expect(replayed?.map((e) => e.message.type)).toEqual([
      "assistant_text_delta",
    ]);
  });
});

test("window requests never reach an older overlapping connection with the same device ID", async () => {
  const receivedLegacy: unknown[] = [];
  const receivedSupported: unknown[] = [];
  const legacy = assistantEventHub.subscribe({
    type: "client",
    clientId: "window-client",
    interfaceId: "macos",
    capabilities: ["host_cu"],
    callback: (event) => {
      receivedLegacy.push(event);
    },
  });
  const supported = assistantEventHub.subscribe({
    type: "client",
    clientId: "window-client",
    interfaceId: "macos",
    capabilities: ["host_cu", "host_cu_window_capture"],
    callback: (event) => {
      receivedSupported.push(event);
    },
  });
  try {
    broadcastMessage(
      {
        type: "host_cu_request",
        requestId: "window-request",
        conversationId: "window-session",
        toolName: "computer_use_observe",
        input: { capture_window_id: 12 },
        stepNumber: 1,
        targetClientId: "window-client",
      },
      "window-session",
      { targetClientId: "window-client" },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(receivedLegacy).toHaveLength(0);
    expect(receivedSupported).toHaveLength(1);
  } finally {
    legacy.dispose();
    supported.dispose();
  }
});

test("batched action requests never reach an older overlapping connection with the same device ID", async () => {
  const receivedLegacy: unknown[] = [];
  const receivedSupported: unknown[] = [];
  const legacy = assistantEventHub.subscribe({
    type: "client",
    clientId: "sequence-client",
    interfaceId: "macos",
    capabilities: ["host_cu"],
    callback: (event) => {
      receivedLegacy.push(event);
    },
  });
  const supported = assistantEventHub.subscribe({
    type: "client",
    clientId: "sequence-client",
    interfaceId: "macos",
    capabilities: ["host_cu", "host_cu_sequence"],
    callback: (event) => {
      receivedSupported.push(event);
    },
  });
  try {
    broadcastMessage(
      {
        type: "host_cu_request",
        requestId: "sequence-request",
        conversationId: "sequence-session",
        toolName: "computer_use_sequence",
        input: { actions: [{ action: "key", key: "cmd+n" }] },
        stepNumber: 1,
        targetClientId: "sequence-client",
      },
      "sequence-session",
      { targetClientId: "sequence-client" },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(receivedLegacy).toHaveLength(0);
    expect(receivedSupported).toHaveLength(1);
  } finally {
    legacy.dispose();
    supported.dispose();
  }
});

await initializeDb();

describe("AssistantEventHub — machineName", async () => {
  test("subscribing with machineName returns it from listClients()", async () => {
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "client-with-name-001",
          "x-cadet-interface-id": "macos",
          "x-cadet-machine-name": "alice-mbp.local",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );

    const clients = hub.listClients();
    const entry = clients.find((c) => c.clientId === "client-with-name-001");
    expect(entry).toBeDefined();
    expect(entry?.machineName).toBe("alice-mbp.local");

    ac.abort();
  });

  test("subscribing without machineName returns undefined from listClients()", async () => {
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "client-without-name-001",
          "x-cadet-interface-id": "macos",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );

    const clients = hub.listClients();
    const entry = clients.find((c) => c.clientId === "client-without-name-001");
    expect(entry).toBeDefined();
    expect(entry?.machineName).toBeUndefined();

    ac.abort();
  });

  test("machineName is trimmed when set", async () => {
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "client-with-trimmed-name-001",
          "x-cadet-interface-id": "macos",
          "x-cadet-machine-name": "  bob-mbp.local  ",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );

    const clients = hub.listClients();
    const entry = clients.find(
      (c) => c.clientId === "client-with-trimmed-name-001",
    );
    expect(entry).toBeDefined();
    expect(entry?.machineName).toBe("bob-mbp.local");

    ac.abort();
  });

  test("direct hub subscribe with machineName returns it from listClients()", async () => {
    const hub = new AssistantEventHub();

    hub.subscribe({
      type: "client",
      clientId: "direct-client-001",
      interfaceId: "macos",
      capabilities: ["host_bash"],
      machineName: "charlie-mbp.local",
      callback: () => {},
    });

    const clients = hub.listClients();
    const entry = clients.find((c) => c.clientId === "direct-client-001");
    expect(entry).toBeDefined();
    expect(entry?.machineName).toBe("charlie-mbp.local");
  });

  test("direct hub subscribe without machineName returns undefined from listClients()", async () => {
    const hub = new AssistantEventHub();

    hub.subscribe({
      type: "client",
      clientId: "direct-client-no-name-001",
      interfaceId: "macos",
      capabilities: ["host_bash"],
      callback: () => {},
    });

    const clients = hub.listClients();
    const entry = clients.find(
      (c) => c.clientId === "direct-client-no-name-001",
    );
    expect(entry).toBeDefined();
    expect(entry?.machineName).toBeUndefined();
  });
});

// The registration capability headers died (#1164): the server derives the
// host-proxy set from the interface id alone (the HOST_PROXY_SUPPORT table),
// so no client header can opt in or out. macos carries the CU capabilities
// unconditionally; windows/linux share the desktop set without them; the
// chrome-extension's host_browser is outside the CU pair.
describe.each([
  ["x-cadet-cu-window-capture", "host_cu_window_capture"],
  ["x-cadet-cu-sequence", "host_cu_sequence"],
] as const)("%s derives from the interface id", (header, capability) => {
  test.each([
    ["macos", undefined, true],
    ["macos", "0", true],
    ["macos", "unknown", true],
    ["windows", "1", false],
    ["linux", "1", false],
    ["chrome-extension", "1", false],
  ] as const)(
    "%s advertising %s still derives support=%s",
    async (interfaceId, advertised, supported) => {
      const ac = new AbortController();
      const hub = new AssistantEventHub();
      try {
        await handleSubscribeAssistantEvents(
          {
            headers: {
              "x-cadet-client-id": "client-1",
              "x-cadet-interface-id": interfaceId,
              ...(advertised ? { [header]: advertised } : {}),
            },
            abortSignal: ac.signal,
          },
          { hub },
        );
        expect(
          hub.getClientById("client-1")?.capabilities.includes(capability),
        ).toBe(supported);
      } finally {
        ac.abort();
      }
    },
  );
});

/**
 * Tests for SSE subscriber shed-on-backpressure observability.
 *
 * Verifies that when `controller.desiredSize <= 0`, the SSE route invokes
 * the injected shed reporter with the correct reason and per-subscriber
 * context. Both shed sites are covered: the event-callback path (slow
 * subscriber + publishes filling the queue) and the heartbeat-timer path
 * (slow subscriber with no published events). The healthy path asserts
 * no shed report fires.
 */

await initializeDb();

function clearTables() {
  const db = getDb();
  db.run("DELETE FROM conversation_keys");
  db.run("DELETE FROM conversations");
}

interface ShedReport {
  reason: SseShedReason;
  events_delivered: number;
  heartbeats_sent: number;
  client_id: string | null;
  interface_id: string | null;
  conversation_key: string | null;
  connection_id: string | null;
  subscription_age_ms: number;
}

function makeReporterCaptor(): {
  reports: ShedReport[];
  reporter: (reason: SseShedReason, inst: SseSubscriberInstrumentation) => void;
} {
  const reports: ShedReport[] = [];
  return {
    reports,
    reporter: (reason, inst) => {
      reports.push({
        reason,
        events_delivered: inst.eventsDelivered,
        heartbeats_sent: inst.heartbeatsSent,
        client_id: inst.clientId,
        interface_id: inst.interfaceId,
        conversation_key: inst.conversationKey,
        connection_id: inst.connectionId,
        subscription_age_ms: Date.now() - inst.subscribedAtMs,
      });
    },
  };
}

const SSE_HIGH_WATER_MARK = 16;

describe("SSE route — backpressure shed observability", async () => {
  beforeEach(clearTables);

  test("invokes shedReporter with reason=callback_backpressure when publishes saturate the queue", async () => {
    const hub = new AssistantEventHub();
    const { reports, reporter } = makeReporterCaptor();
    const ac = new AbortController();

    await handleSubscribeAssistantEvents(
      {
        queryParams: { conversationKey: "shed-cb-test" },
        abortSignal: ac.signal,
      },
      { hub, shedReporter: reporter },
    );
    expect(hub.subscriberCount()).toBe(1);

    // Saturate the stream's bounded queue without reading from it.
    // start() already enqueued the immediate heartbeat (queue=1), so
    // publishing `SSE_HIGH_WATER_MARK` events triggers the shed on the
    // final publish when desiredSize hits 0.
    for (let i = 0; i < SSE_HIGH_WATER_MARK; i += 1) {
      await hub.publish(buildAssistantEvent({ type: "message_complete" }));
    }

    expect(hub.subscriberCount()).toBe(0);
    expect(reports.length).toBe(1);
    expect(reports[0]?.reason).toBe("callback_backpressure");
    expect(reports[0]?.events_delivered).toBe(SSE_HIGH_WATER_MARK - 1);
    // The initial heartbeat enqueued by start() must be counted so the
    // reported queue depth matches what was actually pushed.
    expect(reports[0]?.heartbeats_sent).toBe(1);
    expect(reports[0]?.conversation_key).toBe("shed-cb-test");
    expect(typeof reports[0]?.subscription_age_ms).toBe("number");

    ac.abort();
  });

  test("invokes shedReporter with reason=heartbeat_backpressure when the heartbeat tick finds desiredSize<=0", async () => {
    const hub = new AssistantEventHub();
    const { reports, reporter } = makeReporterCaptor();
    const ac = new AbortController();

    await handleSubscribeAssistantEvents(
      {
        queryParams: { conversationKey: "shed-hb-test" },
        abortSignal: ac.signal,
      },
      { hub, heartbeatIntervalMs: 20, shedReporter: reporter },
    );
    expect(hub.subscriberCount()).toBe(1);

    // Fill the queue up to its limit without sending the publish that
    // would shed via the callback path.
    for (let i = 0; i < SSE_HIGH_WATER_MARK - 1; i += 1) {
      await hub.publish(buildAssistantEvent({ type: "message_complete" }));
    }
    expect(reports.length).toBe(0);

    await new Promise((r) => setTimeout(r, 60));

    expect(reports.length).toBe(1);
    expect(reports[0]?.reason).toBe("heartbeat_backpressure");
    expect(reports[0]?.conversation_key).toBe("shed-hb-test");

    ac.abort();
  });

  test("does not invoke shedReporter when a reader drains the stream", async () => {
    const hub = new AssistantEventHub();
    const { reports, reporter } = makeReporterCaptor();
    const ac = new AbortController();

    const stream = await handleSubscribeAssistantEvents(
      {
        queryParams: { conversationKey: "shed-healthy-test" },
        abortSignal: ac.signal,
      },
      { hub, heartbeatIntervalMs: 1_000, shedReporter: reporter },
    );

    const reader = stream.getReader();
    void reader.read();

    for (let i = 0; i < 32; i += 1) {
      await hub.publish(buildAssistantEvent({ type: "message_complete" }));
      void reader.read();
    }

    expect(reports.length).toBe(0);

    ac.abort();
    void reader.cancel();
  });

  test("captures client identity in the shed instrumentation context", async () => {
    const hub = new AssistantEventHub();
    const { reports, reporter } = makeReporterCaptor();
    const ac = new AbortController();

    await handleSubscribeAssistantEvents(
      {
        queryParams: { conversationKey: "shed-client-test" },
        headers: {
          "x-cadet-client-id": "client-abc",
          "x-cadet-interface-id": "macos",
        },
        abortSignal: ac.signal,
      },
      { hub, shedReporter: reporter },
    );

    for (let i = 0; i < SSE_HIGH_WATER_MARK; i += 1) {
      await hub.publish(buildAssistantEvent({ type: "message_complete" }));
    }

    expect(reports.length).toBe(1);
    expect(reports[0]?.client_id).toBe("client-abc");
    expect(reports[0]?.interface_id).toBe("macos");
    // The hub-assigned per-connection id is threaded into the shed
    // report so a shed can be attributed to a specific connection even
    // when several share a clientId across reconnects.
    expect(reports[0]?.connection_id).toMatch(/^conn-/);

    ac.abort();
  });
});

describe("buildSseShedReportContext", async () => {
  const inst: SseSubscriberInstrumentation = {
    subscribedAtMs: 1_000,
    eventsDelivered: 7,
    heartbeatsSent: 3,
    clientId: "client-xyz",
    interfaceId: "macos",
    // Channel-backed conversation key embedding a phone number.
    conversationKey: "asst:self:whatsapp:447123456789",
    connectionId: "conn-1",
  };
  const elDelay = { mean_ms: 1.2, p99_ms: 3.4, max_ms: 5.6 };

  test("omits conversation_key so report contexts do not leak PII", async () => {
    const ctx = buildSseShedReportContext(
      "callback_backpressure",
      inst,
      elDelay,
      2_500,
    );
    expect(ctx).not.toHaveProperty("conversation_key");
    expect(ctx).not.toHaveProperty("conversationKey");
    expect(JSON.stringify(ctx)).not.toContain("447123456789");
  });

  test("preserves non-PII per-subscriber and runtime fields", async () => {
    const ctx = buildSseShedReportContext(
      "heartbeat_backpressure",
      inst,
      elDelay,
      2_500,
    );
    expect(ctx).toMatchObject({
      reason: "heartbeat_backpressure",
      subscription_age_ms: 1_500,
      events_delivered: 7,
      heartbeats_sent: 3,
      client_id: "client-xyz",
      interface_id: "macos",
      connection_id: "conn-1",
      event_loop_delay_mean_ms: 1.2,
      event_loop_delay_p99_ms: 3.4,
      event_loop_delay_max_ms: 5.6,
    });
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 500;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for config/sounds sync event");
}

describe("config and sounds sync events", async () => {
  test("config changes emit legacy config event and sync tag", async () => {
    const received: AssistantEventEnvelope[] = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        received.push(event);
      },
    });

    try {
      publishConfigChanged();
      await waitFor(() => received.length === 2);

      expect(received.map((event) => event.message.type)).toEqual([
        "config_changed",
        "sync_changed",
      ]);
      expect(received[1].message).toEqual({
        type: "sync_changed",
        tags: [SYNC_TAGS.assistantConfig],
      });
    } finally {
      subscription.dispose();
    }
  });

  test("sounds config changes emit legacy sounds event and sync tag", async () => {
    const received: AssistantEventEnvelope[] = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        received.push(event);
      },
    });

    try {
      publishSoundsConfigUpdated();
      await waitFor(() => received.length === 2);

      expect(received.map((event) => event.message.type)).toEqual([
        "sounds_config_updated",
        "sync_changed",
      ]);
      expect(received[1].message).toEqual({
        type: "sync_changed",
        tags: [SYNC_TAGS.assistantSounds],
      });
    } finally {
      subscription.dispose();
    }
  });

  test("schedule changes emit a sync tag", async () => {
    const received: AssistantEventEnvelope[] = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        received.push(event);
      },
    });

    try {
      publishSchedulesChanged();
      await waitFor(() => received.length === 1);

      expect(received[0].message).toEqual({
        type: "sync_changed",
        tags: [SYNC_TAGS.assistantSchedules],
      });
    } finally {
      subscription.dispose();
    }
  });

  test("MCP changes emit a sync tag without a client origin", async () => {
    const received: AssistantEventEnvelope[] = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        received.push(event);
      },
    });

    try {
      publishMcpChanged();
      await waitFor(() => received.length === 1);

      expect(received[0].message).toEqual({
        type: "sync_changed",
        tags: [SYNC_TAGS.mcpList],
      });
    } finally {
      subscription.dispose();
    }
  });
});
