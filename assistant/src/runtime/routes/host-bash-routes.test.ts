import assert from "node:assert/strict";
/**
 * Unit tests for the /v1/host-bash-result route handler.
 *
 * Covers the client-identity validation introduced by the targeted-host-proxy
 * plan: when a pending interaction has a `targetClientId`, the submitting
 * client must supply a matching `x-cadet-client-id` header or be rejected
 * with 400 (missing) or 403 (mismatch).
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import { HostBashProxy } from "../../daemon/host-bash-proxy.js";
import { initializeDb } from "../../persistence/db-init.js";
import type { PendingInteraction } from "../pending-interactions.js";
import {
  clear as clearPendingInteractions,
  get as getPendingInteraction,
  register as registerPendingInteraction,
} from "../pending-interactions.js";

await initializeDb();

const resolveSpy = spyOn(HostBashProxy.instance, "resolveResult");

// Stored actor-principal-id keyed by clientId, populated by tests.
const clientActorPrincipals = new Map<string, string>();

setBroadcastOverrideForTesting(() => {});
setHubClientsForTesting({
  getActorPrincipalIdForClient: (clientId: string) =>
    clientActorPrincipals.get(clientId),
});

import {
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
} from "../assistant-event-hub.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "./errors.js";
import { ROUTES } from "./host-bash-routes.js";
afterEach(() => clearPendingInteractions());

afterAll(() => {
  resolveSpy.mockRestore();
  setBroadcastOverrideForTesting();
  setHubClientsForTesting();
});

const handleHostBashResult = ROUTES.find(
  (r) => r.endpoint === "host-bash-result",
)!.handler;

// ── Helpers ──────────────────────────────────────────────────────────

function registerPending(
  requestId: string,
  overrides: Partial<Omit<PendingInteraction, "kind">> = {},
): void {
  // Mirror the production proxy behavior: capture the target's actor
  // principal at registration time so the result-route check compares
  // against the persisted value rather than a live hub lookup.
  const targetActorPrincipalId =
    overrides.targetActorPrincipalId ??
    (overrides.targetClientId
      ? clientActorPrincipals.get(overrides.targetClientId)
      : undefined);
  registerPendingInteraction(requestId, {
    conversationId: "conv-1",
    kind: "host_bash",
    ...overrides,
    targetActorPrincipalId,
  });
}

function bashBody(requestId: string): Record<string, unknown> {
  return {
    requestId,
    stdout: "hello\n",
    stderr: "",
    exitCode: 0,
    timedOut: false,
  };
}

// ── Tests ────────────────────────────────────────────────────────────

describe("handleHostBashResult", () => {
  beforeEach(() => {
    resolveSpy.mockClear();
    clientActorPrincipals.clear();
  });

  // ── Happy paths ────────────────────────────────────────────────────

  describe("untargeted request (no targetClientId)", () => {
    test("accepts when header is present", async () => {
      const requestId = "req-untargeted-with-header";
      registerPending(requestId);

      const result = await handleHostBashResult({
        body: bashBody(requestId),
        headers: { "x-cadet-client-id": "client-abc" },
      });

      expect(result).toEqual({ accepted: true });
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(getPendingInteraction(requestId)).toBeUndefined();
    });

    test("accepts when header is absent", async () => {
      const requestId = "req-untargeted-no-header";
      registerPending(requestId);

      const result = await handleHostBashResult({
        body: bashBody(requestId),
      });

      expect(result).toEqual({ accepted: true });
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(getPendingInteraction(requestId)).toBeUndefined();
    });
  });

  describe("targeted request (targetClientId set)", () => {
    test("accepts when x-cadet-client-id matches targetClientId", async () => {
      const requestId = "req-targeted-match";
      clientActorPrincipals.set("client-abc", "principal-1");
      registerPending(requestId, { targetClientId: "client-abc" });

      const result = await handleHostBashResult({
        body: bashBody(requestId),
        headers: {
          "x-cadet-client-id": "client-abc",
          "x-cadet-actor-principal-id": "principal-1",
        },
      });

      expect(result).toEqual({ accepted: true });
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(resolveSpy.mock.calls[0][0]).toBe(requestId);
      expect(getPendingInteraction(requestId)).toBeUndefined();
    });

    test("trims whitespace from x-cadet-client-id before comparing", async () => {
      const requestId = "req-targeted-trim";
      clientActorPrincipals.set("client-abc", "principal-1");
      registerPending(requestId, { targetClientId: "client-abc" });

      const result = await handleHostBashResult({
        body: bashBody(requestId),
        headers: {
          "x-cadet-client-id": "  client-abc  ",
          "x-cadet-actor-principal-id": "principal-1",
        },
      });

      expect(result).toEqual({ accepted: true });
    });
  });

  // ── Same-user actor binding (defense-in-depth) ─────────────────────

  describe("targeted request — actor principal binding", () => {
    test("accepts when submitting actor matches target client's actor", async () => {
      const requestId = "req-actor-match";
      clientActorPrincipals.set("client-abc", "principal-shared");
      registerPending(requestId, { targetClientId: "client-abc" });

      const result = await handleHostBashResult({
        body: bashBody(requestId),
        headers: {
          "x-cadet-client-id": "client-abc",
          "x-cadet-actor-principal-id": "principal-shared",
        },
      });

      expect(result).toEqual({ accepted: true });
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(getPendingInteraction(requestId)).toBeUndefined();
    });

    test("throws ForbiddenError (403) when submitting actor does not match target client's actor", () => {
      const requestId = "req-actor-mismatch";
      clientActorPrincipals.set("client-abc", "principal-victim");
      registerPending(requestId, { targetClientId: "client-abc" });

      expect(() =>
        handleHostBashResult({
          body: bashBody(requestId),
          headers: {
            "x-cadet-client-id": "client-abc",
            "x-cadet-actor-principal-id": "principal-attacker",
          },
        }),
      ).toThrow(ForbiddenError);
    });

    test("interaction is NOT resolved on cross-actor 403 (still pending)", async () => {
      const requestId = "req-actor-mismatch-stays";
      clientActorPrincipals.set("client-abc", "principal-victim");
      registerPending(requestId, { targetClientId: "client-abc" });

      await handleHostBashResult({
        body: bashBody(requestId),
        headers: {
          "x-cadet-client-id": "client-abc",
          "x-cadet-actor-principal-id": "principal-attacker",
        },
      }).catch(() => {
        // expected
      });

      expect(getPendingInteraction(requestId)).toBeDefined();
    });

    test("throws ForbiddenError (403) when x-cadet-actor-principal-id header is missing entirely", () => {
      const requestId = "req-actor-missing";
      clientActorPrincipals.set("client-abc", "principal-victim");
      registerPending(requestId, { targetClientId: "client-abc" });

      expect(() =>
        handleHostBashResult({
          body: bashBody(requestId),
          headers: { "x-cadet-client-id": "client-abc" },
        }),
      ).toThrow(ForbiddenError);
    });

    test("interaction is NOT resolved when submitting actor is missing (still pending)", async () => {
      const requestId = "req-actor-missing-stays";
      clientActorPrincipals.set("client-abc", "principal-victim");
      registerPending(requestId, { targetClientId: "client-abc" });

      await handleHostBashResult({
        body: bashBody(requestId),
        headers: { "x-cadet-client-id": "client-abc" },
      }).catch(() => {
        // expected
      });

      expect(getPendingInteraction(requestId)).toBeDefined();
    });

    test("throws ForbiddenError (403) when target client has no stored actor principal", () => {
      // Target client connected without a verified principal (e.g. legacy
      // service token) — refuse the submission rather than silently allow
      // any actor through.
      const requestId = "req-actor-target-missing";
      registerPending(requestId, { targetClientId: "client-abc" });
      // Note: no entry in clientActorPrincipals for "client-abc".

      expect(() =>
        handleHostBashResult({
          body: bashBody(requestId),
          headers: {
            "x-cadet-client-id": "client-abc",
            "x-cadet-actor-principal-id": "principal-1",
          },
        }),
      ).toThrow(ForbiddenError);
    });
  });

  describe("persisted target identity", () => {
    test("a later hub identity cannot authorize a request registered without a principal", () => {
      const requestId = "req-missing-target";
      registerPending(requestId, { targetClientId: "client-abc" });
      clientActorPrincipals.set("client-abc", "principal-shared");
      expect(() =>
        handleHostBashResult({
          body: bashBody(requestId),
          headers: {
            "x-cadet-client-id": "client-abc",
            "x-cadet-actor-principal-id": "principal-shared",
          },
        }),
      ).toThrow(ForbiddenError);
      expect(getPendingInteraction(requestId)).toBeDefined();
    });

    test("a present persisted principal always wins over the live hub record", () => {
      const requestId = "req-persisted-wins";
      registerPending(requestId, {
        targetClientId: "client-abc",
        targetActorPrincipalId: "principal-registration",
      });
      clientActorPrincipals.set("client-abc", "principal-live");

      expect(() =>
        handleHostBashResult({
          body: bashBody(requestId),
          headers: {
            "x-cadet-client-id": "client-abc",
            "x-cadet-actor-principal-id": "principal-live",
          },
        }),
      ).toThrow(ForbiddenError);
    });
  });

  // ── Untargeted-request behavior (regression for new check) ─────────

  describe("untargeted request: source actor still binds when recorded", () => {
    test("accepts even when submitting actor is absent and no target client is set", async () => {
      const requestId = "req-untargeted-no-actor";
      registerPending(requestId);

      const result = await handleHostBashResult({
        body: bashBody(requestId),
        headers: {},
      });

      expect(result).toEqual({ accepted: true });
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(getPendingInteraction(requestId)).toBeUndefined();
    });

    test("rejects a different actor when the pending request recorded a source actor", () => {
      const requestId = "req-untargeted-actor-mismatch";
      registerPending(requestId, {
        targetActorPrincipalId: "principal-owner",
      });

      expect(() =>
        handleHostBashResult({
          body: bashBody(requestId),
          headers: { "x-cadet-actor-principal-id": "principal-attacker" },
        }),
      ).toThrow(ForbiddenError);
    });

    test("accepts the recorded source actor on an untargeted pending request", async () => {
      const requestId = "req-untargeted-actor-match";
      registerPending(requestId, {
        targetActorPrincipalId: "principal-owner",
      });

      const result = await handleHostBashResult({
        body: bashBody(requestId),
        headers: { "x-cadet-actor-principal-id": "principal-owner" },
      });

      expect(result).toEqual({ accepted: true });
      expect(resolveSpy).toHaveBeenCalledTimes(1);
    });
  });

  // ── Error: missing header on targeted request ──────────────────────

  describe("targeted request — missing x-cadet-client-id header", () => {
    test("throws BadRequestError (400) when header is absent", () => {
      const requestId = "req-targeted-no-header";
      registerPending(requestId, { targetClientId: "client-abc" });

      expect(() => handleHostBashResult({ body: bashBody(requestId) })).toThrow(
        BadRequestError,
      );
    });

    test("throws BadRequestError (400) when header is empty string", () => {
      const requestId = "req-targeted-empty-header";
      registerPending(requestId, { targetClientId: "client-abc" });

      expect(() =>
        handleHostBashResult({
          body: bashBody(requestId),
          headers: { "x-cadet-client-id": "   " },
        }),
      ).toThrow(BadRequestError);
    });

    test("interaction is NOT resolved on 400 (still pending)", async () => {
      const requestId = "req-targeted-no-header-stays";
      registerPending(requestId, { targetClientId: "client-abc" });

      await handleHostBashResult({ body: bashBody(requestId) }).catch(() => {
        // expected
      });

      expect(getPendingInteraction(requestId)).toBeDefined();
    });
  });

  // ── Error: wrong client ────────────────────────────────────────────

  describe("targeted request — mismatched x-cadet-client-id", () => {
    test("throws ForbiddenError (403) when client ID does not match", () => {
      const requestId = "req-targeted-mismatch";
      registerPending(requestId, { targetClientId: "client-abc" });

      expect(() =>
        handleHostBashResult({
          body: bashBody(requestId),
          headers: { "x-cadet-client-id": "client-xyz" },
        }),
      ).toThrow(ForbiddenError);
    });

    test("ForbiddenError message names both the submitting and expected client", async () => {
      const requestId = "req-targeted-mismatch-msg";
      registerPending(requestId, { targetClientId: "client-abc" });

      let caught: unknown;
      await handleHostBashResult({
        body: bashBody(requestId),
        headers: { "x-cadet-client-id": "client-xyz" },
      }).catch((e: unknown) => {
        caught = e;
      });

      assert(caught instanceof ForbiddenError, "Expected ForbiddenError");
      const msg = caught.message;
      expect(msg).toContain("client-xyz");
      expect(msg).toContain("client-abc");
    });

    test("interaction is NOT resolved on 403 (still pending)", async () => {
      const requestId = "req-targeted-mismatch-stays";
      registerPending(requestId, { targetClientId: "client-abc" });

      await handleHostBashResult({
        body: bashBody(requestId),
        headers: { "x-cadet-client-id": "client-xyz" },
      }).catch(() => {
        // expected
      });

      expect(getPendingInteraction(requestId)).toBeDefined();
    });
  });

  // ── Other existing validations (regression) ────────────────────────

  test("throws BadRequestError when body is missing", () => {
    expect(() => handleHostBashResult({})).toThrow(BadRequestError);
  });

  test("throws BadRequestError when requestId is missing", () => {
    expect(() => handleHostBashResult({ body: { stdout: "x" } })).toThrow(
      BadRequestError,
    );
  });

  test("throws NotFoundError for unknown requestId", () => {
    expect(() =>
      handleHostBashResult({
        body: bashBody("unknown-req-id"),
      }),
    ).toThrow(NotFoundError);
  });

  test("throws ConflictError when pending interaction is not host_bash kind", () => {
    const requestId = "req-wrong-kind";
    registerPendingInteraction(requestId, {
      conversationId: "conv-1",
      kind: "confirmation",
    });

    expect(() => handleHostBashResult({ body: bashBody(requestId) })).toThrow(
      ConflictError,
    );
  });
});

// ── Request body validation ──────────────────────────────────────────

describe("handleHostBashResult: request body validation", () => {
  beforeEach(() => {
    resolveSpy.mockClear();
    clientActorPrincipals.clear();
  });

  test("rejects a body that is not an object", () => {
    expect(() => handleHostBashResult({ body: undefined })).toThrow(
      BadRequestError,
    );
  });

  test("rejects an empty-string requestId", () => {
    expect(() => handleHostBashResult({ body: bashBody("") })).toThrow(
      BadRequestError,
    );
  });

  test("rejects a wrongly typed field before the interaction is consumed", () => {
    const requestId = "req-bash-bad-exit-code";
    registerPending(requestId);

    expect(() =>
      handleHostBashResult({
        body: { ...bashBody(requestId), exitCode: "0" },
      }),
    ).toThrow(BadRequestError);

    expect(resolveSpy).toHaveBeenCalledTimes(0);
    expect(getPendingInteraction(requestId)).toBeDefined();
  });

  test("accepts a null exitCode (process terminated by a signal)", async () => {
    const requestId = "req-bash-signal-kill";
    registerPending(requestId);

    const result = await handleHostBashResult({
      body: { ...bashBody(requestId), exitCode: null, timedOut: true },
    });

    expect(result).toEqual({ accepted: true });
    expect(resolveSpy.mock.calls[0][1].exitCode).toBeNull();
  });

  test("tolerates unknown keys", async () => {
    const requestId = "req-bash-unknown-keys";
    registerPending(requestId);

    const result = await handleHostBashResult({
      body: { ...bashBody(requestId), somethingNew: "ignored" },
    });

    expect(result).toEqual({ accepted: true });
    expect(resolveSpy.mock.calls[0][1]).toEqual({
      stdout: "hello\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
    });
  });
});
