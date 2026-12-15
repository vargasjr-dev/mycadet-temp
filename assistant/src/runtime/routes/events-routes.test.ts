import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import type { AssistantEventEnvelope } from "../../api/index.js";
import {
  type AssistantEvent,
  AssistantEventEnvelopeSchema,
} from "../../api/index.js";
import { getOrCreateConversation } from "../../persistence/conversation-key-store.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import {
  conversationKeys,
  conversations,
} from "../../persistence/schema/conversations.js";
import { buildAssistantEvent } from "../assistant-event.js";
import {
  AssistantEventHub,
  assistantEventHub,
} from "../assistant-event-hub.js";
import {
  _resetStreamStateForTesting,
  stampAndBuffer,
} from "../assistant-stream-state.js";
import * as identity from "../local-actor-identity.js";
import {
  BadRequestError,
  NotFoundError,
  ServiceUnavailableError,
} from "./errors.js";
import {
  handleSubscribeAssistantEvents,
  registrationCapabilities,
  ROUTES,
} from "./events-routes.js";
/**
 * Request-body validation for the emit_event route.
 *
 * The handler validates with `parseBody`, so a malformed body is rejected with
 * a `BadRequestError` (→ 400) instead of the raw `ZodError` a bare `.parse()`
 * surfaces — which neither adapter maps, so it becomes a 500 — before any
 * event is emitted.
 *
 * The handler is synchronous, so `parseBody` throws during the call — hence
 * `expect(() => …).toThrow` rather than the `.rejects` form.
 */

const routeFor = (operationId: string) => {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`no route: ${operationId}`);
  }
  return route;
};

describe("emit_event body validation", async () => {
  test("rejects an out-of-enum kind with BadRequestError", async () => {
    expect(() =>
      routeFor("emit_event").handler({
        body: { kind: "bogus" },
      }),
    ).toThrow(BadRequestError);
  });

  test("rejects a body missing kind with BadRequestError", async () => {
    expect(() => routeFor("emit_event").handler({ body: {} })).toThrow(
      BadRequestError,
    );
  });
});

describe("registrationCapabilities", async () => {
  test("each desktop interface derives its full grant from the id alone", async () => {
    expect(registrationCapabilities("windows")).toEqual([
      "host_bash",
      "host_file",
      "host_cu",
      "host_browser",
      "host_ui_snapshot",
    ]);
    expect(registrationCapabilities("macos")).toEqual([
      "host_bash",
      "host_file",
      "host_cu",
      "host_cu_window_capture",
      "host_cu_sequence",
      "host_cu_annotate",
      "host_browser",
      "host_ui_snapshot",
    ]);
  });

  test("chrome-extension serves browser tools only", async () => {
    expect(registrationCapabilities("chrome-extension")).toEqual([
      "host_browser",
    ]);
  });

  test("web and unknown interfaces advertise nothing", async () => {
    expect(registrationCapabilities("web")).toEqual([]);
    expect(registrationCapabilities(null)).toEqual([]);
  });
});

/**
 * Hardening tests for the SSE assistant-events endpoint (PR 7).
 *
 * Covers:
 *   - Hub evicts oldest subscriber when cap is reached.
 *   - SSE route closes evicted subscriber's stream.
 *   - Idle heartbeat comment emission.
 *   - Subscription cleanup on request abort.
 *   - Subscription cleanup on reader cancel.
 */

await initializeDb();

// ── Helpers ───────────────────────────────────────────────────────────────────

function clearTables() {
  const db = getDb();
  db.run("DELETE FROM conversation_keys");
  db.run("DELETE FROM conversations");
}

// ── Hub subscriber cap — eviction ─────────────────────────────────────────────

describe("AssistantEventHub — subscriber cap", async () => {
  test("evicts oldest subscriber when cap is reached", async () => {
    const hub = new AssistantEventHub({ maxSubscribers: 1 });
    const evicted: string[] = [];

    const sub1 = hub.subscribe({
      type: "process",
      callback: () => {},
      onEvict: () => evicted.push("sub1"),
    });
    expect(hub.subscriberCount()).toBe(1);
    expect(sub1.active).toBe(true);

    // Adding sub2 evicts sub1 to make room.
    const sub2 = hub.subscribe({
      type: "process",
      callback: () => {},
      onEvict: () => evicted.push("sub2"),
    });

    expect(hub.subscriberCount()).toBe(1);
    expect(sub1.active).toBe(false);
    expect(sub2.active).toBe(true);
    expect(evicted).toEqual(["sub1"]);

    sub2.dispose();
  });

  test("evicts in FIFO order across multiple overflows", async () => {
    const hub = new AssistantEventHub({ maxSubscribers: 2 });
    const evicted: number[] = [];

    const sub1 = hub.subscribe({
      type: "process",
      callback: () => {},
      onEvict: () => evicted.push(1),
    });
    const sub2 = hub.subscribe({
      type: "process",
      callback: () => {},
      onEvict: () => evicted.push(2),
    });

    // 3rd subscriber evicts oldest (sub1)
    const sub3 = hub.subscribe({
      type: "process",
      callback: () => {},
      onEvict: () => evicted.push(3),
    });
    expect(evicted).toEqual([1]);
    expect(sub1.active).toBe(false);
    expect(sub2.active).toBe(true);

    // 4th subscriber evicts next oldest (sub2)
    const sub4 = hub.subscribe({
      type: "process",
      callback: () => {},
      onEvict: () => evicted.push(4),
    });
    expect(evicted).toEqual([1, 2]);
    expect(sub2.active).toBe(false);
    expect(sub3.active).toBe(true);
    expect(hub.subscriberCount()).toBe(2);

    sub3.dispose();
    sub4.dispose();
  });

  test("maxSubscribers: 0 throws RangeError (nothing to evict)", async () => {
    const hub = new AssistantEventHub({ maxSubscribers: 0 });
    expect(() =>
      hub.subscribe({
        type: "process",
        callback: () => {},
      }),
    ).toThrow(RangeError);
  });

  test("subscribe succeeds after disposal frees a slot", async () => {
    const hub = new AssistantEventHub({ maxSubscribers: 1 });
    const sub = hub.subscribe({
      type: "process",
      callback: () => {},
    });
    sub.dispose();

    // Should not throw now that the slot is free.
    expect(() =>
      hub.subscribe({
        type: "process",
        callback: () => {},
      }),
    ).not.toThrow();
  });

  test("default hub accepts many subscribers without eviction", async () => {
    const hub = new AssistantEventHub();
    const N = 50;
    const subs = Array.from({ length: N }, () =>
      hub.subscribe({
        type: "process",
        callback: () => {},
      }),
    );
    expect(hub.subscriberCount()).toBe(N);
    subs.forEach((s) => s.dispose());
    expect(hub.subscriberCount()).toBe(0);
  });
});

// ── SSE route — eviction on capacity overflow ──────────────────────────────────

describe("SSE route — capacity limit", async () => {
  beforeEach(clearTables);

  test("new connection evicts oldest and returns stream", async () => {
    const hub = new AssistantEventHub({ maxSubscribers: 1 });
    const opts = { hub, heartbeatIntervalMs: 60_000 };

    const ac1 = new AbortController();
    const stream1 = await handleSubscribeAssistantEvents(
      {
        queryParams: { conversationKey: "evict-a" },
        abortSignal: ac1.signal,
      },
      opts,
    );
    expect(stream1).toBeInstanceOf(ReadableStream);
    expect(hub.subscriberCount()).toBe(1);

    const reader1 = stream1.getReader();

    // Second connection evicts first.
    const ac2 = new AbortController();
    const stream2 = await handleSubscribeAssistantEvents(
      {
        queryParams: { conversationKey: "evict-b" },
        abortSignal: ac2.signal,
      },
      opts,
    );
    expect(stream2).toBeInstanceOf(ReadableStream);
    expect(hub.subscriberCount()).toBe(1); // evicted 1, added 1

    // First stream: the immediate heartbeat was enqueued during start(),
    // then eviction closed the controller.  Read past any buffered data
    // until the stream signals done.
    let evictDone = false;
    while (!evictDone) {
      const result = await reader1.read();
      evictDone = result.done;
    }
    expect(evictDone).toBe(true);

    ac2.abort();
  });

  test("throws ServiceUnavailableError when maxSubscribers is 0", async () => {
    const hub = new AssistantEventHub({ maxSubscribers: 0 });

    await expect(() =>
      handleSubscribeAssistantEvents(
        {
          queryParams: { conversationKey: "cap-zero-test" },
          abortSignal: new AbortController().signal,
        },
        { hub },
      ),
    ).toThrow(ServiceUnavailableError);
  });

  test("returns stream when hub has remaining capacity", async () => {
    const hub = new AssistantEventHub({ maxSubscribers: 2 });
    const ac = new AbortController();

    const stream = await handleSubscribeAssistantEvents(
      {
        queryParams: { conversationKey: "cap-ok-test" },
        abortSignal: ac.signal,
      },
      { hub },
    );

    expect(stream).toBeInstanceOf(ReadableStream);
    ac.abort();
  });
});

// ── SSE route — heartbeat ────────────────────────────────────────────────────

describe("SSE route — heartbeat", async () => {
  beforeEach(clearTables);

  test("emits SSE comment frames on the configured interval", async () => {
    const hub = new AssistantEventHub();
    const ac = new AbortController();

    const stream = await handleSubscribeAssistantEvents(
      {
        queryParams: { conversationKey: "hb-emit-test" },
        abortSignal: ac.signal,
      },
      { hub, heartbeatIntervalMs: 10 },
    );

    // Wait for at least one heartbeat interval to fire.
    await new Promise((r) => setTimeout(r, 30));

    const reader = stream.getReader();
    const { value } = await reader.read();
    ac.abort();
    reader.cancel();

    const text = new TextDecoder().decode(value);
    expect(text).toBe(": heartbeat\n\n");
  });

  test("emits multiple heartbeats over time", async () => {
    const hub = new AssistantEventHub();
    const ac = new AbortController();

    const stream = await handleSubscribeAssistantEvents(
      {
        queryParams: { conversationKey: "hb-multi-test" },
        abortSignal: ac.signal,
      },
      { hub, heartbeatIntervalMs: 10 },
    );

    // Wait for several intervals.
    await new Promise((r) => setTimeout(r, 50));

    const chunks: string[] = [];
    const reader = stream.getReader();
    // Drain without blocking by reading with a short deadline.
    for (let i = 0; i < 3; i++) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true }>((r) =>
          setTimeout(() => r({ value: undefined, done: true }), 20),
        ),
      ]);
      if (done || !value) {
        break;
      }
      chunks.push(new TextDecoder().decode(value));
    }

    ac.abort();
    reader.cancel();

    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((c) => c === ": heartbeat\n\n")).toBe(true);
  });
});

// ── SSE route — disconnect cleanup ───────────────────────────────────────────

describe("SSE route — disconnect cleanup", async () => {
  beforeEach(clearTables);

  test("aborting the request disposes the subscription", async () => {
    const hub = new AssistantEventHub();
    const ac = new AbortController();

    await handleSubscribeAssistantEvents(
      {
        queryParams: { conversationKey: "abort-cleanup-test" },
        abortSignal: ac.signal,
      },
      { hub },
    );

    expect(hub.subscriberCount()).toBe(1);

    ac.abort();

    // Give the abort listener a tick to run.
    await new Promise((r) => setTimeout(r, 0));

    expect(hub.subscriberCount()).toBe(0);
  });

  test("cancelling the reader disposes the subscription", async () => {
    const hub = new AssistantEventHub();
    const ac = new AbortController();

    const stream = await handleSubscribeAssistantEvents(
      {
        queryParams: { conversationKey: "cancel-cleanup-test" },
        abortSignal: ac.signal,
      },
      { hub },
    );

    expect(hub.subscriberCount()).toBe(1);

    const reader = stream.getReader();
    await reader.cancel();

    await new Promise((r) => setTimeout(r, 0));

    expect(hub.subscriberCount()).toBe(0);
    ac.abort();
  });
});

/**
 * Tests for SSE client registration via X-Cadet-Client-Id / X-Cadet-Interface-Id
 * headers on the /events endpoint.
 *
 * Validates:
 *   - Client is registered as a hub subscriber on SSE connect
 *   - Client is unregistered on SSE disconnect (abort)
 *   - Client is touched on heartbeat interval
 *   - Missing interfaceId with clientId throws BadRequestError
 *   - Invalid interfaceId throws BadRequestError
 *   - Missing both headers skips registration (backwards compat)
 *   - Duplicate clientId subscribers are deduplicated on reconnect
 *   - disposeClient() force-disconnects all subscribers for a clientId
 */

describe("events client registration", () => {
  // ── Registration on connect ───────────────────────────────────────────────

  test("registers client when both headers are provided", async () => {
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    const stream = await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "test-mac-001",
          "x-cadet-interface-id": "macos",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );

    expect(stream).toBeInstanceOf(ReadableStream);

    const clients = hub.listClients();
    const entry = clients.find((c) => c.clientId === "test-mac-001");
    expect(entry).toBeDefined();
    expect(entry?.interfaceId).toBe("macos");
    expect(entry?.capabilities).toContain("host_bash");
    expect(entry?.type).toBe("client");

    ac.abort();
  });

  test("registers Windows with only its implemented host capabilities", async () => {
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "test-windows-001",
          "x-cadet-interface-id": "windows",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );

    const entry = hub.getClientById("test-windows-001");
    expect(entry?.interfaceId).toBe("windows");
    expect(entry?.capabilities).toEqual([
      "host_bash",
      "host_file",
      "host_cu",
      "host_browser",
      "host_ui_snapshot",
    ]);

    ac.abort();
  });

  test("skips registration when no headers are provided (backwards compat)", async () => {
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    await handleSubscribeAssistantEvents({ abortSignal: ac.signal }, { hub });

    expect(hub.listClients()).toHaveLength(0);

    ac.abort();
  });

  test("skips registration when only interface header is provided", async () => {
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    await handleSubscribeAssistantEvents(
      {
        headers: { "x-cadet-interface-id": "macos" },
        abortSignal: ac.signal,
      },
      { hub },
    );

    expect(hub.listClients()).toHaveLength(0);

    ac.abort();
  });

  // ── Validation ────────────────────────────────────────────────────────────

  test("throws BadRequestError when clientId is provided without interfaceId", async () => {
    const hub = new AssistantEventHub();

    await expect(() =>
      handleSubscribeAssistantEvents(
        {
          headers: { "x-cadet-client-id": "test-mac-001" },
        },
        { hub },
      ),
    ).toThrow(BadRequestError);
    expect(hub.listClients()).toHaveLength(0);
  });

  test("throws BadRequestError when interfaceId is invalid", async () => {
    const hub = new AssistantEventHub();

    await expect(() =>
      handleSubscribeAssistantEvents(
        {
          headers: {
            "x-cadet-client-id": "test-bad-001",
            "x-cadet-interface-id": "not-a-valid-interface",
          },
        },
        { hub },
      ),
    ).toThrow(BadRequestError);
    expect(hub.listClients()).toHaveLength(0);
  });

  // ── Unregistration on disconnect ──────────────────────────────────────────

  test("unregisters client when SSE stream is aborted", async () => {
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    const stream = await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "test-mac-002",
          "x-cadet-interface-id": "macos",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );

    expect(hub.listClients().some((c) => c.clientId === "test-mac-002")).toBe(
      true,
    );

    const reader = stream.getReader();
    await reader.read();

    ac.abort();

    await new Promise((r) => setTimeout(r, 10));

    expect(hub.listClients().some((c) => c.clientId === "test-mac-002")).toBe(
      false,
    );
  });

  test("unregisters client when stream is cancelled", async () => {
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    const stream = await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "test-mac-003",
          "x-cadet-interface-id": "macos",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );

    expect(hub.listClients().some((c) => c.clientId === "test-mac-003")).toBe(
      true,
    );

    await stream.cancel();

    expect(hub.listClients().some((c) => c.clientId === "test-mac-003")).toBe(
      false,
    );
  });

  // ── Heartbeat touch ───────────────────────────────────────────────────────

  test("touches client on heartbeat", async () => {
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    const stream = await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "test-mac-004",
          "x-cadet-interface-id": "macos",
        },
        abortSignal: ac.signal,
      },
      { hub, heartbeatIntervalMs: 50 },
    );

    const clients = hub.listClients();
    const entry = clients.find((c) => c.clientId === "test-mac-004");
    expect(entry).toBeDefined();
    const initialActive = entry?.lastActiveAt.getTime() ?? 0;

    const reader = stream.getReader();
    await reader.read();

    await new Promise((r) => setTimeout(r, 100));

    // Re-query — the entry object is the same reference, so lastActiveAt
    // should have been bumped by touchClient().
    expect(entry?.lastActiveAt.getTime()).toBeGreaterThanOrEqual(initialActive);

    ac.abort();
  });

  // ── Eviction cleanup ──────────────────────────────────────────────────────

  test("unregisters client when evicted by hub capacity limit", async () => {
    const hub = new AssistantEventHub({ maxSubscribers: 1 });

    const ac1 = new AbortController();
    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "evict-me",
          "x-cadet-interface-id": "macos",
        },
        abortSignal: ac1.signal,
      },
      { hub },
    );

    expect(hub.listClients().some((c) => c.clientId === "evict-me")).toBe(true);

    const ac2 = new AbortController();
    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "i-stay",
          "x-cadet-interface-id": "ios",
        },
        abortSignal: ac2.signal,
      },
      { hub },
    );

    expect(hub.listClients().some((c) => c.clientId === "evict-me")).toBe(
      false,
    );
    expect(hub.listClients().some((c) => c.clientId === "i-stay")).toBe(true);

    ac1.abort();
    ac2.abort();
  });

  // ── Capacity limit cleanup ────────────────────────────────────────────────

  test("throws ServiceUnavailableError when hub has zero capacity", async () => {
    const hub = new AssistantEventHub({ maxSubscribers: 0 });

    await expect(() =>
      handleSubscribeAssistantEvents(
        {
          headers: {
            "x-cadet-client-id": "no-room",
            "x-cadet-interface-id": "macos",
          },
        },
        { hub },
      ),
    ).toThrow(ServiceUnavailableError);
    expect(hub.listClients()).toHaveLength(0);
  });

  // ── Client deduplication on reconnect ─────────────────────────────────────

  test("deduplicates stale subscribers when same clientId reconnects", async () => {
    const hub = new AssistantEventHub();
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "dedup-001",
          "x-cadet-interface-id": "chrome-extension",
        },
        abortSignal: ac1.signal,
      },
      { hub },
    );

    expect(hub.listClients()).toHaveLength(1);
    expect(hub.subscriberCount()).toBe(1);

    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "dedup-001",
          "x-cadet-interface-id": "chrome-extension",
        },
        abortSignal: ac2.signal,
      },
      { hub },
    );

    expect(hub.listClients()).toHaveLength(1);
    expect(hub.subscriberCount()).toBe(1);
    expect(hub.listClients()[0]?.clientId).toBe("dedup-001");

    ac1.abort();
    ac2.abort();
  });

  test("deduplication evicts stale entry via onEvict callback", async () => {
    const hub = new AssistantEventHub();
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let evicted = false;

    hub.subscribe({
      type: "client" as const,
      clientId: "evict-cb-001",
      interfaceId: "chrome-extension",
      capabilities: ["host_browser"],
      callback: () => {},
      onEvict: () => {
        evicted = true;
      },
    });

    expect(evicted).toBe(false);

    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "evict-cb-001",
          "x-cadet-interface-id": "chrome-extension",
        },
        abortSignal: ac2.signal,
      },
      { hub },
    );

    expect(evicted).toBe(true);
    expect(hub.listClients()).toHaveLength(1);

    ac1.abort();
    ac2.abort();
  });

  test("different clientIds are not deduplicated", async () => {
    const hub = new AssistantEventHub();
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "client-A",
          "x-cadet-interface-id": "chrome-extension",
        },
        abortSignal: ac1.signal,
      },
      { hub },
    );

    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "client-B",
          "x-cadet-interface-id": "macos",
        },
        abortSignal: ac2.signal,
      },
      { hub },
    );

    expect(hub.listClients()).toHaveLength(2);

    ac1.abort();
    ac2.abort();
  });

  // ── actorPrincipalId capture ──────────────────────────────────────────────

  test("captures actorPrincipalId from x-cadet-actor-principal-id header", async () => {
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "principal-client-001",
          "x-cadet-interface-id": "macos",
          "x-cadet-actor-principal-id": "user-A",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );

    const entry = hub.getClientById("principal-client-001");
    expect(entry?.actorPrincipalId).toBe("user-A");
    expect(hub.getActorPrincipalIdForClient("principal-client-001")).toBe(
      "user-A",
    );

    ac.abort();
  });

  test("registers client with undefined actorPrincipalId when header is absent", async () => {
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "principal-client-002",
          "x-cadet-interface-id": "macos",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );

    const entry = hub.getClientById("principal-client-002");
    expect(entry).toBeDefined();
    expect(entry?.actorPrincipalId).toBeUndefined();
    expect(
      hub.getActorPrincipalIdForClient("principal-client-002"),
    ).toBeUndefined();

    ac.abort();
  });

  // ── disposeClient (force disconnect) ──────────────────────────────────────

  test("disposeClient removes all subscribers for the clientId", async () => {
    const hub = new AssistantEventHub();

    hub.subscribe({
      type: "client" as const,
      clientId: "force-dc-001",
      interfaceId: "chrome-extension",
      capabilities: ["host_browser"],
      callback: () => {},
    });

    expect(hub.listClients()).toHaveLength(1);

    const count = hub.disposeClient("force-dc-001");
    expect(count).toBe(1);
    expect(hub.listClients()).toHaveLength(0);
  });

  test("disposeClient returns 0 for unknown clientId", () => {
    const hub = new AssistantEventHub();
    expect(hub.disposeClient("nonexistent")).toBe(0);
  });

  test("disposeClient fires onEvict for each disposed entry", () => {
    const hub = new AssistantEventHub();
    let evictCount = 0;

    hub.subscribe({
      type: "client" as const,
      clientId: "force-dc-evict",
      interfaceId: "chrome-extension",
      capabilities: ["host_browser"],
      callback: () => {},
      onEvict: () => {
        evictCount++;
      },
    });

    hub.disposeClient("force-dc-evict");
    expect(evictCount).toBe(1);
  });
});

/**
 * Tests for `GET /v1/events/tail` — the replay-by-request companion to the
 * SSE `lastSeenSeq` resume.
 *
 * Pins:
 *  1. The tail is the conversation-filtered ring window with
 *     `seq > fromSeq`, ascending, with `frontier` at the last returned seq.
 *  2. `complete: false` when the ring no longer reaches back to `fromSeq`
 *     (eviction) — the caller must recover from the snapshot alone.
 *  3. Targeting filters are re-applied from the caller's client identity
 *     headers, mirroring the SSE replay path.
 *  4. Input validation rejects missing/invalid params.
 */

const CONV = "conv-a";
const OTHER = "conv-b";

function callTail(
  queryParams: Record<string, string>,
  headers?: Record<string, string>,
) {
  const route = ROUTES.find((entry) => entry.operationId === "events_tail_get");
  if (!route) {
    throw new Error("events_tail_get route not registered");
  }
  return route.handler({ queryParams, headers });
}

function mkEvent(
  overrides: Partial<AssistantEventEnvelope> = {},
): AssistantEventEnvelope {
  const conversationId =
    "conversationId" in overrides ? overrides.conversationId : CONV;
  return {
    id: `uuid-${Math.random().toString(36).slice(2, 10)}`,
    conversationId,
    emittedAt: new Date().toISOString(),
    message: {
      type: "assistant_text_delta",
      conversationId,
      text: "x",
    },
    ...overrides,
  };
}

describe("GET events/tail", async () => {
  beforeEach(() => {
    _resetStreamStateForTesting();
  });

  test("returns the conversation's tail above fromSeq with the frontier", async () => {
    // GIVEN interleaved events across two conversations (seq 1..6)
    for (let i = 0; i < 3; i++) {
      stampAndBuffer(mkEvent()); // CONV: seq 1, 3, 5
      stampAndBuffer(mkEvent({ conversationId: OTHER })); // OTHER: 2, 4, 6
    }

    // WHEN fetching CONV's tail above seq 1 (a snapshot anchored at 1)
    const body = await callTail({ conversationId: CONV, fromSeq: "1" });

    // THEN only CONV's newer events come back, ascending, with the frontier
    expect(body.complete).toBe(true);
    expect(body.events.map((e) => e.seq)).toEqual([3, 5]);
    expect(body.events.every((e) => e.conversationId === CONV)).toBe(true);
    expect(body.frontier).toBe(5);
  });

  test("returns terminal attachment provenance without rewriting the event", async () => {
    stampAndBuffer(
      mkEvent({
        message: {
          type: "message_complete",
          conversationId: CONV,
          messageId: "reply-1",
          attachments: [
            {
              id: "screenshot-1",
              filename: "computer-use-click.png",
              mimeType: "image/png",
              data: "c2NyZWVuc2hvdA==",
              computerUseScreenshot: true,
            },
          ],
        },
      }),
    );

    const body = await callTail({ conversationId: CONV, fromSeq: "0" });

    expect(body.events[0]?.message).toMatchObject({
      type: "message_complete",
      attachments: [
        {
          id: "screenshot-1",
          computerUseScreenshot: true,
        },
      ],
    });
  });

  test("an up-to-date anchor yields an empty but complete tail", async () => {
    // GIVEN three buffered events (seq 1..3)
    for (let i = 0; i < 3; i++) {
      stampAndBuffer(mkEvent());
    }

    // WHEN fetching from the live frontier
    const body = await callTail({ conversationId: CONV, fromSeq: "3" });

    // THEN nothing is missing and the frontier is the anchor itself
    expect(body.complete).toBe(true);
    expect(body.events).toEqual([]);
    expect(body.frontier).toBe(3);
  });

  test("reports complete=false when the ring no longer covers fromSeq", async () => {
    // GIVEN a ring whose oldest retained entry is well past the anchor:
    // overflow the 200-event count bound so seq 1 is evicted
    for (let i = 0; i < 210; i++) {
      stampAndBuffer(mkEvent());
    }

    // WHEN fetching from a pre-eviction anchor
    const body = await callTail({ conversationId: CONV, fromSeq: "1" });

    // THEN no contiguous tail can be served
    expect(body.complete).toBe(false);
    expect(body.events).toEqual([]);
    expect(body.frontier).toBeNull();
  });

  test("re-applies targeting filters from the caller's client identity", async () => {
    // GIVEN an event excluded from a specific client (self-echo suppression)
    stampAndBuffer(mkEvent()); // seq 1 — untargeted
    stampAndBuffer(mkEvent(), { targeting: { excludeClientId: "client-1" } }); // seq 2

    // WHEN the excluded client fetches the tail
    const excluded = await callTail(
      { conversationId: CONV, fromSeq: "0" },
      { "x-cadet-client-id": "client-1", "x-cadet-interface-id": "web" },
    );
    // AND a different client fetches the same tail
    const other = await callTail(
      { conversationId: CONV, fromSeq: "0" },
      { "x-cadet-client-id": "client-2", "x-cadet-interface-id": "web" },
    );

    // THEN the targeted event is withheld only from its excluded client
    expect(excluded.events.map((e) => e.seq)).toEqual([1]);
    expect(other.events.map((e) => e.seq)).toEqual([1, 2]);
  });

  test("returns a principal-targeted event only to that principal's client", async () => {
    stampAndBuffer(mkEvent()); // seq 1, untargeted
    stampAndBuffer(mkEvent(), {
      targeting: { targetActorPrincipalId: "principal-g" },
    }); // seq 2

    const client = {
      "x-cadet-client-id": "c",
      "x-cadet-interface-id": "web",
    };
    const guardian = await callTail(
      { conversationId: CONV, fromSeq: "0" },
      { ...client, "x-cadet-actor-principal-id": "principal-g" },
    );
    const other = await callTail(
      { conversationId: CONV, fromSeq: "0" },
      { ...client, "x-cadet-actor-principal-id": "principal-x" },
    );
    const anonymous = await callTail({ conversationId: CONV, fromSeq: "0" });

    expect(guardian.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(other.events.map((e) => e.seq)).toEqual([1]);
    expect(anonymous.events.map((e) => e.seq)).toEqual([1]);
  });

  test("toSeq bounds the window inclusively and moves the frontier", async () => {
    // GIVEN five buffered events for the conversation (seq 1..5)
    for (let i = 0; i < 5; i++) {
      stampAndBuffer(mkEvent());
    }

    // WHEN fetching (1, 3] — the caller already has 4+ from live delivery
    const body = await callTail({
      conversationId: CONV,
      fromSeq: "1",
      toSeq: "3",
    });

    // THEN only the hole comes back, with the frontier at the bound
    expect(body.complete).toBe(true);
    expect(body.events.map((e) => e.seq)).toEqual([2, 3]);
    expect(body.frontier).toBe(3);
  });

  test("rejects missing or invalid params", async () => {
    await expect(() => callTail({ fromSeq: "1" })).toThrow(BadRequestError);
    await expect(() => callTail({ conversationId: CONV })).toThrow(
      BadRequestError,
    );
    await expect(() =>
      callTail({ conversationId: CONV, fromSeq: "not-a-number" }),
    ).toThrow(BadRequestError);
    await expect(() =>
      callTail({ conversationId: CONV, fromSeq: "-1" }),
    ).toThrow(BadRequestError);
    await expect(() =>
      callTail({ conversationId: CONV, fromSeq: "1.5" }),
    ).toThrow(BadRequestError);
    await expect(() =>
      callTail({ conversationId: CONV, fromSeq: "5", toSeq: "3" }),
    ).toThrow(BadRequestError);
    await expect(() =>
      callTail({ conversationId: CONV, fromSeq: "1", toSeq: "x" }),
    ).toThrow(BadRequestError);
  });
});

/**
 * Regression tests for the SSE registration dev-bypass actor principal
 * translation.
 *
 * In `DISABLE_HTTP_AUTH=true` (cloud-managed) deployments the synthetic
 * dev-bypass `AuthContext` injects `actorPrincipalId="dev-bypass"` for every
 * request. Trust resolution still resolves to the real local guardian's
 * principalId via `resolveLocalPrincipalTrustContext`. Without translation,
 * `ClientEntry.actorPrincipalId === "dev-bypass"` and
 * `ToolContext.sourceActorPrincipalId === "<real-guardian>"` mismatch, so the
 * same-user check in HostBashProxy / HostFileProxy / HostCuProxy /
 * conversation-surfaces rejects every targeted host proxy invocation and the
 * auto-resolve path silently falls through to untargeted broadcast.
 *
 * The events-routes handler translates `"dev-bypass"` to the real guardian's
 * principalId at registration time so both sides agree. This keeps targeted
 * host proxy execution working on Docker / cloud-managed deployments.
 */

let fakeHttpAuthDisabled = false;

// Manually-resolvable async resolutions, in call order, so tests control
// exactly when the SSE self-heal lookup completes.
const pendingAsyncResolutions: Array<(value: string | undefined) => void> = [];

/** Options each async resolution was called with, in the same order. */
const asyncResolutionOptions: Array<{ forceRefresh?: boolean } | undefined> =
  [];

/** Let the fire-and-forget heal promise chain settle. */
async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Poll until `predicate` holds, for assertions that depend on the heal's
 * retry backoff timer rather than on promise settling alone.
 */
async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("waitFor timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("events SSE registration — dev-bypass actor translation", () => {
  function interceptGuardianLookup() {
    return spyOn(
      identity,
      "resolveActorPrincipalIdForLocalGuardian",
    ).mockImplementation((rawHeader, options) => {
      if (rawHeader !== "dev-bypass" || !fakeHttpAuthDisabled) {
        return Promise.resolve(rawHeader);
      }
      asyncResolutionOptions.push(options);
      return new Promise<string | undefined>((resolve) =>
        pendingAsyncResolutions.push(resolve),
      );
    });
  }
  let lookup: ReturnType<typeof interceptGuardianLookup>;
  beforeAll(() => {
    lookup = interceptGuardianLookup();
  });
  afterAll(() => lookup.mockRestore());
  beforeEach(() => {
    pendingAsyncResolutions.length = 0;
    asyncResolutionOptions.length = 0;
  });

  test("translates 'dev-bypass' to the real guardian principalId when auth is disabled", async () => {
    fakeHttpAuthDisabled = true;
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    const stream = handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "devbypass-client-001",
          "x-cadet-interface-id": "macos",
          "x-cadet-actor-principal-id": "dev-bypass",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );
    pendingAsyncResolutions.shift()!("guardian-real-id");
    await stream;

    const entry = hub.getClientById("devbypass-client-001");
    expect(entry?.actorPrincipalId).toBe("guardian-real-id");
    expect(hub.getActorPrincipalIdForClient("devbypass-client-001")).toBe(
      "guardian-real-id",
    );

    ac.abort();
  });

  test("registers without principalId when dev-bypass is set but no guardian is bound", async () => {
    fakeHttpAuthDisabled = true;
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    const stream = handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "devbypass-client-002",
          "x-cadet-interface-id": "macos",
          "x-cadet-actor-principal-id": "dev-bypass",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );
    pendingAsyncResolutions.shift()!(undefined);
    await stream;

    const entry = hub.getClientById("devbypass-client-002");
    expect(entry).toBeDefined();
    expect(entry?.actorPrincipalId).toBeUndefined();

    ac.abort();
  });

  test("self-heals a registration that resolved without a principal once the retry lookup succeeds", async () => {
    fakeHttpAuthDisabled = true;

    const ac = new AbortController();
    const hub = new AssistantEventHub();

    const stream = handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "heal-client-001",
          "x-cadet-interface-id": "chrome-extension",
          "x-cadet-actor-principal-id": "dev-bypass",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );
    pendingAsyncResolutions.shift()!(undefined); // registration-time lookup misses
    await stream;

    // Registered without a principal, heal lookup in flight.
    expect(hub.getActorPrincipalIdForClient("heal-client-001")).toBeUndefined();
    expect(pendingAsyncResolutions).toHaveLength(1);

    pendingAsyncResolutions.shift()!("guardian-real-id");
    await flushMicrotasks();

    // Hub record patched: a host-proxy request registered now snapshots the
    // real principal, so the result-route same-actor check passes.
    expect(hub.getActorPrincipalIdForClient("heal-client-001")).toBe(
      "guardian-real-id",
    );

    ac.abort();
  });

  test("does not start the heal lookup when the registration resolution succeeded", async () => {
    fakeHttpAuthDisabled = true;

    const ac = new AbortController();
    const hub = new AssistantEventHub();

    const stream = handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "warm-client-001",
          "x-cadet-interface-id": "macos",
          "x-cadet-actor-principal-id": "dev-bypass",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );
    pendingAsyncResolutions.shift()!("guardian-real-id");
    await stream;

    expect(pendingAsyncResolutions).toHaveLength(0);

    ac.abort();
  });

  test("does not start the heal lookup for connections without a dev-bypass principal", async () => {
    fakeHttpAuthDisabled = true;
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    // Legacy connection with no actor-principal header at all: it registers
    // without a principal and must stay that way (no dev-bypass translation).
    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "legacy-client-001",
          "x-cadet-interface-id": "macos",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );

    expect(pendingAsyncResolutions).toHaveLength(0);
    expect(
      hub.getActorPrincipalIdForClient("legacy-client-001"),
    ).toBeUndefined();

    ac.abort();
  });

  test("a stale heal cannot patch the subscription that replaced it (reconnect race)", async () => {
    fakeHttpAuthDisabled = true;

    const ac1 = new AbortController();
    const hub = new AssistantEventHub();

    const stream1 = handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "race-client-001",
          "x-cadet-interface-id": "macos",
          "x-cadet-actor-principal-id": "dev-bypass",
        },
        abortSignal: ac1.signal,
      },
      { hub },
    );
    pendingAsyncResolutions.shift()!(undefined); // registration-time lookup misses
    await stream1;
    expect(pendingAsyncResolutions).toHaveLength(1);
    const staleHeal = pendingAsyncResolutions.shift()!;

    // Client reconnects before the first heal resolves; gateway is up now.
    const ac2 = new AbortController();
    const stream2 = handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "race-client-001",
          "x-cadet-interface-id": "macos",
          "x-cadet-actor-principal-id": "dev-bypass",
        },
        abortSignal: ac2.signal,
      },
      { hub },
    );
    pendingAsyncResolutions.shift()!("guardian-current");
    await stream2;

    // The stale heal resolves late with a different value; it is keyed to
    // the disposed connection, so the live record must be untouched.
    staleHeal("guardian-stale");
    await flushMicrotasks();

    expect(hub.getActorPrincipalIdForClient("race-client-001")).toBe(
      "guardian-current",
    );

    ac1.abort();
    ac2.abort();
  });

  test("retries the heal after a failed lookup instead of giving up for the connection's lifetime", async () => {
    // The gateway IPC returns null on any transport failure, so the first
    // lookup can miss even when a guardian is bound. A subscription left
    // principal-less rejects every host-proxy result it submits, so the heal
    // has to outlive one miss rather than stopping there.
    fakeHttpAuthDisabled = true;

    const ac = new AbortController();
    const hub = new AssistantEventHub();

    const stream = handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "retry-client-001",
          "x-cadet-interface-id": "chrome-extension",
          "x-cadet-actor-principal-id": "dev-bypass",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );
    pendingAsyncResolutions.shift()!(undefined); // registration-time lookup misses
    await stream;

    // First heal attempt fails (gateway not reachable yet).
    expect(pendingAsyncResolutions).toHaveLength(1);
    pendingAsyncResolutions.shift()!(undefined);
    await flushMicrotasks();
    expect(
      hub.getActorPrincipalIdForClient("retry-client-001"),
    ).toBeUndefined();

    // The retry fires on the backoff and succeeds this time.
    await waitFor(() => pendingAsyncResolutions.length === 1);
    pendingAsyncResolutions.shift()!("guardian-real-id");
    await flushMicrotasks();

    expect(hub.getActorPrincipalIdForClient("retry-client-001")).toBe(
      "guardian-real-id",
    );

    // Every attempt must bypass the guardian-delivery cache. A successful read
    // that finds no binding is cached for minutes, which outlives the retry
    // schedule, so a cached read would spend all attempts on the same answer
    // and never observe a binding created in between.
    expect(asyncResolutionOptions).toEqual([
      undefined, // registration-time read may use the cache
      { forceRefresh: true },
      { forceRefresh: true },
    ]);

    ac.abort();
  });

  test("needsActorPrincipalHeal reports only live, principal-less client subscriptions", () => {
    const hub = new AssistantEventHub();
    const bare = hub.subscribe({
      type: "client",
      clientId: "needs-heal-001",
      interfaceId: "chrome-extension",
      capabilities: [],
      callback: () => {},
    });
    const withPrincipal = hub.subscribe({
      type: "client",
      clientId: "needs-heal-002",
      interfaceId: "macos",
      capabilities: [],
      actorPrincipalId: "guardian-real-id",
      callback: () => {},
    });
    const process = hub.subscribe({ type: "process", callback: () => {} });

    expect(hub.needsActorPrincipalHeal(bare.connectionId)).toBe(true);
    expect(hub.needsActorPrincipalHeal(withPrincipal.connectionId)).toBe(false);
    expect(hub.needsActorPrincipalHeal(process.connectionId)).toBe(false);
    expect(hub.needsActorPrincipalHeal("conn-does-not-exist")).toBe(false);

    // A disposed connection stops needing a heal, which is what ends the
    // retry loop when a client disconnects mid-backoff.
    bare.dispose();
    expect(hub.needsActorPrincipalHeal(bare.connectionId)).toBe(false);

    withPrincipal.dispose();
    process.dispose();
  });

  test("fillClientActorPrincipalId never overwrites a present principal", () => {
    const hub = new AssistantEventHub();
    const sub = hub.subscribe({
      type: "client",
      clientId: "direct-client-001",
      interfaceId: "macos",
      capabilities: [],
      actorPrincipalId: "existing-principal",
      callback: () => {},
    });

    hub.fillClientActorPrincipalId(sub.connectionId, "other-principal");
    expect(hub.getActorPrincipalIdForClient("direct-client-001")).toBe(
      "existing-principal",
    );

    // Unknown connection id is a no-op.
    hub.fillClientActorPrincipalId("conn-does-not-exist", "other-principal");
    expect(hub.getActorPrincipalIdForClient("direct-client-001")).toBe(
      "existing-principal",
    );

    sub.dispose();
  });

  test("does NOT translate when auth is enabled (production mode)", async () => {
    // Defense in depth: make sure we never silently rewrite a real
    // principalId that legitimately happens to be the literal "dev-bypass"
    // string in a non-dev-bypass deployment. The translation is gated on
    // isHttpAuthDisabled() === true.
    fakeHttpAuthDisabled = false;
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "prod-client-003",
          "x-cadet-interface-id": "macos",
          "x-cadet-actor-principal-id": "dev-bypass",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );

    const entry = hub.getClientById("prod-client-003");
    expect(entry?.actorPrincipalId).toBe("dev-bypass");

    ac.abort();
  });

  test("passes through non-dev-bypass principalId verbatim in dev-bypass mode", async () => {
    // Edge case: a service-token connection that happens to be made while
    // the daemon runs in DISABLE_HTTP_AUTH=true mode should still register
    // with its own principalId, not the guardian's.
    fakeHttpAuthDisabled = true;
    const ac = new AbortController();
    const hub = new AssistantEventHub();

    await handleSubscribeAssistantEvents(
      {
        headers: {
          "x-cadet-client-id": "service-client-004",
          "x-cadet-interface-id": "macos",
          "x-cadet-actor-principal-id": "service-account-A",
        },
        abortSignal: ac.signal,
      },
      { hub },
    );

    const entry = hub.getClientById("service-client-004");
    expect(entry?.actorPrincipalId).toBe("service-account-A");

    ac.abort();
  });
});

/**
 * `GET /v1/events` (`handleSubscribeAssistantEvents`) — bilingual scope
 * resolution. Two query params are accepted, with distinct semantics:
 *
 *   - `?conversationId=<internal-id>` — looks up the conversation row
 *     directly by its assistant-minted id. 404 if not found. Does NOT
 *     materialise a new row.
 *   - `?conversationKey=<external-key>` — resolves via the
 *     `conversation_keys` table; materialises on first use. Ignored when
 *     `conversationId` is also supplied.
 */

describe("GET /v1/events — bilingual scope query params", () => {
  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM conversation_keys");
    db.run("DELETE FROM conversations");
  });

  test("?conversationId=<existing-id> scopes the stream to that conversation", async () => {
    // Materialise a conversation via the key path, then subscribe to it
    // directly by its internal id.
    const { conversationId } = getOrCreateConversation("sse-id-scope-source");

    const ac = new AbortController();
    const testHub = new AssistantEventHub();

    const stream = await handleSubscribeAssistantEvents(
      {
        queryParams: { conversationId },
        abortSignal: ac.signal,
      },
      { hub: testHub },
    );

    const reader = stream.getReader();
    // Consume the initial heartbeat.
    const heartbeat = await reader.read();
    expect(new TextDecoder().decode(heartbeat.value)).toBe(": heartbeat\n\n");

    // Publish an event scoped to that conversation — should be delivered.
    await testHub.publish(
      buildAssistantEvent({ type: "message_complete" }, conversationId),
    );

    const { value, done } = await reader.read();
    ac.abort();

    expect(done).toBe(false);
    const frame = new TextDecoder().decode(value);
    expect(frame).toContain("event: assistant_event");
    expect(frame).toContain(`"conversationId":"${conversationId}"`);
  });

  test("?conversationId=<non-existent-id> throws NotFoundError", async () => {
    await expect(() =>
      handleSubscribeAssistantEvents({
        queryParams: { conversationId: "does-not-exist" },
        abortSignal: new AbortController().signal,
      }),
    ).toThrow(NotFoundError);
  });

  test("?conversationId is honored and ?conversationKey is ignored when both are present", async () => {
    // Materialise two distinct conversations: one we'll subscribe to by id,
    // one we'll publish to via the ignored key.
    const { conversationId: idConv } = getOrCreateConversation("sse-id-wins");
    const { conversationId: keyConv } =
      getOrCreateConversation("sse-key-ignored");
    expect(idConv).not.toBe(keyConv);

    const ac = new AbortController();
    const testHub = new AssistantEventHub();

    const stream = await handleSubscribeAssistantEvents(
      {
        queryParams: {
          conversationId: idConv,
          conversationKey: "sse-key-ignored",
        },
        abortSignal: ac.signal,
      },
      { hub: testHub },
    );
    const reader = stream.getReader();
    await reader.read(); // heartbeat

    // Publish on the "key" conversation — should NOT be delivered (filter
    // is locked to idConv because conversationId wins).
    await testHub.publish(
      buildAssistantEvent({ type: "message_complete" }, keyConv),
    );
    // Publish on the "id" conversation — should be delivered.
    await testHub.publish(
      buildAssistantEvent({ type: "message_complete" }, idConv),
    );

    const { value } = await reader.read();
    ac.abort();
    const frame = new TextDecoder().decode(value);

    expect(frame).toContain(`"conversationId":"${idConv}"`);
    expect(frame).not.toContain(`"conversationId":"${keyConv}"`);
  });

  test("empty conversationId is rejected with BadRequestError", async () => {
    await expect(() =>
      handleSubscribeAssistantEvents({
        queryParams: { conversationId: "" },
        abortSignal: new AbortController().signal,
      }),
    ).toThrow(BadRequestError);
  });

  test("empty conversationKey is still rejected (legacy parity)", async () => {
    await expect(() =>
      handleSubscribeAssistantEvents({
        queryParams: { conversationKey: "" },
        abortSignal: new AbortController().signal,
      }),
    ).toThrow(BadRequestError);
  });
});

/**
 * HTTP parity tests for the SSE assistant-events endpoint.
 *
 * Asserts that every streaming/delta AssistantEvent type is preserved
 * exactly — field-for-field — when delivered through the SSE route.
 *
 * Message types covered:
 *   - assistant_text_delta
 *   - assistant_thinking_delta
 *   - tool_input_delta
 *   - tool_output_chunk
 *   - tool_result
 *   - message_request_complete (request-level terminal)
 *   - message_complete   (terminal)
 *   - generation_handoff (terminal)
 *   - generation_cancelled (terminal)
 */

const wireEnvelopeSchema = AssistantEventEnvelopeSchema.extend({
  message: z.object({ type: z.string() }).passthrough(),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Subscribe to the SSE endpoint for a given conversationKey, publish one
 * event, read the first SSE frame, and return the parsed AssistantEventEnvelope.
 *
 * Uses handleSubscribeAssistantEvents directly (bypassing HTTP) to avoid
 * chunked-transfer buffering in Bun's loopback implementation.
 */
async function publishAndReadFrame(
  conversationKey: string,
  message: AssistantEvent,
) {
  const { conversationId } = getOrCreateConversation(conversationKey);

  const ac = new AbortController();

  const stream = await handleSubscribeAssistantEvents({
    queryParams: { conversationKey },
    abortSignal: ac.signal,
  });

  const event = buildAssistantEvent(message, conversationId);
  await assistantEventHub.publish(event);

  const reader = stream.getReader();

  // The first chunk is the immediate heartbeat comment enqueued in start().
  await reader.read();

  // The second chunk is the actual assistant event.
  const { value } = await reader.read();
  ac.abort();

  const frame = new TextDecoder().decode(value);
  // SSE frame: "event: assistant_event\nid: <id>\ndata: <json>\n\n"
  const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
  if (!dataLine) {
    throw new Error(`No data line in SSE frame:\n${frame}`);
  }
  return wireEnvelopeSchema.parse(JSON.parse(dataLine.slice("data: ".length)));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SSE HTTP parity — streaming/delta message types", () => {
  beforeEach(() => {
    const db = getDb();
    db.delete(conversationKeys).run();
    db.delete(conversations).run();
  });

  // ── assistant_text_delta ─────────────────────────────────────────────────

  test("preserves assistant_text_delta payload", async () => {
    const msg = {
      type: "assistant_text_delta" as const,
      text: "Hello, world!",
      conversationId: "conv-text-delta",
    };
    const event = await publishAndReadFrame("parity-text-delta", msg);

    expect(event.message.type).toBe("assistant_text_delta");
    const m = event.message;
    expect(m.text).toBe("Hello, world!");
    expect(m.conversationId).toBe("conv-text-delta");
  });

  test("preserves assistant_text_delta without optional conversationId", async () => {
    const msg = {
      type: "assistant_text_delta" as const,
      text: "No session here",
    };
    const event = await publishAndReadFrame("parity-text-delta-nosession", msg);

    const m = event.message;
    expect(m.type).toBe("assistant_text_delta");
    expect(m.text).toBe("No session here");
    expect(m.conversationId).toBeUndefined();
  });

  // ── assistant_thinking_delta ─────────────────────────────────────────────

  test("preserves assistant_thinking_delta payload", async () => {
    const msg = {
      type: "assistant_thinking_delta" as const,
      thinking: "Let me reason through this...",
      conversationId: "conv-thinking-test",
      timestampMs: 1_700_000_000_000,
    };
    const event = await publishAndReadFrame("parity-thinking-delta", msg);

    expect(event.message.type).toBe("assistant_thinking_delta");
    const m = event.message;
    expect(m.thinking).toBe("Let me reason through this...");
    expect(m.conversationId).toBe("conv-thinking-test");
    expect(m.timestampMs).toBe(1_700_000_000_000);
  });

  // ── tool_input_delta ─────────────────────────────────────────────────────

  test("preserves tool_input_delta payload", async () => {
    const msg = {
      type: "tool_input_delta" as const,
      toolName: "bash",
      content: '{"command": "ls -la"}',
      conversationId: "conv-tool-input",
    };
    const event = await publishAndReadFrame("parity-tool-input-delta", msg);

    expect(event.message.type).toBe("tool_input_delta");
    const m = event.message;
    expect(m.toolName).toBe("bash");
    expect(m.content).toBe('{"command": "ls -la"}');
    expect(m.conversationId).toBe("conv-tool-input");
  });

  // ── tool_output_chunk ────────────────────────────────────────────────────

  test("preserves tool_output_chunk payload", async () => {
    const msg = {
      type: "tool_output_chunk" as const,
      chunk: "total 42\n-rw-r--r-- 1 user group 1234 Jan 1 00:00 file.ts",
      conversationId: "conv-tool-output",
      subType: "tool_complete" as const,
      subToolName: "bash",
      subToolInput: "ls -la",
      subToolIsError: false,
      subToolId: "tool-abc-123",
    };
    const event = await publishAndReadFrame("parity-tool-output-chunk", msg);

    expect(event.message.type).toBe("tool_output_chunk");
    const m = event.message;
    expect(m.chunk).toBe(msg.chunk);
    expect(m.conversationId).toBe("conv-tool-output");
    expect(m.subType).toBe("tool_complete");
    expect(m.subToolName).toBe("bash");
    expect(m.subToolInput).toBe("ls -la");
    expect(m.subToolIsError).toBe(false);
    expect(m.subToolId).toBe("tool-abc-123");
  });

  test("preserves minimal tool_output_chunk (chunk only)", async () => {
    const msg = {
      type: "tool_output_chunk" as const,
      chunk: "stdout line 1\n",
    };
    const event = await publishAndReadFrame(
      "parity-tool-output-chunk-minimal",
      msg,
    );

    const m = event.message;
    expect(m.type).toBe("tool_output_chunk");
    expect(m.chunk).toBe("stdout line 1\n");
  });

  // ── tool_result ──────────────────────────────────────────────────────────

  test("preserves tool_result payload", async () => {
    const msg = {
      type: "tool_result" as const,
      toolName: "read_file",
      result: "File contents here",
      isError: false,
      conversationId: "conv-tool-result",
      status: "success",
    };
    const event = await publishAndReadFrame("parity-tool-result", msg);

    expect(event.message.type).toBe("tool_result");
    const m = event.message;
    expect(m.toolName).toBe("read_file");
    expect(m.result).toBe("File contents here");
    expect(m.isError).toBe(false);
    expect(m.conversationId).toBe("conv-tool-result");
    expect(m.status).toBe("success");
  });

  test("preserves tool_result with error flag", async () => {
    const msg = {
      type: "tool_result" as const,
      toolName: "bash",
      result: "Command not found: foobar",
      isError: true,
    };
    const event = await publishAndReadFrame("parity-tool-result-error", msg);

    const m = event.message;
    expect(m.type).toBe("tool_result");
    expect(m.isError).toBe(true);
    expect(m.result).toBe("Command not found: foobar");
  });

  // ── message_complete (terminal) ──────────────────────────────────────────

  test("preserves message_complete payload", async () => {
    const msg = {
      type: "message_complete" as const,
      conversationId: "conv-msg-complete",
    };
    const event = await publishAndReadFrame("parity-message-complete", msg);

    expect(event.message.type).toBe("message_complete");
    const m = event.message;
    expect(m.conversationId).toBe("conv-msg-complete");
  });

  test("preserves message_complete without conversationId", async () => {
    const msg = { type: "message_complete" as const };
    const event = await publishAndReadFrame(
      "parity-message-complete-nosession",
      msg,
    );

    expect(event.message.type).toBe("message_complete");
  });

  // ── message_request_complete (request-level terminal) ───────────────────

  test("preserves message_request_complete payload", async () => {
    const msg = {
      type: "message_request_complete" as const,
      conversationId: "conv-msg-request-complete",
      requestId: "req-123",
      runStillActive: true,
    };
    const event = await publishAndReadFrame(
      "parity-message-request-complete",
      msg,
    );

    expect(event.message.type).toBe("message_request_complete");
    const m = event.message;
    expect(m.conversationId).toBe("conv-msg-request-complete");
    expect(m.requestId).toBe("req-123");
    expect(m.runStillActive).toBe(true);
  });

  // ── generation_handoff (terminal) ────────────────────────────────────────

  test("preserves generation_handoff payload", async () => {
    const msg = {
      type: "generation_handoff" as const,
      conversationId: "conv-handoff",
      requestId: "req-xyz-789",
      queuedCount: 2,
    };
    const event = await publishAndReadFrame("parity-generation-handoff", msg);

    expect(event.message.type).toBe("generation_handoff");
    const m = event.message;
    expect(m.conversationId).toBe("conv-handoff");
    expect(m.requestId).toBe("req-xyz-789");
    expect(m.queuedCount).toBe(2);
  });

  // ── generation_cancelled (terminal) ─────────────────────────────────────

  test("preserves generation_cancelled payload", async () => {
    const msg = {
      type: "generation_cancelled" as const,
      conversationId: "conv-cancelled",
    };
    const event = await publishAndReadFrame("parity-generation-cancelled", msg);

    expect(event.message.type).toBe("generation_cancelled");
    const m = event.message;
    expect(m.conversationId).toBe("conv-cancelled");
  });

  // ── Envelope integrity ───────────────────────────────────────────────────

  test("SSE envelope preserves conversationId across all event types", async () => {
    const conversationKey = "parity-envelope-check";
    const { conversationId } = getOrCreateConversation(conversationKey);

    const ac = new AbortController();
    const stream = await handleSubscribeAssistantEvents({
      queryParams: { conversationKey },
      abortSignal: ac.signal,
    });

    const msg: AssistantEvent = {
      type: "assistant_text_delta" as const,
      text: "envelope test",
    };
    const published = buildAssistantEvent(msg, conversationId);
    await assistantEventHub.publish(published);

    const reader = stream.getReader();

    // The first chunk is the immediate heartbeat comment enqueued in start().
    await reader.read();

    // The second chunk is the actual assistant event.
    const { value } = await reader.read();
    ac.abort();

    const frame = new TextDecoder().decode(value);
    const dataLine = frame.split("\n").find((l) => l.startsWith("data: "))!;
    const received = wireEnvelopeSchema.parse(
      JSON.parse(dataLine.slice("data: ".length)),
    );

    // Envelope fields
    expect(received.id).toBe(published.id);
    expect(received.conversationId).toBe(conversationId);
    expect(received.emittedAt).toBe(published.emittedAt);
    // SSE frame fields
    expect(frame).toContain("event: assistant_event");
    expect(frame).toContain(`id: ${published.id}`);
  });
});

/**
 * HTTP-layer tests for the B7.2 reconnect handler on GET /v1/events.
 *
 * Covers:
 *   - replay of buffered events when `lastSeenSeq` is in-window
 *   - cursor older than the ring -> connection goes live without any
 *     extra wire signal (client is expected to detect the seq jump
 *     and refetch via the messages API)
 *   - omitted `lastSeenSeq` falls through to legacy live-only behavior
 *   - dedup against live events that race in mid-replay
 *   - malformed `lastSeenSeq` query param rejected with 400
 */

const decoder = new TextDecoder();

async function readFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> {
  const { value, done } = await reader.read();
  expect(done).toBe(false);
  return decoder.decode(value);
}

describe("SSE reconnect replay (B7.2)", async () => {
  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM conversation_keys");
    db.run("DELETE FROM conversations");
    _resetStreamStateForTesting();
  });

  afterEach(() => {
    _resetStreamStateForTesting();
  });

  test("replays buffered events with seq > lastSeenSeq before the first heartbeat", async () => {
    const { conversationId } = getOrCreateConversation("reconnect-replay");

    // Stamp three events into the ring as if they had already been
    // broadcast prior to the client's reconnect. Seqs start at 1, so
    // these get seqs 1, 2, 3.
    const events = [
      buildAssistantEvent({ type: "message_complete" }, conversationId),
      buildAssistantEvent({ type: "message_complete" }, conversationId),
      buildAssistantEvent({ type: "message_complete" }, conversationId),
    ];
    for (const event of events) {
      stampAndBuffer(event);
    }

    const ac = new AbortController();
    const stream = await handleSubscribeAssistantEvents({
      queryParams: {
        conversationKey: "reconnect-replay",
        lastSeenSeq: "1",
      },
      abortSignal: ac.signal,
    });

    const reader = stream.getReader();

    // Frames 1-2 are the two events with seq > 1 (i.e. seqs 2 and 3),
    // emitted before the initial heartbeat.
    const frame1 = await readFrame(reader);
    expect(frame1).toContain("event: assistant_event");
    expect(frame1).toContain('"seq":2');

    const frame2 = await readFrame(reader);
    expect(frame2).toContain('"seq":3');

    // Then the heartbeat.
    const heartbeat = await readFrame(reader);
    expect(heartbeat).toBe(": heartbeat\n\n");

    ac.abort();
  });

  test("unfiltered connection replays events across conversations from one global cursor", async () => {
    // The web app rides a single unfiltered (assistant-wide) SSE
    // connection that multiplexes every conversation. Because `seq` is
    // one global counter, a single `lastSeenSeq` resumes the whole
    // stream -- replay must return the missed events from BOTH
    // conversations, interleaved in global seq order.
    const { conversationId: convA } = getOrCreateConversation("multi-conv-a");
    const { conversationId: convB } = getOrCreateConversation("multi-conv-b");

    stampAndBuffer(buildAssistantEvent({ type: "message_complete" }, convA)); // seq 1
    stampAndBuffer(buildAssistantEvent({ type: "message_complete" }, convB)); // seq 2
    stampAndBuffer(buildAssistantEvent({ type: "message_complete" }, convA)); // seq 3
    stampAndBuffer(buildAssistantEvent({ type: "message_complete" }, convB)); // seq 4

    const ac = new AbortController();
    // No conversation scope -> unfiltered connection.
    const stream = await handleSubscribeAssistantEvents({
      queryParams: { lastSeenSeq: "1" },
      abortSignal: ac.signal,
    });

    const reader = stream.getReader();

    // seqs 2, 3, 4 replay in global order regardless of conversation.
    const f2 = await readFrame(reader);
    expect(f2).toContain('"seq":2');
    expect(f2).toContain(convB);

    const f3 = await readFrame(reader);
    expect(f3).toContain('"seq":3');
    expect(f3).toContain(convA);

    const f4 = await readFrame(reader);
    expect(f4).toContain('"seq":4');
    expect(f4).toContain(convB);

    const heartbeat = await readFrame(reader);
    expect(heartbeat).toBe(": heartbeat\n\n");

    ac.abort();
  });

  test("connects live without replay when lastSeenSeq is older than the ring's oldest entry", async () => {
    // When the client's cursor is older than the ring can serve, the
    // route deliberately does NOT signal anything special over the
    // wire -- the connection just goes live. The client is expected to
    // detect the gap from the seq jump on its first live event and
    // refetch via the existing messages API.
    const { conversationId } = getOrCreateConversation(
      "reconnect-out-of-window",
    );

    // Push 202 events through stampAndBuffer so the ring's natural
    // count-based eviction (cap 200) drops seqs 1 and 2. A cursor of
    // 0 then falls outside what getReplayWindow can serve.
    for (let i = 0; i < 202; i++) {
      stampAndBuffer(
        buildAssistantEvent({ type: "message_complete" }, conversationId),
      );
    }
    const { _peekStreamForTesting } =
      await import("../assistant-stream-state.js");
    const peek = _peekStreamForTesting();
    expect(peek.oldestSeq).toBe(3);
    expect(peek.newestSeq).toBe(202);

    const ac = new AbortController();
    const stream = await handleSubscribeAssistantEvents({
      queryParams: {
        conversationKey: "reconnect-out-of-window",
        lastSeenSeq: "0",
      },
      abortSignal: ac.signal,
    });

    const reader = stream.getReader();

    // No replay events ahead of the heartbeat -- the cursor was
    // unserviceable so the route emits nothing extra.
    const heartbeat = await readFrame(reader);
    expect(heartbeat).toBe(": heartbeat\n\n");

    ac.abort();
  });

  test("omitting lastSeenSeq skips replay entirely (legacy live-only behavior)", async () => {
    const { conversationId } = getOrCreateConversation("reconnect-noparam");

    // Pre-fill the ring -- without the cursor, these MUST NOT be replayed.
    stampAndBuffer(
      buildAssistantEvent({ type: "message_complete" }, conversationId),
    );
    stampAndBuffer(
      buildAssistantEvent({ type: "message_complete" }, conversationId),
    );

    const ac = new AbortController();
    const stream = await handleSubscribeAssistantEvents({
      queryParams: { conversationKey: "reconnect-noparam" },
      abortSignal: ac.signal,
    });

    const reader = stream.getReader();

    // First frame is the heartbeat -- no replay events ahead of it.
    const heartbeat = await readFrame(reader);
    expect(heartbeat).toBe(": heartbeat\n\n");

    ac.abort();
  });

  test("dedupes a buffered event when it also races through the live callback", async () => {
    const { conversationId } = getOrCreateConversation("reconnect-dedup");

    // Stamp two events. Seqs start at 1, so eventA=1 and eventB=2.
    const eventA = buildAssistantEvent(
      { type: "message_complete" },
      conversationId,
    );
    const eventB = buildAssistantEvent(
      { type: "message_complete" },
      conversationId,
    );
    stampAndBuffer(eventA); // seq 1
    stampAndBuffer(eventB); // seq 2

    const ac = new AbortController();
    const testHub = new AssistantEventHub();
    const stream = await handleSubscribeAssistantEvents(
      {
        queryParams: {
          conversationKey: "reconnect-dedup",
          lastSeenSeq: "1",
        },
        abortSignal: ac.signal,
      },
      { hub: testHub },
    );

    const reader = stream.getReader();

    // First frame is the replay of seq=2 (the only one with seq > 1).
    const replayed = await readFrame(reader);
    expect(replayed).toContain('"seq":2');

    // Then the heartbeat.
    const heartbeat = await readFrame(reader);
    expect(heartbeat).toBe(": heartbeat\n\n");

    // Now publish eventB live (its seq is 2, already replayed). The
    // callback's high-water dedup should drop it. Then publish a fresh
    // event with seq=3 (via stampAndBuffer + manual publish), which
    // SHOULD be delivered.
    await testHub.publish(eventB);

    const eventC = buildAssistantEvent(
      { type: "message_complete" },
      conversationId,
    );
    stampAndBuffer(eventC); // seq 3
    await testHub.publish(eventC);

    const liveFrame = await readFrame(reader);
    expect(liveFrame).toContain('"seq":3');

    ac.abort();
  });

  test("replay excludes events the subscriber is not targeted to receive", async () => {
    // Stamp three events: two untargeted (seq 1, 3) + one with a
    // capability target (seq 2, host_bash). A process subscriber
    // does NOT match capability targeting (matchesTargeting requires
    // type=client + matching capability), so the replay filters out
    // seq 2. The subscriber receives seq 1 and 3.
    const { conversationId } = getOrCreateConversation("replay-targeting");

    stampAndBuffer(
      buildAssistantEvent({ type: "message_complete" }, conversationId),
    );
    stampAndBuffer(
      buildAssistantEvent({ type: "message_complete" }, conversationId),
      {
        targeting: { targetCapability: "host_bash" },
      },
    );
    stampAndBuffer(
      buildAssistantEvent({ type: "message_complete" }, conversationId),
    );

    const ac = new AbortController();
    const stream = await handleSubscribeAssistantEvents({
      queryParams: {
        conversationKey: "replay-targeting",
        lastSeenSeq: "0",
      },
      abortSignal: ac.signal,
    });

    const reader = stream.getReader();

    // seq 2 (host_bash-targeted) is filtered out by replay.
    // Only seq 1 and 3 are delivered.
    const f1 = await readFrame(reader);
    expect(f1).toContain('"seq":1');

    const f2 = await readFrame(reader);
    expect(f2).toContain('"seq":3');

    const heartbeat = await readFrame(reader);
    expect(heartbeat).toBe(": heartbeat\n\n");

    ac.abort();
  });

  test("live callback stamps seq on conversation-scoped events", async () => {
    const { conversationId } = getOrCreateConversation("live-seq");

    const ac = new AbortController();
    const testHub = new AssistantEventHub();
    const stream = await handleSubscribeAssistantEvents(
      {
        queryParams: { conversationKey: "live-seq" },
        abortSignal: ac.signal,
      },
      { hub: testHub },
    );

    const reader = stream.getReader();

    // Drain the initial heartbeat.
    const heartbeat = await readFrame(reader);
    expect(heartbeat).toBe(": heartbeat\n\n");

    // Publish two live events with seq via stampAndBuffer.
    const e1 = buildAssistantEvent(
      { type: "message_complete" },
      conversationId,
    );
    const e2 = buildAssistantEvent(
      { type: "message_complete" },
      conversationId,
    );
    stampAndBuffer(e1);
    stampAndBuffer(e2);
    await testHub.publish(e1);
    await testHub.publish(e2);

    const f1 = await readFrame(reader);
    expect(f1).toContain('"seq":1');

    const f2 = await readFrame(reader);
    expect(f2).toContain('"seq":2');

    ac.abort();
  });

  test("rejects empty lastSeenSeq", async () => {
    await expect(() =>
      handleSubscribeAssistantEvents({
        queryParams: {
          conversationKey: "reconnect-empty",
          lastSeenSeq: "",
        },
      }),
    ).toThrow(/lastSeenSeq must not be empty/);
  });

  test("rejects non-integer lastSeenSeq", async () => {
    await expect(() =>
      handleSubscribeAssistantEvents({
        queryParams: {
          conversationKey: "reconnect-float",
          lastSeenSeq: "1.5",
        },
      }),
    ).toThrow(/non-negative integer/);
  });

  test("rejects negative lastSeenSeq", async () => {
    await expect(() =>
      handleSubscribeAssistantEvents({
        queryParams: {
          conversationKey: "reconnect-neg",
          lastSeenSeq: "-1",
        },
      }),
    ).toThrow(/non-negative integer/);
  });
});
