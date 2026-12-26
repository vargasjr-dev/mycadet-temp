import { tokenMayReachRoute } from "@mycadet/gateway-client";
import type { Server } from "bun";

import { isDbMigrationGateBypassed } from "../daemon/daemon-readiness.js";
import { mapGatewayIpcConnectError } from "../ipc/gateway-ipc-errors.js";
import { ConfigError, ProviderNotConfiguredError } from "../util/errors.js";
import { getLogger } from "../util/logger.js";
import { isObjectRecord } from "../util/object.js";
import {
  authenticateRequest,
  buildAuthContextFromForwardedIdentity,
} from "./auth/middleware.js";
import { requireBoundGuardian } from "./auth/require-bound-guardian.js";
import { enforcePolicy, type RoutePolicy } from "./auth/route-policy.js";
import type { AuthContext } from "./auth/types.js";
import { httpError } from "./http-errors.js";
import {
  isPrivateNetworkOrigin,
  isPrivateNetworkPeer,
} from "./middleware/auth.js";
import { RouteError } from "./routes/errors.js";
import { dbMigrationUnavailableResponse } from "./routes/identity-routes.js";
import { ROUTES } from "./routes/index.js";
import {
  IDENTITY_HEADERS,
  type RouteDefinition,
  RouteResponse,
} from "./routes/types.js";
import {
  type AllWebSocketData,
  ROUTES as WEBSOCKET_ROUTES,
  type WebSocketRoute,
} from "./routes/websocket-routes.js";
import { resolveSharedPrincipalFresh } from "./shared-principal-lookup.js";

const log = getLogger("http-router");
const requestLog = getLogger("http-request");
const loggedSuccesses = new Map<string, number>();

const UUID_PATTERN =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

// Only parameterized paths need a regex. Keep matching in declaration order
// so a literal path and a wildcard retain their existing precedence.
const patterns = new WeakMap<RouteDefinition, RegExp>();

function pathPattern(route: RouteDefinition): RegExp {
  const cached = patterns.get(route);
  if (cached) {
    return cached;
  }

  const source = route.endpoint
    .split("/")
    .map((segment) => {
      if (!segment.startsWith(":")) {
        return RegExp.escape(segment);
      }
      const wildcard = segment.endsWith("*");
      const name = wildcard ? segment.slice(1, -1) : segment.slice(1);
      const param = route.pathParams?.find((item) => item.name === name);
      const pattern = wildcard
        ? ".+"
        : param?.type === "uuid"
          ? UUID_PATTERN
          : "[^/]+";
      return `(?<${name}>${pattern})`;
    })
    .join("/");
  const pattern = new RegExp(`^${source}$`);
  patterns.set(route, pattern);
  return pattern;
}

type RouteMatch = { route: RouteDefinition; captures: Record<string, string> };
type HttpMatch = RouteMatch | { upgrade: WebSocketRoute } | null;

export function matchRoute(method: string, endpoint: string): RouteMatch | null;
export function matchRoute(
  method: string,
  endpoint: string,
  websocket: boolean,
): HttpMatch;
export function matchRoute(
  method: string,
  endpoint: string,
  websocket = false,
): HttpMatch {
  // Upgrade paths take precedence over GET patterns such as calls/:callSessionId.
  if (websocket && method === "GET") {
    const upgrade = WEBSOCKET_ROUTES.find(
      (route) => route.endpoint === endpoint,
    );
    if (upgrade) {
      return { upgrade };
    }
  }
  const path = endpoint.replace(/\/$/, "");
  for (const route of ROUTES) {
    if (route.method !== method) {
      continue;
    }
    if (!route.endpoint.includes(":")) {
      if (route.endpoint === path) {
        return { route, captures: {} };
      }
      continue;
    }
    const match = pathPattern(route).exec(path);
    if (match) {
      return { route, captures: match.groups ?? {} };
    }
  }
  return null;
}

export async function dispatchRoute(
  match: HttpMatch,
  req: Request,
  url: URL,
  server?: Server<AllWebSocketData> | null,
): Promise<Response> {
  const start = performance.now();
  const { method } = req;
  const path = url.pathname;
  const versioned = path.startsWith("/v1/");

  // All exits, including authorization failures, share one request log.
  let response: Response;
  try {
    response = await run();
  } catch (err) {
    const latencyMs = Math.round(performance.now() - start);
    requestLog.error(
      { method, path, latencyMs, err },
      `${method} ${path} -> error (${latencyMs}ms)`,
    );
    throw err;
  }

  const latencyMs = Math.round(performance.now() - start);
  if (!response) {
    requestLog.info(
      { method, path, latencyMs },
      `${method} ${path} -> ws-upgrade (${latencyMs}ms)`,
    );
    return response;
  }

  const { status } = response;
  if (status < 400 && versioned && match && "route" in match) {
    const { logging, operationId } = match.route;
    const limit = logging?.silenceSuccessAfter;
    if (limit !== undefined && limit > 0) {
      const count = loggedSuccesses.get(operationId) ?? 0;
      if (count >= limit) {
        return response;
      }
      loggedSuccesses.set(operationId, count + 1);
    }
  }

  const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
  requestLog[level](
    {
      method,
      path,
      status,
      latencyMs,
      interfaceId: req.headers.get("x-cadet-interface-id") ?? "unknown",
      contentType: req.headers.get("content-type") ?? "unknown",
      userAgent: req.headers.get("user-agent") ?? "unknown",
    },
    `${method} ${path} -> ${status} (${latencyMs}ms)`,
  );
  return response;

  async function run(): Promise<Response> {
    if (
      !versioned ||
      !isDbMigrationGateBypassed(path.slice("/v1/".length).replace(/\/$/, ""))
    ) {
      const unavailable = dbMigrationUnavailableResponse();
      if (unavailable) {
        return unavailable;
      }
    }

    if (match && "upgrade" in match) {
      if (!server) {
        return httpError(
          "SERVICE_UNAVAILABLE",
          "WebSocket server unavailable",
          503,
        );
      }
      if (!isPrivateNetworkPeer(server, req) || !isPrivateNetworkOrigin(req)) {
        return httpError(
          "FORBIDDEN",
          `Direct ${match.upgrade.label} access disabled: only private network peers allowed`,
          403,
        );
      }
      const forwarded = buildAuthContextFromForwardedIdentity(req.headers);
      if (!forwarded.ok || forwarded.context.principalType !== "svc_gateway") {
        return httpError("UNAUTHORIZED", "Unauthorized", 401);
      }
      const data = match.upgrade.parse(url.searchParams);
      if (data instanceof Response) {
        return data;
      }
      if (!server.upgrade(req, { data })) {
        return new Response("WebSocket upgrade failed", { status: 500 });
      }
      // Bun consumes the request on a successful upgrade.
      return undefined!;
    }

    // Only the canonical versioned path can skip forwarded identity checks.
    const isPublic = match?.route.isPublic && versioned && !path.endsWith("/");
    const auth = isPublic ? null : authenticateRequest(req);
    if (auth && !auth.ok) {
      return auth.response;
    }
    if (!match) {
      return httpError("NOT_FOUND", "Not found", 404);
    }
    const { route, captures } = match;
    const authContext = auth?.context;
    if (!authContext && (route.policy || route.requireGuardian)) {
      return httpError("UNAUTHORIZED", "Missing identity headers", 401);
    }
    if (authContext) {
      const trustDenied = await enforceTrustClass(
        route.endpoint,
        route.policy,
        authContext,
      );
      if (trustDenied) {
        return trustDenied;
      }
    }
    const pathParams: Record<string, string> = {};
    try {
      for (const [key, value] of Object.entries(captures)) {
        pathParams[key] = decodeURIComponent(value);
      }
    } catch {
      return httpError(
        "BAD_REQUEST",
        "Malformed percent-encoding in URL path parameter",
        400,
      );
    }

    const policyDenied =
      authContext && enforcePolicy(route.endpoint, route.policy, authContext);
    if (policyDenied) {
      return policyDenied;
    }

    try {
      if (route.requireGuardian && authContext) {
        const guardianError = await requireBoundGuardian(authContext);
        if (guardianError) {
          return guardianError;
        }
      }

      const queryParams = Object.fromEntries(url.searchParams);
      let body: Record<string, unknown> | undefined;
      let rawBody: Uint8Array | undefined;
      if (
        route.method === "POST" ||
        route.method === "PUT" ||
        route.method === "PATCH" ||
        route.method === "DELETE"
      ) {
        const contentType = req.headers.get("content-type");
        if (
          route.rawRequestBody ||
          (contentType && !contentType.includes("application/json"))
        ) {
          rawBody = new Uint8Array(await req.arrayBuffer());
        } else {
          try {
            const parsed = await req.json();
            if (isObjectRecord(parsed)) {
              body = parsed;
            }
          } catch {
            // No body or invalid JSON — handler will validate
          }
        }
      }

      // Only the verified context may supply identity, including when no actor is bound.
      const headers = Object.fromEntries(req.headers);
      for (const name of IDENTITY_HEADERS) {
        delete headers[name];
      }
      if (authContext) {
        if (authContext.actorPrincipalId) {
          headers["x-cadet-actor-principal-id"] = authContext.actorPrincipalId;
        }
        headers["x-cadet-principal-type"] = authContext.principalType;
        headers["x-cadet-subject"] = authContext.subject;
      }

      const args = { pathParams, queryParams, headers };
      const result = await route.handler({
        ...args,
        body,
        rawBody,
        rawUrl: url,
        abortSignal: req.signal,
      });

      const responseHeaders =
        typeof route.responseHeaders === "function"
          ? route.responseHeaders(args)
          : route.responseHeaders;
      const status = Number(
        typeof route.responseStatus === "function"
          ? route.responseStatus(args)
          : (route.responseStatus ?? 200),
      );
      const init = { status, headers: responseHeaders };
      if (status === 204) {
        return new Response(null, init);
      }

      // RouteResponse — handler-supplied body + headers (e.g. binary
      // content with dynamic Content-Type / Content-Range).
      if (result instanceof RouteResponse) {
        return new Response(result.body, {
          status: result.status ?? status,
          headers: { ...responseHeaders, ...result.headers },
        });
      }

      if (result instanceof Uint8Array) {
        const bytes =
          result.buffer instanceof ArrayBuffer
            ? new Uint8Array(
                result.buffer,
                result.byteOffset,
                result.byteLength,
              )
            : result.slice();
        return new Response(bytes, init);
      }
      if (typeof result === "string" || result instanceof ReadableStream) {
        return new Response(result, init);
      }
      return Response.json(result, init);
    } catch (err) {
      const { endpoint } = route;
      if (err instanceof ProviderNotConfiguredError) {
        log.warn({ err, endpoint }, "No LLM provider configured");
        return httpError(
          "UNPROCESSABLE_ENTITY",
          `No API key configured for ${err.requestedProvider}. Run \`keys set ${err.requestedProvider} <key>\` or configure it from the Settings page under API Keys.`,
          422,
        );
      }
      if (err instanceof ConfigError) {
        log.warn({ err, endpoint }, "Runtime HTTP config error");
        return httpError("UNPROCESSABLE_ENTITY", err.message, 422);
      }
      const mapped = mapGatewayIpcConnectError(err);
      if (mapped instanceof RouteError) {
        return httpError(
          mapped.code,
          mapped.message,
          mapped.statusCode,
          mapped.details,
        );
      }
      log.error({ err: mapped, endpoint }, "Runtime HTTP handler error");
      const message =
        mapped instanceof Error ? mapped.message : "Internal server error";
      return httpError("INTERNAL_ERROR", message, 500);
    }
  }
}

async function enforceTrustClass(
  endpoint: string,
  policy: RoutePolicy | null,
  authContext: AuthContext,
): Promise<Response | null> {
  const principalId = authContext.actorPrincipalId;
  const admitted = await tokenMayReachRoute(
    authContext.scopeProfile,
    policy?.allowedTrustClasses,
    async () =>
      principalId
        ? (await resolveSharedPrincipalFresh(principalId)).trustClass
        : undefined,
  );
  if (admitted) {
    return null;
  }
  log.warn(
    {
      endpoint,
      scopeProfile: authContext.scopeProfile,
      actorPrincipalId: principalId,
    },
    "Route policy denied: trust class not admitted",
  );
  return httpError("NOT_FOUND", "Not found", 404);
}
