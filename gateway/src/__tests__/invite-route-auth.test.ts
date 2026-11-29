/**
 * Auth pinning for the gateway-native invite routes.
 *
 * The invite endpoints were previously proxied to the assistant runtime whose
 * route policies enforced scopes (invites_list → settings.read; create /
 * redeem / revoke / trigger_call → settings.write). The gateway-native
 * rewrite must preserve that contract: registrations use `edge-scoped` with
 * the matching scope, and behaviorally a read-only token (ui_page_v1 —
 * settings.read) must not be able to create/redeem/revoke invites or trigger
 * a real outbound invite call.
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";

import "./test-preload.js";

import type { RouteDefinition } from "../http/routes/types.js";

// --- Mocks (set BEFORE importing the modules under test) ------------------

let mockValidateEdgeToken = mock(
  (
    _token: string,
  ):
    | { ok: true; claims: { sub: string; scope_profile: string } }
    | { ok: false; reason: string } => ({ ok: false, reason: "noop" }),
);
// Spread the actual module so untouched exports (mintServiceToken, …) stay
// importable by transitive dependencies of the modules under test.
const actualTokenExchange = await import("../auth/token-exchange.js");
mock.module("../auth/token-exchange.js", () => ({
  ...actualTokenExchange,
  validateEdgeToken: (token: string) => mockValidateEdgeToken(token),
}));

// The helper BEFORE the router: the helper installs its marker mocks and
// only then pulls the router (whose route-barrel import evaluates the contact
// route table — the tables capture handler references at evaluation time, so
// a router import first would freeze the real handlers in ahead of the
// mocks).
const { buildMarkedContactRoutes, markedHandlerName } = await import(
  "./helpers/contact-route-table.js"
);

const { dispatchRoute } = await import("../http/router.js");

describe("invite route registrations (contact route table)", () => {
  test("all five invite routes use edge-scoped auth with the original runtime scopes", async () => {
    const expectedScopeByHandler: Record<string, RouteDefinition["scope"]> = {
      handleListInvites: "settings.read",
      handleCreateInvite: "settings.write",
      handleRedeemInvite: "settings.write",
      handleCallInvite: "settings.write",
      handleRevokeInvite: "settings.write",
    };
    const seen = new Set<string>();

    for (const route of buildMarkedContactRoutes()) {
      const name = await markedHandlerName(route);
      const expectedScope = expectedScopeByHandler[name];
      if (!expectedScope) continue;

      seen.add(name);
      expect(route.auth).toBe("edge-scoped");
      expect(route.scope).toBe(expectedScope);
    }

    expect(seen.size).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// Behavioral — scoped router rejects read-only tokens on write routes
// ---------------------------------------------------------------------------

const UI_PAGE_TOKEN = "tok-ui-page"; // ui_page_v1 → settings.read only
const ACTOR_TOKEN = "tok-actor"; // actor_client_v1 → settings.read + write

let nextIp = 0;

/**
 * Dispatch through the real route table. Each dial gets its own client IP so
 * the shared auth rate limiter never ties suites together.
 */
async function dispatch(
  method: string,
  path: string,
  token: string,
): Promise<Response | null> {
  const url = new URL(`http://gateway.local${path}`);
  const req = new Request(url, {
    method,
    headers: { authorization: `Bearer ${token}` },
  });
  const ip = `203.0.113.${++nextIp}`;
  return dispatchRoute(req, url, () => ip, { requestIP: () => null } as never);
}

const WRITE_ROUTES: Array<[string, string]> = [
  ["POST", "/v1/contacts/invites"],
  ["POST", "/v1/contacts/invites/redeem"],
  ["POST", "/v1/contacts/invites/inv_1/call"],
  ["DELETE", "/v1/contacts/invites/inv_1"],
];

describe("invite route scope enforcement (behavioral)", () => {
  beforeEach(() => {
    mockValidateEdgeToken = mock((token: string) => {
      if (token === UI_PAGE_TOKEN) {
        return {
          ok: true as const,
          claims: { sub: "svc:ui-page", scope_profile: "ui_page_v1" },
        };
      }
      if (token === ACTOR_TOKEN) {
        return {
          ok: true as const,
          claims: { sub: "svc:client", scope_profile: "actor_client_v1" },
        };
      }
      return { ok: false as const, reason: "unknown token" };
    });
  });

  test.each(WRITE_ROUTES)(
    "%s %s → 403 for a settings.read (ui_page_v1) token",
    async (method, path) => {
      const res = await dispatch(method, path, UI_PAGE_TOKEN);
      expect(res?.status).toBe(403);
    },
  );

  test.each(WRITE_ROUTES)(
    "%s %s → is not scope-rejected for a settings.write (actor_client_v1) token",
    async (method, path) => {
      const res = await dispatch(method, path, ACTOR_TOKEN);
      expect(res?.status).not.toBe(401);
      expect(res?.status).not.toBe(403);
    },
  );

  test("GET /v1/contacts/invites → is not scope-rejected for a settings.read (ui_page_v1) token", async () => {
    const res = await dispatch("GET", "/v1/contacts/invites", UI_PAGE_TOKEN);
    expect(res?.status).not.toBe(401);
    expect(res?.status).not.toBe(403);
  });

  test("GET /v1/contacts/invites → is not scope-rejected for an actor_client_v1 token", async () => {
    const res = await dispatch("GET", "/v1/contacts/invites", ACTOR_TOKEN);
    expect(res?.status).not.toBe(401);
    expect(res?.status).not.toBe(403);
  });

  test("invalid token → 401 on a write route", async () => {
    const res = await dispatch("POST", "/v1/contacts/invites", "tok-bogus");
    expect(res?.status).toBe(401);
  });
});
