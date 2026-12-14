import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import type { AssistantEventEnvelope } from "../../api/index.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { AssistantEventHub } from "../assistant-event-hub.js";
import {
  _resetStreamStateForTesting,
  stampAndBuffer,
} from "../assistant-stream-state.js";
import * as identity from "../local-actor-identity.js";
import { BadRequestError, ServiceUnavailableError } from "./errors.js";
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
