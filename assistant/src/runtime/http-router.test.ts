/**
 * The router refuses a contact-role token on every route that does not admit
 * its trust class, with a 404, and leaves every other token untouched.
 *
 * The real route table is served with stub handlers, so each route's own
 * endpoint and policy are what is exercised without running its handler. A
 * probe route that opts into contacts covers the admitted path, which no
 * shipped route takes yet.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { useGatewayRequests } from "../__tests__/requests-mock.js";
const gateway = useGatewayRequests();
let verdict: string | null;
const { isContactTrustClass } = await import("./trust-class.js");
const { CONTACT_ALLOWED, enforcePolicy } =
  await import("./auth/route-policy.js");
const { ROUTES } = await import("./routes/index.js");
import type { RouteDefinition } from "./routes/types.js";

let reached: string | undefined;
const stub = (route: RouteDefinition): RouteDefinition => ({
  ...route,
  requireGuardian: false,
  handler: () => {
    reached = route.operationId;
    return { ok: true };
  },
});

const PROBE: RouteDefinition = {
  operationId: "trust_probe",
  endpoint: "trust-probe",
  method: "POST",
  policy: {
    requiredScopes: ["chat.write"],
    allowedPrincipalTypes: ["actor"],
    allowedTrustClasses: CONTACT_ALLOWED,
  },
  handler: () => ({ ok: true }),
};

const CONTACT_ONLY_PROBE: RouteDefinition = {
  ...PROBE,
  operationId: "contact_only_probe",
  endpoint: "contact-only-probe",
  policy: { ...PROBE.policy!, allowedTrustClasses: ["trusted_contact"] },
};

const GUARDIAN_ROUTES = ROUTES.filter(
  (route) => !route.policy?.allowedTrustClasses?.some(isContactTrustClass),
);

const { resolveScopeProfile } = await import("./auth/scopes.js");
const { dispatchRoute, matchRoute } = await import("./http-router.js");
import type { AuthContext } from "./auth/types.js";

function context(
  subject: string,
  scopeProfile: string,
  principalType: AuthContext["principalType"] = "actor",
): AuthContext {
  const actorPrincipalId =
    principalType === "actor" ? subject.split(":")[2] : undefined;
  return {
    subject,
    principalType,
    assistantId: "self",
    actorPrincipalId,
    scopeProfile,
    scopes: resolveScopeProfile(scopeProfile),
    policyEpoch: 0,
  };
}

const CONTACT = context("actor:self:principal-alice", "contact_client_v1");
const GUARDIAN = context("actor:self:principal-bob", "actor_client_v1");
const GATEWAY = context(
  "svc:gateway:self",
  "gateway_service_v1",
  "svc_gateway",
);
const LOCAL = context("local:self:conv-xyz", "local_v1", "local");

const UUID = "123e4567-e89b-42d3-a456-426614174000";

/** A concrete path for a route's endpoint pattern. */
function concretePath(route: RouteDefinition): string {
  const types = new Map(
    (route.pathParams ?? []).map((param) => [param.name, param.type]),
  );
  return route.endpoint
    .split("/")
    .map((segment) => {
      if (!segment.startsWith(":")) {
        return segment;
      }
      if (segment.endsWith("*")) {
        return "a/b";
      }
      return types.get(segment.slice(1)) === "uuid" ? UUID : "x";
    })
    .join("/");
}

beforeEach(() => {
  reached = undefined;
  verdict = "trusted_contact";
  gateway.on("resolve_inbound_trust", () =>
    verdict === null
      ? undefined
      : {
          verdict: {
            trustClass: verdict,
            canonicalSenderId: "principal-alice",
          },
          admissionPolicy: null,
        },
  );
});

async function dispatch(
  method: string,
  target: string | RouteDefinition,
  authContext: AuthContext,
): Promise<Response> {
  const endpoint = typeof target === "string" ? target : target.endpoint;
  const match =
    typeof target === "string"
      ? matchRoute(method, target)
      : { route: target, captures: {} };
  const url = new URL(`http://127.0.0.1/v1/${endpoint}`);
  const req = new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: method === "GET" || method === "HEAD" ? undefined : "{}",
  });
  const response = await dispatchRoute(
    match && { ...match, route: stub(match.route) },
    req,
    url,
    authContext,
  );
  if (!response) {
    throw new Error(`no route matched ${method} ${endpoint}`);
  }
  return response;
}

describe("route matching", () => {
  test("matches UUIDs and literal siblings with an optional trailing slash", () => {
    expect(
      matchRoute("GET", "conversations/unread-count/")?.route.operationId,
    ).toBe("getUnreadConversationCount");
    expect(matchRoute("GET", `conversations/${UUID}`)?.captures).toEqual({
      id: UUID,
    });
    expect(matchRoute("GET", "conversations/not-a-uuid")).toBeNull();
  });

  test("matches the method and retains the route logging policy", () => {
    expect(matchRoute("GET", "health/")?.route.logging).toEqual({
      silenceSuccessAfter: 5,
    });
    expect(matchRoute("DELETE", "health")).toBeNull();
  });

  test("a catch-all captures nested paths and decodes each parameter once", async () => {
    const endpoint = "apps/a%20b/asset/folder/100%2525";
    const url = new URL(`http://localhost/v1/${endpoint}`);
    const match = matchRoute("GET", endpoint);
    if (!match) {
      throw new Error("Missing app asset route");
    }
    const response = await dispatchRoute(
      {
        ...match,
        route: { ...match.route, handler: ({ pathParams }) => pathParams },
      },
      new Request(url),
      url,
      GUARDIAN,
    );
    expect(await response?.json()).toEqual({
      appId: "a b",
      path: "folder/100%25",
    });
  });

  test("malformed path escapes return 400 without calling the handler", async () => {
    const response = await dispatch("GET", "apps/id/asset/%ZZ", GUARDIAN);
    expect(response.status).toBe(400);
    expect(reached).toBeUndefined();
  });
});

describe("contact-role tokens", () => {
  test("POST /v1/messages is a 404", async () => {
    const response = await dispatch("POST", "messages", CONTACT);

    expect(response.status).toBe(404);
    const body = z
      .looseObject({ error: z.looseObject({ code: z.string() }) })
      .parse(await response.json());
    expect(body.error.code).toBe("NOT_FOUND");
    expect(reached).toBeUndefined();
  });

  test("every route not admitting contacts is a 404, without a trust lookup", async () => {
    expect(GUARDIAN_ROUTES.length).toBeGreaterThan(0);
    const leaks: string[] = [];
    for (const route of GUARDIAN_ROUTES) {
      reached = undefined;
      const response = await dispatch(
        route.method,
        concretePath(route),
        CONTACT,
      );
      if (response.status !== 404 || reached !== undefined) {
        leaks.push(`${route.method} ${route.endpoint}: ${response.status}`);
      }
    }
    expect(leaks).toEqual([]);
    expect(gateway.calls("resolve_inbound_trust")).toHaveLength(0);
  });

  test("a malformed path on a guardian route is a 404, not a 400", async () => {
    const route = GUARDIAN_ROUTES.find(
      (r) => r.endpoint.includes(":") && !r.pathParams?.length,
    )!;
    const path = route.endpoint.replace(/:[^/]+/, "a%zz");

    expect((await dispatch(route.method, path, CONTACT)).status).toBe(404);
    expect((await dispatch(route.method, path, GUARDIAN)).status).toBe(400);
  });

  test("an unrecognized profile is trust-checked too", async () => {
    const response = await dispatch(
      "POST",
      "messages",
      context("actor:self:principal-alice", "bogus_v1"),
    );
    expect(response.status).toBe(404);
    expect(reached).toBeUndefined();
  });

  test.each(["trusted_contact", "unverified_contact"])(
    "a route admitting contacts serves a %s",
    async (trustClass) => {
      verdict = trustClass;
      const response = await dispatch("POST", PROBE, CONTACT);

      expect(response.status).toBe(200);
      expect(reached).toBe("trust_probe");
      expect(gateway.calls("resolve_inbound_trust")[0].params).toMatchObject({
        actorExternalId: "principal-alice",
      });
    },
  );

  test.each(["unknown", "guardian"])(
    "a route admitting contacts refuses a principal resolving %s",
    async (trustClass) => {
      verdict = trustClass;
      const response = await dispatch("POST", PROBE, CONTACT);

      expect(response.status).toBe(404);
      expect(reached).toBeUndefined();
    },
  );

  test("a revoked contact is refused on its next request", async () => {
    expect((await dispatch("POST", PROBE, CONTACT)).status).toBe(200);

    verdict = "unknown";
    reached = undefined;
    expect((await dispatch("POST", PROBE, CONTACT)).status).toBe(404);
    expect(reached).toBeUndefined();
    expect(gateway.calls("resolve_inbound_trust")).toHaveLength(2);
  });

  test("a failed trust lookup refuses", async () => {
    verdict = null;
    const response = await dispatch("POST", PROBE, CONTACT);

    expect(response.status).toBe(404);
    expect(reached).toBeUndefined();
  });

  test("a contact token naming no actor principal refuses without a lookup", async () => {
    const response = await dispatch(
      "POST",
      PROBE,
      context("svc:gateway:self", "contact_client_v1", "svc_gateway"),
    );

    expect(response.status).toBe(404);
    expect(gateway.calls("resolve_inbound_trust")).toHaveLength(0);
  });
});

describe("other tokens", () => {
  test("a guardian token reaches POST /v1/messages", async () => {
    const response = await dispatch("POST", "messages", GUARDIAN);

    expect(response.status).toBe(202);
    expect(reached).toBe("messages_post");
  });

  test("a guardian token reaches a route admitting guardians and contacts", async () => {
    const response = await dispatch("POST", PROBE, GUARDIAN);

    expect(response.status).toBe(200);
    expect(reached).toBe("trust_probe");
    expect(gateway.calls("resolve_inbound_trust")).toHaveLength(0);
  });

  test("a guardian token gets 404 from a contact-only route, without a lookup", async () => {
    const response = await dispatch("POST", CONTACT_ONLY_PROBE, GUARDIAN);

    expect(response.status).toBe(404);
    const body = z
      .looseObject({ error: z.looseObject({ code: z.string() }) })
      .parse(await response.json());
    expect(body.error.code).toBe("NOT_FOUND");
    expect(reached).toBeUndefined();
    expect(gateway.calls("resolve_inbound_trust")).toHaveLength(0);
  });

  test("a contact token reaches a contact-only route", async () => {
    const response = await dispatch("POST", CONTACT_ONLY_PROBE, CONTACT);

    expect(response.status).toBe(200);
    expect(reached).toBe("contact_only_probe");
  });

  test.each([
    ["guardian", GUARDIAN],
    ["svc_gateway", GATEWAY],
    ["local", LOCAL],
  ] as const)(
    "a %s token gets what the scope policy alone decides on every route",
    async (_label, ctx) => {
      const drift: string[] = [];
      for (const route of ROUTES) {
        reached = undefined;
        const response = await dispatch(route.method, concretePath(route), ctx);
        const denied = enforcePolicy(route.endpoint, route.policy, ctx);
        const expected = denied ? denied.status : route.operationId;
        const actual = reached ?? response.status;
        if (actual !== expected) {
          drift.push(`${route.method} ${route.endpoint}: ${actual}`);
        }
      }
      expect(drift).toEqual([]);
      expect(gateway.calls("resolve_inbound_trust")).toHaveLength(0);
    },
  );
});

describe("shared route table tags", () => {
  test("every route declares a non-empty tags array", () => {
    const untagged = ROUTES.filter(
      (r) => !Array.isArray(r.tags) || r.tags.length === 0,
    ).map((r) => `${r.method} ${r.endpoint} (${r.operationId})`);

    expect(untagged).toEqual([]);
  });
});
