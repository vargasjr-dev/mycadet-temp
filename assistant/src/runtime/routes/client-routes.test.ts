/**
 * Tests for the client registry routes.
 *
 * GET /v1/clients (list_clients) applies a same-user filter to listings:
 * - Caller sees only clients owned by their `actorPrincipalId`.
 * - Clients with no stored `actorPrincipalId` are filtered out (fail-closed).
 * - Ownership filtering also applies when HTTP authentication is disabled.
 *
 * POST /v1/clients/presence (report_client_presence) records presence keyed
 * off the `x-cadet-client-id` header, and applies the same ownership posture:
 * only the actor that owns the target client may report its presence. The
 * handler resolves the client before comparing owners, so an unconnected
 * clientId (a report racing an SSE reconnect) and a connected-but-unowned one
 * are distinct paths that both answer `{ recorded: false }`.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

// ── Module mocks (must be set up before importing the route) ──────────────

let fakeHttpAuthDisabled = false;

mock.module("../../config/env.js", () => ({
  isHttpAuthDisabled: () => fakeHttpAuthDisabled,
  hasUngatedHttpAuthDisabled: () => false,
}));

// ── Real imports (after mocks) ────────────────────────────────────────────

import {
  clearHubClients,
  registerHubClient,
} from "../../__tests__/helpers/hub-clients.js";
import { assistantEventHub } from "../assistant-event-hub.js";
import { ROUTES } from "./client-routes.js";
import { BadRequestError } from "./errors.js";
import type { RouteDefinition } from "./types.js";

afterAll(() => {
  mock.restore();
});

// ── Test helpers ──────────────────────────────────────────────────────────

function findHandler(operationId: string): RouteDefinition["handler"] {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`Route ${operationId} not found`);
  }
  return route.handler;
}

const listClientsResponseSchema = z.object({
  clients: z.array(
    z.object({ clientId: z.string(), degraded: z.boolean().optional() }),
  ),
});

const presenceResponseSchema = z.object({ recorded: z.boolean() });

function registerClient(args: {
  clientId: string;
  actorPrincipalId?: string;
}): void {
  registerHubClient({
    hub: assistantEventHub,
    clientId: args.clientId,
    capabilities: ["host_bash", "host_file", "host_cu"],
    actorPrincipalId: args.actorPrincipalId,
  });
}

// ── Tests ────────────────────────────────────────────────────────────────

describe("list_clients route — same-user filter", () => {
  beforeEach(() => {
    fakeHttpAuthDisabled = false;
    clearHubClients(assistantEventHub);
  });

  test("returns only clients owned by the calling actor", async () => {
    registerClient({ clientId: "client-A1", actorPrincipalId: "user-A" });
    registerClient({ clientId: "client-A2", actorPrincipalId: "user-A" });
    registerClient({ clientId: "client-B1", actorPrincipalId: "user-B" });

    const handler = findHandler("list_clients");
    const result = listClientsResponseSchema.parse(
      await handler({
        headers: { "x-cadet-actor-principal-id": "user-A" },
      }),
    );

    const ids = result.clients.map((c) => c.clientId).sort();
    expect(ids).toEqual(["client-A1", "client-A2"]);
  });

  test("filters out cross-user clients when listing as a different user", async () => {
    registerClient({ clientId: "client-A1", actorPrincipalId: "user-A" });
    registerClient({ clientId: "client-B1", actorPrincipalId: "user-B" });

    const handler = findHandler("list_clients");
    const result = listClientsResponseSchema.parse(
      await handler({
        headers: { "x-cadet-actor-principal-id": "user-B" },
      }),
    );

    const ids = result.clients.map((c) => c.clientId);
    expect(ids).toEqual(["client-B1"]);
  });

  test("filters out clients with no stored actorPrincipalId (fail-closed)", async () => {
    registerClient({
      clientId: "client-noprincipal",
      actorPrincipalId: undefined,
    });
    registerClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("list_clients");
    const result = listClientsResponseSchema.parse(
      await handler({
        headers: { "x-cadet-actor-principal-id": "user-A" },
      }),
    );

    const ids = result.clients.map((c) => c.clientId);
    expect(ids).toEqual(["client-A1"]);
  });

  test("filters out all clients when caller has no actorPrincipalId header (fail-closed)", async () => {
    registerClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("list_clients");
    const result = listClientsResponseSchema.parse(await handler({}));

    expect(result.clients).toEqual([]);
  });

  test("auth-disabled mode still filters by caller", async () => {
    fakeHttpAuthDisabled = true;
    registerClient({ clientId: "client-A1", actorPrincipalId: "user-A" });
    registerClient({ clientId: "client-B1", actorPrincipalId: "user-B" });
    registerClient({
      clientId: "client-noprincipal",
      actorPrincipalId: undefined,
    });

    const handler = findHandler("list_clients");
    const result = listClientsResponseSchema.parse(
      await handler({
        headers: { "x-cadet-actor-principal-id": "user-A" },
      }),
    );

    const ids = result.clients.map((c) => c.clientId).sort();
    expect(ids).toEqual(["client-A1"]);
  });

  test("includes a degraded flag (false for a freshly connected client)", async () => {
    registerClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("list_clients");
    const result = listClientsResponseSchema.parse(
      await handler({
        headers: { "x-cadet-actor-principal-id": "user-A" },
      }),
    );

    expect(result.clients).toHaveLength(1);
    expect(result.clients[0].degraded).toBe(false);
  });
});

describe("report_client_presence route", () => {
  beforeEach(() => {
    fakeHttpAuthDisabled = false;
    clearHubClients(assistantEventHub);
  });

  test("records presence against the client named by the header", () => {
    registerClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("report_client_presence");
    const result = presenceResponseSchema.parse(
      handler({
        headers: {
          "x-cadet-client-id": "client-A1",
          "x-cadet-actor-principal-id": "user-A",
        },
        body: { state: "active" },
      }),
    );

    expect(result).toEqual({ recorded: true });
    expect(assistantEventHub.getClientById("client-A1")?.presence?.state).toBe(
      "active",
    );
  });

  test("returns recorded false when the reported client is not connected", () => {
    registerClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("report_client_presence");
    const result = presenceResponseSchema.parse(
      handler({
        headers: {
          "x-cadet-client-id": "client-gone",
          "x-cadet-actor-principal-id": "user-A",
        },
        body: { state: "idle" },
      }),
    );

    expect(result).toEqual({ recorded: false });
    expect(
      assistantEventHub.getClientById("client-A1")?.presence,
    ).toBeUndefined();
  });

  test("returns recorded false when the caller does not own the client", () => {
    registerClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("report_client_presence");
    handler({
      headers: {
        "x-cadet-client-id": "client-A1",
        "x-cadet-actor-principal-id": "user-A",
      },
      body: { state: "active" },
    });

    const result = presenceResponseSchema.parse(
      handler({
        headers: {
          "x-cadet-client-id": "client-A1",
          "x-cadet-actor-principal-id": "user-B",
        },
        body: { state: "away" },
      }),
    );

    expect(result).toEqual({ recorded: false });
    expect(assistantEventHub.getClientById("client-A1")?.presence?.state).toBe(
      "active",
    );
  });

  test("returns recorded false when the caller sends no principal header", () => {
    registerClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("report_client_presence");
    const result = presenceResponseSchema.parse(
      handler({
        headers: { "x-cadet-client-id": "client-A1" },
        body: { state: "active" },
      }),
    );

    expect(result).toEqual({ recorded: false });
    expect(
      assistantEventHub.getClientById("client-A1")?.presence,
    ).toBeUndefined();
  });

  test("returns recorded false for a client with no stored actorPrincipalId", () => {
    registerClient({
      clientId: "client-noprincipal",
      actorPrincipalId: undefined,
    });

    const handler = findHandler("report_client_presence");
    const result = presenceResponseSchema.parse(
      handler({
        headers: {
          "x-cadet-client-id": "client-noprincipal",
          "x-cadet-actor-principal-id": "user-A",
        },
        body: { state: "active" },
      }),
    );

    expect(result).toEqual({ recorded: false });
    expect(
      assistantEventHub.getClientById("client-noprincipal")?.presence,
    ).toBeUndefined();
  });

  test("dev-bypass mode records presence without an ownership check", () => {
    fakeHttpAuthDisabled = true;
    registerClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("report_client_presence");
    const result = presenceResponseSchema.parse(
      handler({
        headers: {
          "x-cadet-client-id": "client-A1",
          "x-cadet-actor-principal-id": "user-B",
        },
        body: { state: "idle" },
      }),
    );

    expect(result).toEqual({ recorded: true });
    expect(assistantEventHub.getClientById("client-A1")?.presence?.state).toBe(
      "idle",
    );
  });

  test("dev-bypass mode returns recorded false for an unconnected client", () => {
    fakeHttpAuthDisabled = true;

    const handler = findHandler("report_client_presence");
    const result = presenceResponseSchema.parse(
      handler({
        headers: {
          "x-cadet-client-id": "client-gone",
          "x-cadet-actor-principal-id": "user-A",
        },
        body: { state: "idle" },
      }),
    );

    expect(result).toEqual({ recorded: false });
  });

  test("throws BadRequestError when the client-id header is missing", () => {
    const handler = findHandler("report_client_presence");

    expect(() => handler({ body: { state: "active" } })).toThrow(
      BadRequestError,
    );
    expect(() =>
      handler({ headers: { "x-cadet-client-id": "  " }, body: {} }),
    ).toThrow(BadRequestError);
  });

  test("rejects an unknown presence state", () => {
    registerClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("report_client_presence");

    expect(() =>
      handler({
        headers: {
          "x-cadet-client-id": "client-A1",
          "x-cadet-actor-principal-id": "user-A",
        },
        body: { state: "asleep" },
      }),
    ).toThrow(BadRequestError);
    expect(
      assistantEventHub.getClientById("client-A1")?.presence,
    ).toBeUndefined();
  });
});

describe("report_web_presence route", () => {
  beforeEach(() => {
    fakeHttpAuthDisabled = false;
    clearHubClients(assistantEventHub);
  });

  function registerWebClient(args: {
    clientId: string;
    actorPrincipalId?: string;
  }): void {
    registerHubClient({
      hub: assistantEventHub,
      clientId: args.clientId,
      interfaceId: "web",
      actorPrincipalId: args.actorPrincipalId,
    });
  }

  test("records visibility and focused conversation against the client named by the header", () => {
    registerWebClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("report_web_presence");
    const result = presenceResponseSchema.parse(
      handler({
        headers: {
          "x-cadet-client-id": "client-A1",
          "x-cadet-actor-principal-id": "user-A",
        },
        body: { visible: true, focusedConversationId: "conv-1" },
      }),
    );

    expect(result).toEqual({ recorded: true });
    expect(
      assistantEventHub.getClientById("client-A1")?.webPresence,
    ).toMatchObject({
      visible: true,
      focusedConversationId: "conv-1",
    });
  });

  test("accepts a null focusedConversationId", () => {
    registerWebClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("report_web_presence");
    const result = presenceResponseSchema.parse(
      handler({
        headers: {
          "x-cadet-client-id": "client-A1",
          "x-cadet-actor-principal-id": "user-A",
        },
        body: { visible: false, focusedConversationId: null },
      }),
    );

    expect(result).toEqual({ recorded: true });
    expect(
      assistantEventHub.getClientById("client-A1")?.webPresence,
    ).toMatchObject({
      visible: false,
      focusedConversationId: null,
    });
  });

  test("returns recorded false when the reported client is not connected", () => {
    const handler = findHandler("report_web_presence");
    const result = presenceResponseSchema.parse(
      handler({
        headers: {
          "x-cadet-client-id": "client-gone",
          "x-cadet-actor-principal-id": "user-A",
        },
        body: { visible: true, focusedConversationId: "conv-1" },
      }),
    );

    expect(result).toEqual({ recorded: false });
  });

  test("returns recorded false when the caller does not own the client", () => {
    registerWebClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("report_web_presence");
    const result = presenceResponseSchema.parse(
      handler({
        headers: {
          "x-cadet-client-id": "client-A1",
          "x-cadet-actor-principal-id": "user-B",
        },
        body: { visible: true, focusedConversationId: "conv-1" },
      }),
    );

    expect(result).toEqual({ recorded: false });
    expect(
      assistantEventHub.getClientById("client-A1")?.webPresence,
    ).toBeUndefined();
  });

  test("returns recorded false for a client with no stored actorPrincipalId", () => {
    registerWebClient({ clientId: "client-noprincipal" });

    const handler = findHandler("report_web_presence");
    const result = presenceResponseSchema.parse(
      handler({
        headers: {
          "x-cadet-client-id": "client-noprincipal",
          "x-cadet-actor-principal-id": "user-A",
        },
        body: { visible: true, focusedConversationId: "conv-1" },
      }),
    );

    expect(result).toEqual({ recorded: false });
    expect(
      assistantEventHub.getClientById("client-noprincipal")?.webPresence,
    ).toBeUndefined();
  });

  test("dev-bypass mode records presence without an ownership check", () => {
    fakeHttpAuthDisabled = true;
    registerWebClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("report_web_presence");
    const result = presenceResponseSchema.parse(
      handler({
        headers: {
          "x-cadet-client-id": "client-A1",
          "x-cadet-actor-principal-id": "user-B",
        },
        body: { visible: true, focusedConversationId: "conv-1" },
      }),
    );

    expect(result).toEqual({ recorded: true });
  });

  test("throws BadRequestError when the client-id header is missing", () => {
    const handler = findHandler("report_web_presence");

    expect(() =>
      handler({ body: { visible: true, focusedConversationId: "conv-1" } }),
    ).toThrow(BadRequestError);
  });

  test("throws BadRequestError for a malformed body", () => {
    registerWebClient({ clientId: "client-A1", actorPrincipalId: "user-A" });

    const handler = findHandler("report_web_presence");

    expect(() =>
      handler({
        headers: {
          "x-cadet-client-id": "client-A1",
          "x-cadet-actor-principal-id": "user-A",
        },
        body: { visible: "yes", focusedConversationId: "conv-1" },
      }),
    ).toThrow(BadRequestError);
  });
});
