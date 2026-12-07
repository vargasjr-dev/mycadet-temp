import assert from "node:assert/strict";
/**
 * Unit tests for the /v1/host-browser-result route handler.
 *
 * The route inlines pendingInteractions resolution directly — no proxy
 * singleton is involved. The real pendingInteractions module provides both
 * the guard check for unknown request IDs and the rpcResolve invocation.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

// ── Module mocks ─────────────────────────────────────────────────────

process.env.DISABLE_HTTP_AUTH = "true";

// local-actor-identity reads the contacts table; stub it to a passthrough so
// the resolver returns whatever header value the test provides.
mock.module("../local-actor-identity.js", () => ({
  resolveActorPrincipalIdForLocalGuardian: (raw: string | undefined) => raw,
}));

// Use the real pending-interactions module for the guard check.
const pendingInteractions = await import("../pending-interactions.js");

// ── Real imports (after mocks) ───────────────────────────────────────

import {
  __resetBrowserSessionEventsForTests,
  BrowserBackend,
  BrowserSessionManager,
  consumeInvalidatedTargetId,
  createExtensionBackend,
  ForwardedCdpEvent,
  isTargetInvalidated,
  onCdpEvent,
} from "../../browser-session/index.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "./errors.js";
import { handleHostBrowserResult } from "./host-browser-routes.js";
import {
  resolveHostBrowserEvent,
  resolveHostBrowserSessionInvalidated,
} from "./host-browser-routes.js";

afterAll(() => {
  mock.restore();
});

// ── Tests ────────────────────────────────────────────────────────────

describe("handleHostBrowserResult", () => {
  beforeEach(() => {
    pendingInteractions.clear();
  });

  test("happy path: resolves a pending host_browser request", async () => {
    const requestId = "browser-req-happy";
    const resolved: unknown[] = [];
    pendingInteractions.register(requestId, {
      conversationId: "conv-1",
      kind: "host_browser",
      rpcResolve: (v: unknown) => resolved.push(v),
    });

    const result = await handleHostBrowserResult({
      body: { requestId, content: "ok", isError: false },
    });

    expect(result).toEqual({ accepted: true });
    expect(pendingInteractions.get(requestId)).toBeUndefined();
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toEqual({ content: "ok", isError: false });
  });

  test("missing body: throws BadRequestError", () => {
    expect(() => handleHostBrowserResult({})).toThrow(BadRequestError);
  });

  test("missing requestId: throws BadRequestError", () => {
    expect(() => handleHostBrowserResult({ body: { content: "x" } })).toThrow(
      BadRequestError,
    );
  });

  test("unknown requestId: throws NotFoundError", () => {
    expect(() =>
      handleHostBrowserResult({
        body: {
          requestId: "00000000-0000-0000-0000-000000000000",
          content: "x",
          isError: false,
        },
      }),
    ).toThrow(NotFoundError);
  });

  test("kind mismatch: throws ConflictError when pending interaction is not host_browser", () => {
    const requestId = "bash-req-kind-mismatch";
    pendingInteractions.register(requestId, {
      conversationId: "conv-1",
      kind: "host_bash", // wrong kind
    });

    expect(() =>
      handleHostBrowserResult({
        body: { requestId, content: "x", isError: false },
      }),
    ).toThrow(ConflictError);

    // Interaction must NOT have been consumed — the bash proxy can still resolve it
    expect(pendingInteractions.get(requestId)).toBeDefined();
  });

  test("defaults: missing content/isError default to '' and false", async () => {
    const requestId = "browser-req-defaults";
    const resolved: unknown[] = [];
    pendingInteractions.register(requestId, {
      conversationId: "conv-1",
      kind: "host_browser",
      rpcResolve: (v: unknown) => resolved.push(v),
    });

    const result = await handleHostBrowserResult({ body: { requestId } });

    expect(result).toEqual({ accepted: true });
    expect(pendingInteractions.get(requestId)).toBeUndefined();
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toEqual({ content: "", isError: false });
  });
});

// ── Same-actor guard ───────────────────────────────────────────────────

describe("handleHostBrowserResult — same-actor guard", () => {
  beforeEach(() => {
    pendingInteractions.clear();
  });

  // ── Targeted + correct headers → 200 ─────────────────────────────────

  describe("targeted + correct x-cadet-client-id + actor-principal", () => {
    test("returns { accepted: true } and resolves the interaction", async () => {
      const requestId = "browser-req-targeted-match";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetClientId: "client-A",
        targetActorPrincipalId: "user-1",
      });

      const result = await handleHostBrowserResult({
        body: { requestId, content: "ok", isError: false },
        headers: {
          "x-cadet-client-id": "client-A",
          "x-cadet-actor-principal-id": "user-1",
        },
      });

      expect(result).toEqual({ accepted: true });
      expect(pendingInteractions.get(requestId)).toBeUndefined();
    });

    test("trims whitespace from x-cadet-client-id before comparing", async () => {
      const requestId = "browser-req-targeted-trim";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetClientId: "client-A",
        targetActorPrincipalId: "user-1",
      });

      const result = await handleHostBrowserResult({
        body: { requestId, content: "ok", isError: false },
        headers: {
          "x-cadet-client-id": "  client-A  ",
          "x-cadet-actor-principal-id": "user-1",
        },
      });

      expect(result).toEqual({ accepted: true });
    });
  });

  // ── Targeted + missing x-cadet-client-id → 400 ──────────────────────

  describe("targeted + missing x-cadet-client-id", () => {
    test("throws BadRequestError when header is absent", () => {
      const requestId = "browser-req-targeted-no-header";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetClientId: "client-A",
        targetActorPrincipalId: "user-1",
      });

      expect(() =>
        handleHostBrowserResult({
          body: { requestId, content: "ok", isError: false },
        }),
      ).toThrow(BadRequestError);
    });

    test("throws BadRequestError when header is whitespace only", () => {
      const requestId = "browser-req-targeted-empty-header";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetClientId: "client-A",
        targetActorPrincipalId: "user-1",
      });

      expect(() =>
        handleHostBrowserResult({
          body: { requestId, content: "ok", isError: false },
          headers: { "x-cadet-client-id": "   " },
        }),
      ).toThrow(BadRequestError);
    });

    test("interaction is NOT consumed on 400 (still pending)", async () => {
      const requestId = "browser-req-targeted-no-header-stays";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetClientId: "client-A",
        targetActorPrincipalId: "user-1",
      });

      await handleHostBrowserResult({
        body: { requestId, content: "ok", isError: false },
      }).catch(() => {
        // expected
      });

      expect(pendingInteractions.get(requestId)).toBeDefined();
    });
  });

  // ── Targeted + wrong x-cadet-client-id → 403 ────────────────────────

  describe("targeted + wrong x-cadet-client-id", () => {
    test("throws ForbiddenError when client id does not match target", () => {
      const requestId = "browser-req-targeted-client-mismatch";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetClientId: "client-A",
        targetActorPrincipalId: "user-1",
      });

      expect(() =>
        handleHostBrowserResult({
          body: { requestId, content: "ok", isError: false },
          headers: {
            "x-cadet-client-id": "client-B",
            "x-cadet-actor-principal-id": "user-1",
          },
        }),
      ).toThrow(ForbiddenError);
    });

    test("ForbiddenError message names both submitting and expected client", async () => {
      const requestId = "browser-req-targeted-mismatch-msg";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetClientId: "client-A",
        targetActorPrincipalId: "user-1",
      });

      let caught: unknown;
      try {
        await handleHostBrowserResult({
          body: { requestId, content: "ok", isError: false },
          headers: {
            "x-cadet-client-id": "client-B",
            "x-cadet-actor-principal-id": "user-1",
          },
        });
      } catch (e) {
        caught = e;
      }

      assert(caught instanceof ForbiddenError, "Expected ForbiddenError");
      const msg = caught.message;
      expect(msg).toContain("client-A");
      expect(msg).toContain("client-B");
    });

    test("interaction is NOT consumed on 403 (still pending)", async () => {
      const requestId = "browser-req-targeted-mismatch-stays";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetClientId: "client-A",
        targetActorPrincipalId: "user-1",
      });

      await handleHostBrowserResult({
        body: { requestId, content: "ok", isError: false },
        headers: {
          "x-cadet-client-id": "client-B",
          "x-cadet-actor-principal-id": "user-1",
        },
      }).catch(() => {
        // expected
      });

      expect(pendingInteractions.get(requestId)).toBeDefined();
    });
  });

  // ── Targeted + actor-principal binding (defense-in-depth) ────────────

  describe("targeted + actor-principal binding", () => {
    test("throws ForbiddenError when submitting actor does not match target's actor", () => {
      const requestId = "browser-req-actor-mismatch";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetClientId: "client-A",
        targetActorPrincipalId: "user-1",
      });

      expect(() =>
        handleHostBrowserResult({
          body: { requestId, content: "ok", isError: false },
          headers: {
            "x-cadet-client-id": "client-A",
            "x-cadet-actor-principal-id": "user-2",
          },
        }),
      ).toThrow(ForbiddenError);
    });

    test("throws ForbiddenError when submitting actor header is missing", () => {
      const requestId = "browser-req-actor-missing";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetClientId: "client-A",
        targetActorPrincipalId: "user-1",
      });

      expect(() =>
        handleHostBrowserResult({
          body: { requestId, content: "ok", isError: false },
          headers: { "x-cadet-client-id": "client-A" },
        }),
      ).toThrow(ForbiddenError);
    });

    test("throws ForbiddenError when target has no captured actor principal", () => {
      const requestId = "browser-req-actor-no-target";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetClientId: "client-A",
        // targetActorPrincipalId intentionally omitted
      });

      expect(() =>
        handleHostBrowserResult({
          body: { requestId, content: "ok", isError: false },
          headers: {
            "x-cadet-client-id": "client-A",
            "x-cadet-actor-principal-id": "user-1",
          },
        }),
      ).toThrow(ForbiddenError);
    });

    test("interaction NOT consumed on actor-mismatch 403", async () => {
      const requestId = "browser-req-actor-mismatch-stays";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetClientId: "client-A",
        targetActorPrincipalId: "user-1",
      });

      await handleHostBrowserResult({
        body: { requestId, content: "ok", isError: false },
        headers: {
          "x-cadet-client-id": "client-A",
          "x-cadet-actor-principal-id": "user-2",
        },
      }).catch(() => {
        // expected
      });

      expect(pendingInteractions.get(requestId)).toBeDefined();
    });
  });

  // ── Untargeted (no targetClientId) — regression ───────────────────────

  describe("untargeted (no targetClientId)", () => {
    test("accepts when no headers are provided", async () => {
      const requestId = "browser-req-untargeted-no-header";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
      });

      const result = await handleHostBrowserResult({
        body: { requestId, content: "ok", isError: false },
      });

      expect(result).toEqual({ accepted: true });
      expect(pendingInteractions.get(requestId)).toBeUndefined();
    });

    test("accepts when header is present (header ignored when untargeted)", async () => {
      const requestId = "browser-req-untargeted-with-header";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
      });

      const result = await handleHostBrowserResult({
        body: { requestId, content: "ok", isError: false },
        headers: { "x-cadet-client-id": "anything" },
      });

      expect(result).toEqual({ accepted: true });
      expect(pendingInteractions.get(requestId)).toBeUndefined();
    });

    test("rejects a different actor when the pending request recorded a source actor", () => {
      const requestId = "browser-req-untargeted-actor-mismatch";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetActorPrincipalId: "user-owner",
      });

      expect(() =>
        handleHostBrowserResult({
          body: { requestId, content: "ok", isError: false },
          headers: { "x-cadet-actor-principal-id": "user-attacker" },
        }),
      ).toThrow(ForbiddenError);
      expect(pendingInteractions.get(requestId)).toBeDefined();
    });

    test("accepts the recorded source actor on an untargeted pending request", async () => {
      const requestId = "browser-req-untargeted-actor-match";
      pendingInteractions.register(requestId, {
        conversationId: "conv-1",
        kind: "host_browser",
        targetActorPrincipalId: "user-owner",
      });

      const result = await handleHostBrowserResult({
        body: { requestId, content: "ok", isError: false },
        headers: { "x-cadet-actor-principal-id": "user-owner" },
      });

      expect(result).toEqual({ accepted: true });
      expect(pendingInteractions.get(requestId)).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

function makeBackend(): BrowserBackend {
  return createExtensionBackend({
    isAvailable: () => true,
    sendCdp: async () => ({ result: { ok: true } }),
    dispose: () => {},
  });
}

describe("resolveHostBrowserEvent", () => {
  beforeEach(() => {
    __resetBrowserSessionEventsForTests();
  });

  test("publishes well-formed frames to subscribers", () => {
    const observed: ForwardedCdpEvent[] = [];
    const unsubscribe = onCdpEvent((event) => observed.push(event));

    const resolution = resolveHostBrowserEvent({
      method: "Page.frameNavigated",
      params: { frame: { id: "frame-1", url: "https://example.com" } },
      cdpSessionId: "target-abc",
    });

    expect(resolution.ok).toBe(true);
    expect(observed).toHaveLength(1);
    expect(observed[0].method).toBe("Page.frameNavigated");
    expect(observed[0].params).toEqual({
      frame: { id: "frame-1", url: "https://example.com" },
    });
    expect(observed[0].cdpSessionId).toBe("target-abc");

    unsubscribe();
  });

  test("tolerates missing params — publishes with params undefined", () => {
    const observed: ForwardedCdpEvent[] = [];
    const unsubscribe = onCdpEvent((event) => observed.push(event));

    const resolution = resolveHostBrowserEvent({
      method: "Target.targetDestroyed",
    });

    expect(resolution.ok).toBe(true);
    expect(observed).toHaveLength(1);
    expect(observed[0].method).toBe("Target.targetDestroyed");
    expect(observed[0].params).toBeUndefined();
    expect(observed[0].cdpSessionId).toBeUndefined();

    unsubscribe();
  });

  test("treats empty-string cdpSessionId as absent", () => {
    const observed: ForwardedCdpEvent[] = [];
    const unsubscribe = onCdpEvent((event) => observed.push(event));

    resolveHostBrowserEvent({
      method: "Runtime.consoleAPICalled",
      cdpSessionId: "",
    });

    expect(observed[0].cdpSessionId).toBeUndefined();
    unsubscribe();
  });

  test("rejects frames missing a method", () => {
    const observed: ForwardedCdpEvent[] = [];
    const unsubscribe = onCdpEvent((event) => observed.push(event));

    const resolution = resolveHostBrowserEvent({});

    expect(resolution.ok).toBe(false);
    expect(observed).toHaveLength(0);

    unsubscribe();
  });

  test("rejects frames with a non-string method", () => {
    const resolution = resolveHostBrowserEvent({ method: 42 });
    expect(resolution.ok).toBe(false);
    if (!resolution.ok) {
      expect(resolution.code).toBe("BAD_REQUEST");
      expect(resolution.status).toBe(400);
    }
  });

  test("multiple subscribers all receive the event", () => {
    const a: ForwardedCdpEvent[] = [];
    const b: ForwardedCdpEvent[] = [];
    const unsubA = onCdpEvent((event) => a.push(event));
    const unsubB = onCdpEvent((event) => b.push(event));

    resolveHostBrowserEvent({
      method: "Network.responseReceived",
      params: { requestId: "r1" },
    });

    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0].method).toBe("Network.responseReceived");
    expect(b[0].method).toBe("Network.responseReceived");

    unsubA();
    unsubB();
  });

  test("unsubscribe stops delivery", () => {
    const observed: ForwardedCdpEvent[] = [];
    const unsubscribe = onCdpEvent((event) => observed.push(event));

    resolveHostBrowserEvent({ method: "Page.loadEventFired" });
    expect(observed).toHaveLength(1);

    unsubscribe();
    resolveHostBrowserEvent({ method: "Page.loadEventFired" });
    expect(observed).toHaveLength(1);
  });

  test("a throwing listener does not block subsequent listeners", () => {
    const observed: ForwardedCdpEvent[] = [];
    const unsubA = onCdpEvent(() => {
      throw new Error("listener exploded");
    });
    const unsubB = onCdpEvent((event) => observed.push(event));

    // Must not throw
    const resolution = resolveHostBrowserEvent({
      method: "Page.frameNavigated",
    });

    expect(resolution.ok).toBe(true);
    expect(observed).toHaveLength(1);

    unsubA();
    unsubB();
  });
});

describe("resolveHostBrowserSessionInvalidated", () => {
  beforeEach(() => {
    __resetBrowserSessionEventsForTests();
  });

  test("marks the target as invalidated in the registry", () => {
    const resolution = resolveHostBrowserSessionInvalidated({
      targetId: "tab-42",
      reason: "target_closed",
    });

    expect(resolution.ok).toBe(true);
    expect(isTargetInvalidated("tab-42")).toBe(true);
  });

  test("tolerates frames with no targetId (advisory only)", () => {
    const resolution = resolveHostBrowserSessionInvalidated({
      reason: "canceled_by_user",
    });

    expect(resolution.ok).toBe(true);
  });

  test("rejects frames whose targetId is not a string", () => {
    const resolution = resolveHostBrowserSessionInvalidated({
      targetId: 42,
    });

    expect(resolution.ok).toBe(false);
    if (!resolution.ok) {
      expect(resolution.code).toBe("BAD_REQUEST");
    }
  });

  test("BrowserSessionManager evicts a session whose targetId was invalidated and next send forces reattach", async () => {
    // Track every CDP command the backend sees so we can assert that
    // the first send (post-invalidation) never reached the backend
    // while the second send (after reattach) did.
    const sent: Array<{ method: string }> = [];
    const backend = createExtensionBackend({
      isAvailable: () => true,
      sendCdp: async (command) => {
        sent.push({ method: command.method });
        return { result: { ok: true } };
      },
      dispose: () => {},
    });

    const manager = new BrowserSessionManager({ backends: [backend] });
    const session = manager.createSession();
    // Tag the session with a targetId — this is how a real tool
    // invocation would bind its runtime-side session to the
    // extension's debuggee target.
    session.targetId = "tab-42";

    // Fire the invalidation envelope as if the extension just
    // forwarded a detach over the relay WebSocket.
    const resolution = resolveHostBrowserSessionInvalidated({
      targetId: "tab-42",
      reason: "target_closed",
    });
    expect(resolution.ok).toBe(true);

    // The next send against the invalidated session MUST throw —
    // the manager consumes the invalidation flag, evicts the
    // session, and rejects the command so the caller can create a
    // fresh session (which triggers a reattach on the extension
    // side).
    await expect(
      manager.send(session.id, { method: "Page.navigate" }),
    ).rejects.toThrow(/invalidated/);

    // Sanity: the backend never saw the doomed command.
    expect(sent).toHaveLength(0);

    // The evicted session is gone — sending again throws
    // "Unknown browser session".
    await expect(
      manager.send(session.id, { method: "Page.navigate" }),
    ).rejects.toThrow(/Unknown browser session/);

    // Creating a fresh session proves the reattach path works: the
    // caller bounces through `createSession` and a subsequent send
    // dispatches normally through the backend.
    const fresh = manager.createSession();
    const result = await manager.send(fresh.id, { method: "Page.navigate" });
    expect(result.result).toEqual({ ok: true });
    expect(sent).toEqual([{ method: "Page.navigate" }]);
  });

  test("invalidation is consumed on first lookup (set never grows unbounded)", async () => {
    // Registering the invalidation once should affect only the next
    // send against that target. A second send against a brand-new
    // session with the same targetId must NOT be evicted — the entry
    // was already consumed by the first eviction.
    const sent: Array<{ method: string }> = [];
    const backend = createExtensionBackend({
      isAvailable: () => true,
      sendCdp: async (command) => {
        sent.push({ method: command.method });
        return { result: { ok: true } };
      },
      dispose: () => {},
    });
    const manager = new BrowserSessionManager({ backends: [backend] });

    resolveHostBrowserSessionInvalidated({ targetId: "tab-99" });

    const first = manager.createSession();
    first.targetId = "tab-99";
    await expect(
      manager.send(first.id, { method: "Page.navigate" }),
    ).rejects.toThrow(/invalidated/);

    // Second session bound to the same targetId — should dispatch
    // normally because the registry entry was consumed.
    const second = manager.createSession();
    second.targetId = "tab-99";
    const result = await manager.send(second.id, {
      method: "Page.navigate",
    });
    expect(result.result).toEqual({ ok: true });
    expect(sent).toHaveLength(1);
  });

  test("consumeInvalidatedTargetId drains the entry", () => {
    resolveHostBrowserSessionInvalidated({ targetId: "tab-1" });
    expect(consumeInvalidatedTargetId("tab-1")).toBe(true);
    // Second consume is a no-op — the entry was already drained.
    expect(consumeInvalidatedTargetId("tab-1")).toBe(false);
  });

  test("invalidateSession on BrowserSessionManager evicts by id", () => {
    const manager = new BrowserSessionManager({ backends: [makeBackend()] });
    const session = manager.createSession();
    expect(manager.getSession(session.id)).toBeDefined();
    expect(manager.invalidateSession(session.id)).toBe(true);
    expect(manager.getSession(session.id)).toBeUndefined();
    // Second invalidate returns false — nothing to remove.
    expect(manager.invalidateSession(session.id)).toBe(false);
  });

  test("invalidateByTargetId evicts every session matching the target", () => {
    const manager = new BrowserSessionManager({ backends: [makeBackend()] });
    const a = manager.createSession();
    a.targetId = "tab-7";
    const b = manager.createSession();
    b.targetId = "tab-7";
    const c = manager.createSession();
    c.targetId = "tab-8";

    expect(manager.invalidateByTargetId("tab-7")).toBe(2);
    expect(manager.getSession(a.id)).toBeUndefined();
    expect(manager.getSession(b.id)).toBeUndefined();
    expect(manager.getSession(c.id)).toBeDefined();

    // Second invalidate returns 0 — both matching sessions are gone.
    expect(manager.invalidateByTargetId("tab-7")).toBe(0);
  });
});
