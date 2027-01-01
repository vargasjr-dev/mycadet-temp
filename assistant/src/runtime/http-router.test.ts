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

import { IpcConnectError } from "@mycadet/gateway-client/ipc-client";
import { z } from "zod";

import { captureLogs } from "../__tests__/helpers/capture-logs.js";
import { useCompletedMigrations } from "../__tests__/helpers/completed-migrations.js";
import { useGatewayRequests } from "../__tests__/requests-mock.js";
import {
  setDbMigrating,
  setDbMigrationFailed,
} from "../daemon/daemon-readiness.js";
import { ConfigError, ProviderNotConfiguredError } from "../util/errors.js";
import { RouteError } from "./routes/errors.js";
useCompletedMigrations();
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
  (route) =>
    !route.isPublic &&
    !route.policy?.allowedTrustClasses?.some(isContactTrustClass),
);

const { resolveScopeProfile } = await import("./auth/scopes.js");
const { inProcessServer } = await import("./__tests__/runtime-request.js");
import type { RouteMatch } from "./http-types.js";
const { dispatchMatchedRoute, dispatchRoute, matchRoute } =
  await import("./http-router.js");
import type { AuthContext } from "./auth/types.js";

async function dispatchHttp(match: RouteMatch, req: Request) {
  const response = await dispatchMatchedRoute({
    match,
    req,
    server: inProcessServer,
  });
  if (!response) {
    throw new Error("Expected an HTTP response");
  }
  return response;
}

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

function identityHeaders(context: AuthContext) {
  return {
    "x-cadet-subject": context.subject,
    "x-cadet-principal-type": context.principalType,
    "x-cadet-scope-profile": context.scopeProfile,
  };
}

async function dispatch(
  method: string,
  target: string | RouteDefinition,
  authContext: AuthContext,
): Promise<Response> {
  const endpoint = typeof target === "string" ? target : target.endpoint;
  const url = new URL(
    endpoint.startsWith("/") ? endpoint : "/v1/" + endpoint,
    "http://127.0.0.1",
  );
  const req = new Request(url, {
    method,
    headers: {
      "content-type": "application/json",
      ...identityHeaders(authContext),
    },
    body: method === "GET" || method === "HEAD" ? undefined : "{}",
  });
  const match =
    typeof target === "string"
      ? matchRoute(req)
      : { route: target, captures: {} };
  if (!match || "upgrade" in match) {
    throw new Error(`no route matched ${method} ${endpoint}`);
  }
  return dispatchHttp({ ...match, route: stub(match.route) }, req);
}

function match(method: string, path: string, websocket = false) {
  return matchRoute(
    new Request(new URL(path, "http://localhost/"), {
      method,
      headers: websocket ? { upgrade: "WebSocket" } : {},
    }),
  );
}

describe("route matching", () => {
  test("root probes are distinct from the versioned health API", () => {
    expect(match("GET", "/healthz")?.route.operationId).toBe("liveness");
    expect(match("GET", "/readyz")?.route.operationId).toBe("readiness");
    expect(match("GET", "/v1/healthz")?.route.operationId).toBe("healthz");
    expect(match("GET", "/v1/readyz")).toBeNull();
    expect(match("POST", "/healthz")).toBeNull();
    expect(match("POST", "/readyz")).toBeNull();
  });

  test("only exact probe paths are public", async () => {
    for (const path of [
      "/healthz/",
      "/readyz/",
      "/v1/healthz",
      "/v1/readyz",
      "/v1//healthz",
    ]) {
      const response = await dispatchRoute(
        new Request("http://localhost" + path),
        inProcessServer,
      );
      expect(response?.status).toBe(401);
    }
  });

  test("the optional /v1 prefix resolves to the same API route and captures", () => {
    for (const route of ROUTES) {
      // The root health check and the detailed health alias intentionally differ.
      if (route.endpoint.startsWith("/") || route.endpoint === "healthz") {
        continue;
      }
      const path = "/" + concretePath(route);
      const direct = match(route.method, path);
      expect(direct?.route).toBe(route);
      expect(match(route.method, "/v1" + path)).toEqual(direct);
    }
  });

  test.each([
    "calls/media-stream",
    "stt/stream",
    "live-voice",
    "desktop/stream",
  ])("only upgrades an exact GET for %s", (endpoint) => {
    for (const prefix of ["/", "/v1/"]) {
      expect(match("GET", prefix + endpoint, true)).toMatchObject({
        route: { endpoint },
        upgrade: true,
      });
    }
    expect(match("GET", endpoint)).not.toHaveProperty("upgrade");
    expect(match("POST", endpoint, true)).not.toHaveProperty("upgrade");
    expect(match("GET", endpoint + "/extra", true)).not.toHaveProperty(
      "upgrade",
    );
  });

  test("an unmatched request requires identity before returning 404", async () => {
    const url = new URL("http://localhost/v1/missing");
    expect((await dispatchHttp(null, new Request(url))).status).toBe(401);
    const response = await dispatchHttp(
      null,
      new Request(url, { headers: identityHeaders(GUARDIAN) }),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: "NOT_FOUND" },
    });
  });

  test("matches UUIDs and literal siblings with an optional trailing slash", () => {
    expect(match("GET", "conversations/unread-count/")?.route.operationId).toBe(
      "getUnreadConversationCount",
    );
    for (const prefix of ["/", "/v1/"]) {
      expect(match("GET", `${prefix}conversations/${UUID}`)).toMatchObject({
        captures: { id: UUID },
      });
    }
    expect(match("GET", "conversations/not-a-uuid")).toBeNull();
  });

  test("matches the method and retains the route logging policy", () => {
    expect(match("GET", "health/")?.route.logging).toEqual({
      silenceSuccessAfter: 5,
    });
    expect(match("DELETE", "health")).toBeNull();
  });

  test("a catch-all captures nested paths and decodes each parameter once", async () => {
    const endpoint = "apps/a%20b/asset/folder/100%2525";
    const url = new URL(`http://localhost/v1/${endpoint}`);
    const match = matchRoute(new Request(url));
    if (!match || "upgrade" in match) {
      throw new Error("Missing app asset route");
    }
    const response = await dispatchHttp(
      {
        ...match,
        route: { ...match.route, handler: ({ pathParams }) => pathParams },
      },
      new Request(url, { headers: identityHeaders(GUARDIAN) }),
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

  test("protected routes that exclude contacts return 404 without a trust lookup", async () => {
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

const echoResultSchema = z.object({
  body: z.record(z.string(), z.unknown()).nullable(),
  rawBody: z.array(z.number()).nullable(),
  rawPathname: z.string().nullable(),
  rawSearch: z.string().nullable(),
  queryParams: z.record(z.string(), z.string()),
  subject: z.string().nullable(),
  actorPrincipalId: z.string().nullable(),
  principalType: z.string().nullable(),
});
type EchoResult = z.infer<typeof echoResultSchema>;

function echoRoute(rawRequestBody?: boolean): RouteDefinition {
  return {
    operationId: "echo_passthrough",
    endpoint: "test/echo-passthrough",
    method: "POST",
    policy: null,
    // Omitted, not `false`, when unset: the router's default path is what
    // the regression guard exercises.
    ...(rawRequestBody === undefined ? {} : { rawRequestBody }),
    handler: ({ body, rawBody, rawUrl, queryParams, headers }) => ({
      body: body ?? null,
      rawBody: rawBody ? Array.from(rawBody) : null,
      rawPathname: rawUrl?.pathname ?? null,
      rawSearch: rawUrl?.search ?? null,
      queryParams: queryParams ?? {},
      subject: headers?.["x-cadet-subject"] ?? null,
      actorPrincipalId: headers?.["x-cadet-actor-principal-id"] ?? null,
      principalType: headers?.["x-cadet-principal-type"] ?? null,
    }),
  };
}

async function invokeEcho(params: {
  rawRequestBody?: boolean;
  requestUrl?: string;
  contentType?: string;
  body?: BodyInit;
  requestHeaders?: Record<string, string>;
  authContext?: AuthContext;
}): Promise<EchoResult> {
  const headers: Record<string, string> = {
    ...identityHeaders(params.authContext ?? LOCAL),
    ...params.requestHeaders,
  };
  if (params.contentType) {
    headers["content-type"] = params.contentType;
  }

  const req = new Request(
    params.requestUrl ?? "http://daemon.local/v1/test/echo-passthrough",
    { method: "POST", headers, body: params.body },
  );

  const response = await dispatchHttp(
    { route: echoRoute(params.rawRequestBody), captures: {} },
    req,
  );

  return echoResultSchema.parse(await response.json());
}

function bytesOf(text: string): number[] {
  return Array.from(new TextEncoder().encode(text));
}

describe("dispatchRoute rawRequestBody", () => {
  test("delivers unparsed bytes for a JSON content-type with an invalid body", async () => {
    const payload = "{not: valid json,,,}";

    const result = await invokeEcho({
      rawRequestBody: true,
      contentType: "application/json",
      body: payload,
    });

    expect(result.rawBody).toEqual(bytesOf(payload));
    expect(result.body).toBeNull();
  });

  test("delivers form-encoded bytes untouched", async () => {
    const payload = "grant_type=client_credentials&scope=a+b";

    const result = await invokeEcho({
      rawRequestBody: true,
      contentType: "application/x-www-form-urlencoded",
      body: payload,
    });

    expect(result.rawBody).toEqual(bytesOf(payload));
    expect(result.body).toBeNull();
  });

  test("delivers binary bytes untouched", async () => {
    const payload = new Uint8Array([0x00, 0xff, 0x10, 0x7f, 0x80]);

    const result = await invokeEcho({
      rawRequestBody: true,
      contentType: "application/octet-stream",
      body: payload,
    });

    expect(result.rawBody).toEqual(Array.from(payload));
    expect(result.body).toBeNull();
  });

  test("parses JSON as usual when the flag is absent", async () => {
    const result = await invokeEcho({
      contentType: "application/json",
      body: JSON.stringify({ hello: "world" }),
    });

    expect(result.body).toEqual({ hello: "world" });
    expect(result.rawBody).toBeNull();
  });
});

describe("dispatchRoute rawUrl", () => {
  test("keeps percent-encoding and repeated query keys the parsed params collapse", async () => {
    const result = await invokeEcho({
      requestUrl:
        "http://daemon.local/v1/test/echo%2Fpassthrough?x=1&x=2&y=a%20b",
      contentType: "application/json",
      body: JSON.stringify({}),
    });

    expect(result.rawPathname).toBe("/v1/test/echo%2Fpassthrough");
    expect(result.rawSearch).toBe("?x=1&x=2&y=a%20b");
    expect(result.queryParams.x).toBe("2");
    expect(result.queryParams.y).toBe("a b");
  });
});

describe("dispatchRoute subject header", () => {
  test("rejects a forwarded principal type that disagrees with the subject", async () => {
    const route = echoRoute();
    const url = new URL(`http://localhost/v1/${route.endpoint}`);
    const req = new Request(url, {
      method: route.method,
      headers: { ...identityHeaders(LOCAL), "x-cadet-principal-type": "actor" },
    });
    const response = await dispatchHttp({ route, captures: {} }, req);
    expect(response.status).toBe(401);
  });

  test("passes the forwarded grant subject to the handler", async () => {
    const result = await invokeEcho({
      contentType: "application/json",
      body: JSON.stringify({}),
      authContext: context("local:self:oauth-proxy.demo", "local_v1", "local"),
    });

    expect(result.subject).toBe("local:self:oauth-proxy.demo");
  });
});

describe("dispatchRoute identity headers", () => {
  test("anonymous dispatch requires an explicitly public route without access checks", async () => {
    const url = new URL("http://localhost/v1/test");
    const req = new Request(url, { method: "POST" });
    for (const route of [
      echoRoute(),
      { ...PROBE, isPublic: true },
      { ...echoRoute(), isPublic: true, requireGuardian: true },
    ]) {
      const response = await dispatchHttp({ route, captures: {} }, req);
      expect(response.status).toBe(401);
    }
  });

  test("public handlers receive no caller-supplied identity", async () => {
    const route = { ...echoRoute(), isPublic: true };
    const url = new URL(`http://localhost/v1/${route.endpoint}`);
    const req = new Request(url, {
      method: route.method,
      headers: {
        "x-cadet-actor-principal-id": "spoofed",
        "x-cadet-principal-type": "actor",
        "x-cadet-subject": "actor:self:spoofed",
      },
    });
    const response = await dispatchHttp({ route, captures: {} }, req);
    expect(await response.json()).toMatchObject({
      actorPrincipalId: null,
      principalType: null,
      subject: null,
    });
  });

  test("drops spoofed actor identity for a service principal", async () => {
    const result = await invokeEcho({
      requestHeaders: {
        "x-cadet-actor-principal-id": "guardian-principal-victim",
      },
      authContext: GATEWAY,
    });
    expect(result.actorPrincipalId).toBeNull();
    expect(result.principalType).toBe("svc_gateway");
  });

  test("overrides a spoofed actor principal with the verified identity", async () => {
    const result = await invokeEcho({
      requestHeaders: {
        "x-cadet-actor-principal-id": "guardian-principal-victim",
      },
      authContext: GUARDIAN,
    });
    expect(result.actorPrincipalId).toBe("principal-bob");
    expect(result.principalType).toBe("actor");
  });

  test("passes through the genuine actor identity when no spoof is present", async () => {
    const result = await invokeEcho({ authContext: GUARDIAN });
    expect(result.actorPrincipalId).toBe("principal-bob");
    expect(result.principalType).toBe("actor");
  });
});

const errorResponseSchema = z.looseObject({
  error: z.looseObject({ code: z.string(), message: z.string() }),
});

describe("dispatchRoute errors", () => {
  function errorResponse(error: unknown) {
    const route = echoRoute();
    const url = new URL(`http://localhost/v1/${route.endpoint}`);
    return dispatchHttp(
      {
        route: {
          ...route,
          handler: () => {
            throw error;
          },
        },
        captures: {},
      },
      new Request(url, {
        method: route.method,
        headers: identityHeaders(LOCAL),
      }),
    );
  }

  test("ProviderNotConfiguredError returns actionable message for anthropic", async () => {
    const response = await errorResponse(
      new ProviderNotConfiguredError("anthropic", []),
    );

    expect(response.status).toBe(422);
    const body = errorResponseSchema.parse(await response.json());
    expect(body.error.code).toBe("UNPROCESSABLE_ENTITY");
    expect(body.error.message).toContain("No API key configured");
    expect(body.error.message).toContain("keys set anthropic");
  });

  test("ProviderNotConfiguredError tailors keys set command to requested provider", async () => {
    const response = await errorResponse(
      new ProviderNotConfiguredError("openai", []),
    );

    expect(response.status).toBe(422);
    const body = errorResponseSchema.parse(await response.json());
    expect(body.error.message).toContain("keys set openai");
    expect(body.error.message).not.toContain("keys set anthropic");
  });

  test("generic ConfigError still returns its own message", async () => {
    const response = await errorResponse(
      new ConfigError("Twilio phone number not configured."),
    );

    expect(response.status).toBe(422);
    const body = errorResponseSchema.parse(await response.json());
    expect(body.error.message).toBe("Twilio phone number not configured.");
  });

  test("IpcConnectError surfaces as 503 SERVICE_UNAVAILABLE", async () => {
    const response = await errorResponse(
      new IpcConnectError("connect ENOENT", "ENOENT"),
    );

    expect(response.status).toBe(503);
    const body = errorResponseSchema.parse(await response.json());
    expect(body.error.code).toBe("SERVICE_UNAVAILABLE");
    expect(body.error.message).toContain("Gateway is not reachable over IPC");
  });

  test("preserves structured route errors", async () => {
    const details = { field: "name" };
    const response = await errorResponse(
      new RouteError("Duplicate", "CONFLICT", 409, details),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: "CONFLICT", message: "Duplicate", details },
    });
  });

  test("unexpected failures return a 500 with a fallback for non-errors", async () => {
    for (const error of [new Error("Unexpected failure"), null]) {
      const response = await errorResponse(error);
      expect(response.status).toBe(500);
      expect(errorResponseSchema.parse(await response.json()).error).toEqual({
        code: "INTERNAL_ERROR",
        message: error?.message ?? "Internal server error",
      });
    }
  });
});

describe("dispatchRoute request logging", () => {
  const logs: { level: string; data: unknown }[] = [];
  captureLogs((level, [data], moduleName) => {
    if (moduleName === "http-request" || moduleName === "auth-middleware") {
      logs.push({ level, data });
    }
  });
  beforeEach(() => {
    logs.length = 0;
  });

  function send(
    operationId: string,
    limit?: number,
    status = 200,
    path = "/v1/test",
  ) {
    const url = new URL(path, "http://localhost");
    const req = new Request(url, {
      headers: {
        ...identityHeaders(GUARDIAN),
        "x-cadet-interface-id": "chat",
        "user-agent": "test-client",
      },
    });
    const route: RouteDefinition = {
      operationId,
      method: "GET",
      endpoint: "test",
      policy: null,
      logging: limit === undefined ? undefined : { silenceSuccessAfter: limit },
      responseStatus: String(status),
      handler: () => ({ ok: true }),
    };
    return dispatchHttp({ route, captures: {} }, req);
  }

  test("probes stay public and quiet during migrations and report failures", async () => {
    const get = (path: string) =>
      dispatchRoute(new Request("http://localhost" + path), inProcessServer);
    setDbMigrating();
    const ready = await get("/readyz");
    expect(ready?.status).toBe(200);
    expect(await ready?.json()).toMatchObject({
      status: "migrating",
      ready: false,
    });
    setDbMigrationFailed();
    expect((await get("/readyz"))?.status).toBe(503);
    const live = await get("/healthz");
    expect(live?.status).toBe(200);
    expect(await live?.json()).toEqual({
      status: "ok",
      version: expect.any(String),
    });
    expect(logs).toEqual([]);
  });

  test("records request fields without the query string", async () => {
    await send("fields", undefined, 200, "/v1/test?private=value");
    expect(logs).toEqual([
      {
        level: "info",
        data: {
          method: "GET",
          path: "/v1/test",
          status: 200,
          latencyMs: expect.any(Number),
          interfaceId: "chat",
          contentType: "unknown",
          userAgent: "test-client",
        },
      },
    ]);
  });

  test("applies logging limits outside /v1 and logs every success for zero or missing limits", async () => {
    for (let i = 0; i < 3; i++) {
      await send("default");
      await send("disabled", 0);
      await send("unversioned", 1, 200, "/test");
    }
    expect(logs).toHaveLength(7);
  });

  test("honors disabled logging for WebSocket routes", async () => {
    const req = new Request("http://localhost/live-voice", {
      headers: { upgrade: "websocket" },
    });
    const matched = matchRoute(req);
    if (!matched || !("upgrade" in matched)) {
      throw new Error("Missing WebSocket route");
    }
    await dispatchHttp(
      { ...matched, route: { ...matched.route, logging: { disabled: true } } },
      req,
    );
    expect(logs).toEqual([]);
  });

  test("limits successes by operation across paths and always logs failures", async () => {
    await send("limited", 2, 200, "/v1/test/a");
    await send("limited", 2, 404);
    await send("limited", 2, 200, "/v1/test/b");
    const suppressed = await send("limited", 2);
    expect(suppressed.status).toBe(200);
    await send("limited", 2, 404);
    await send("limited", 2, 500);
    await send("limited", 2);
    await send("independent", 2);
    expect(logs.map(({ level }) => level)).toEqual([
      "info",
      "warn",
      "info",
      "warn",
      "error",
      "info",
    ]);
  });

  test.each(["", "invalid"])(
    "logs a rejected identity '%s' once without credentials",
    async (subject) => {
      const req = new Request(
        "http://localhost/v1/missing?token=secret-query",
        {
          headers: {
            "x-cadet-subject": subject,
            authorization: "Bearer secret-token",
          },
        },
      );
      const response = await dispatchHttp(null, req);
      expect(response?.status).toBe(401);
      expect(logs).toMatchObject([
        { level: "warn", data: { path: "/v1/missing", status: 401 } },
      ]);
      expect(JSON.stringify(logs)).not.toContain("secret-");
    },
  );

  test("logs migration rejection before checking identity", async () => {
    setDbMigrating();
    const response = await dispatchRoute(
      new Request("http://localhost/v1/conversations"),
      inProcessServer,
    );
    expect(response?.status).toBe(503);
    expect(logs).toMatchObject([{ data: { status: 503 } }]);
  });

  test("logs and propagates unexpected dispatch failures", async () => {
    const url = new URL("http://localhost/v1/test");
    const req = new Request(url, { headers: identityHeaders(GUARDIAN) });
    const error = new Error("failed to read headers");
    const match = { route: echoRoute(), captures: {} };
    // A failure before route handling must reach the caller.
    Object.defineProperty(req, "headers", {
      get() {
        throw error;
      },
    });
    await expect(dispatchHttp(match, req)).rejects.toThrow(error);
    expect(logs).toMatchObject([{ level: "error", data: { err: error } }]);
  });
});
