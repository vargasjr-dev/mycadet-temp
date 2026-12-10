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

import { describe, expect, test } from "bun:test";
import { beforeEach } from "bun:test";

import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { AssistantEventHub } from "../assistant-event-hub.js";
import { BadRequestError } from "./errors.js";
import { ServiceUnavailableError } from "./errors.js";
import { registrationCapabilities, ROUTES } from "./events-routes.js";
import { handleSubscribeAssistantEvents } from "./events-routes.js";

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
