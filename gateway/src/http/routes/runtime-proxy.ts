import {
  buildUpstreamUrl,
  GATEWAY_SERVICE_IDENTITY,
  prepareUpstreamHeaders,
  CLIENT_CLOSED_REQUEST_STATUS,
  createTimeoutController,
  isTimeoutError,
  stripHopByHop,
  type ForwardedIdentity,
} from "@mycadet/assistant-client";

import {
  validateEdgeToken,
  forwardedIdentityFromClaims,
} from "../../auth/token-exchange.js";
import { admitActorToken } from "../../auth/actor-token-revocation.js";
import type { TokenClaims } from "../../auth/types.js";
import { getConfig } from "../../config.js";
import { fetchImpl } from "../../fetch.js";
import { getLogger } from "../../logger.js";
import { isLoopbackAddress } from "../../util/is-loopback-address.js";
import {
  extractBearerToken,
  hasAuthorizationHeader,
} from "../middleware/auth.js";
import { tryIpcProxy } from "./ipc-runtime-proxy.js";
import { rewriteOAuthProxyUpstreamPath } from "./oauth-proxy-path.js";
import type { RouteDefinition } from "./types.js";

const log = getLogger("runtime-proxy");

/**
 * Webhook paths are handled exclusively by the gateway's own route handlers
 * and must never be forwarded to the runtime. This prevents external webhook
 * traffic from bypassing gateway-level validation (signature checks, rate
 * limiting, etc.).
 */
const WEBHOOK_PATH_RE = /^\/webhooks\//;

/**
 * The identity a request the gateway did not have to authenticate carries
 * upstream.
 *
 * An OAuth passthrough grant stands for itself: the daemon's passthrough route
 * authorizes on the grant's own subject and `oauth.proxy` scope, and a service
 * identity names neither, so a minted proxy URL would answer 403 wherever the
 * gateway runs without client-facing auth. Every other caller, including one
 * presenting no bearer at all, gets the gateway's service identity.
 */
function unauthenticatedForwardedIdentity(
  authHeader: string | null,
): ForwardedIdentity {
  const grant = presentedProxyGrant(authHeader);
  if (!grant) {
    return GATEWAY_SERVICE_IDENTITY;
  }
  return forwardedIdentityFromClaims(grant, grant.scope_profile);
}

/**
 * Claims of an OAuth passthrough grant presented as a bearer, or null.
 *
 * The token faces the same validation as one on the authenticated branch:
 * signature, audience, expiry, and policy epoch through
 * {@link validateEdgeToken}, then revocation admission. Turning client-facing
 * auth off is what makes a bearer optional, never what makes an invalid one
 * trusted.
 *
 * The `oauth_proxy_v1` profile is the gate. It carries the single
 * `oauth.proxy` scope, so a grant that stands for its caller here opens one
 * daemon route and holds strictly less than the service token it displaces.
 */
function presentedProxyGrant(authHeader: string | null): TokenClaims | null {
  if (!authHeader?.toLowerCase().startsWith("bearer ")) {
    return null;
  }
  const token = authHeader.slice(7);
  const result = validateEdgeToken(token);
  if (!result.ok || result.claims.scope_profile !== "oauth_proxy_v1") {
    return null;
  }
  if (!admitActorToken(token, result.claims).admitted) {
    return null;
  }
  return result.claims;
}

/**
 * Point a grant-authenticated request at the daemon passthrough when the
 * caller used a host-absolute provider path (`/upload/gmail/...`, `/v1/charges`).
 * Webhook paths stay blocked on the original pathname, so this runs after
 * that check.
 */
function withOAuthProxyGrantPath(req: Request): Request {
  const grant = presentedProxyGrant(req.headers.get("authorization"));
  if (!grant) {
    return req;
  }
  const url = new URL(req.url);
  const rewritten = rewriteOAuthProxyUpstreamPath(url.pathname, grant.sub);
  if (rewritten === url.pathname) {
    return req;
  }
  url.pathname = rewritten;
  return new Request(url, req);
}

export async function handleRuntimeProxy(
  req: Request,
  clientIp?: string,
): Promise<Response> {
  const config = getConfig();
  {
    const start = performance.now();
    const url = new URL(req.url);

    // Block forwarding of /webhooks/* paths — these are gateway-only.
    if (WEBHOOK_PATH_RE.test(url.pathname)) {
      log.warn(
        { method: req.method, path: url.pathname },
        "Blocked runtime proxy forwarding of webhook path",
      );
      return Response.json(
        { error: "Not found", source: "gateway" },
        { status: 404 },
      );
    }

    req = withOAuthProxyGrantPath(req);
    url.pathname = new URL(req.url).pathname;

    // IPC fast-path: when the client sends X-Cadet-Proxy-Server: ipc and
    // the route is in the schema cache, serve via IPC instead of HTTP.
    // Auth is handled inside tryIpcProxy — it replicates the same JWT
    // validation as the HTTP path below.
    const ipcResponse = await tryIpcProxy(req, config);
    if (ipcResponse) return ipcResponse;

    // Validate the edge JWT (aud=cadet-gateway) when auth is required.
    // On success, mint an exchange token (aud=cadet-daemon) for the runtime.
    // When auth is not required (or OPTIONS), mint a service token instead —
    // the gateway always authenticates itself to the daemon regardless of the
    // client-facing auth setting.
    //
    let forwardedIdentity: ForwardedIdentity;
    const authHeader = req.headers.get("authorization");

    if (config.runtimeProxyRequireAuth && req.method !== "OPTIONS") {
      // Cookie custody: a served-gateway browser holds no token in JS — its
      // credential is the cadet_web_access cookie, and the edge middleware
      // accepts it as the bearer's fallback (extractBearerToken). The proxy
      // runs the same extraction: a bearer header still wins, the cookie
      // stands in when the header is absent, and a malformed header is still
      // a reject. Without the fallback every assistant-scoped route the
      // catch-all serves 401s for the served web, forever (a fresh pairing
      // cookie included).
      const edgeJwt = extractBearerToken(req);
      if (!edgeJwt) {
        log.warn(
          { method: req.method, path: url.pathname },
          hasAuthorizationHeader(req)
            ? "Runtime proxy auth rejected: malformed Authorization header"
            : "Runtime proxy auth rejected: no Authorization header or access cookie",
        );
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const result = validateEdgeToken(edgeJwt);
      if (!result.ok) {
        log.warn(
          { method: req.method, path: url.pathname, reason: result.reason },
          "Runtime proxy auth rejected: edge token validation failed",
        );
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      if (!admitActorToken(edgeJwt, result.claims).admitted) {
        log.warn(
          { method: req.method, path: url.pathname },
          "Runtime proxy auth rejected: actor token revoked",
        );
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      forwardedIdentity = forwardedIdentityFromClaims(
        result.claims,
        result.claims.scope_profile,
      );
    } else {
      forwardedIdentity = unauthenticatedForwardedIdentity(authHeader);
    }

    // The daemon uses flat /v1/... paths. Rewrite any legacy
    // /v1/assistants/:assistantId/... requests from clients to flat paths.
    let upstreamPath = url.pathname;
    const assistantScopedMatch = url.pathname.match(
      /^\/v1\/assistants\/[^/]+\/(.+)$/,
    );
    if (assistantScopedMatch) {
      upstreamPath = `/v1/${assistantScopedMatch[1]}`;
    }

    const upstream = buildUpstreamUrl(
      config.assistantRuntimeBaseUrl,
      upstreamPath,
      url.search,
    );

    const reqHeaders = prepareUpstreamHeaders(
      new Headers(req.headers),
      forwardedIdentity,
    );

    // Inject the real client IP so the runtime can rate-limit per-user,
    // overwriting any client-supplied value to prevent spoofing.
    // Strip the header for loopback peers: the runtime rejects any request
    // with x-forwarded-for in bare-metal mode, and forwarding 127.0.0.1
    // conveys no useful information.
    if (clientIp && !isLoopbackAddress(clientIp)) {
      reqHeaders.set("x-forwarded-for", clientIp);
    } else {
      reqHeaders.delete("x-forwarded-for");
    }

    // Use a manual AbortController so the timeout only covers the connection
    // phase (waiting for response headers). Once headers arrive, the timeout is
    // cleared so streaming responses (SSE, chunked) can run indefinitely.
    const { controller, clear } = createTimeoutController(
      config.runtimeTimeoutMs,
      req.signal,
    );

    // Buffer the request body instead of streaming req.body to avoid
    // Content-Length mismatches when Bun re-sends a ReadableStream, which
    // can cause the upstream to reject the request with a bare 400.
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const bodyBuffer = hasBody ? await req.arrayBuffer() : null;
    if (bodyBuffer !== null) {
      reqHeaders.set("content-length", String(bodyBuffer.byteLength));
    }

    let response: Response;
    try {
      response = await fetchImpl(upstream, {
        method: req.method,
        headers: reqHeaders,
        body: bodyBuffer,
        signal: controller.signal,
      });
      clear();
    } catch (err) {
      clear();
      const duration = Math.round(performance.now() - start);
      // A client that went away cancelled the upstream request; that is not
      // an upstream failure, so it is logged at info and kept out of 502.
      if (req.signal.aborted) {
        log.info(
          { method: req.method, path: url.pathname, duration },
          "Client closed request before the upstream responded",
        );
        return new Response(null, { status: CLIENT_CLOSED_REQUEST_STATUS });
      }
      if (isTimeoutError(err)) {
        log.error(
          {
            method: req.method,
            path: url.pathname,
            duration,
            timeoutMs: config.runtimeTimeoutMs,
          },
          "Upstream request timed out",
        );
        return Response.json({ error: "Gateway Timeout" }, { status: 504 });
      }
      log.error(
        { err, method: req.method, path: url.pathname, duration },
        "Upstream connection failed",
      );
      return Response.json({ error: "Bad Gateway" }, { status: 502 });
    }

    const resHeaders = stripHopByHop(new Headers(response.headers));
    const duration = Math.round(performance.now() - start);

    if (response.status >= 400) {
      // Buffer the bytes rather than decoding to text: an error body that is
      // not valid UTF-8, such as one the OAuth passthrough carries verbatim
      // from a provider, has to reach the client unchanged. Only the byte
      // count is logged: bodies here are written by the daemon or by a third
      // party, carry other people's data, and the log serializers redact only
      // `err`/`req`/`res`.
      const bodyBytes = new Uint8Array(await response.arrayBuffer());
      // Both headers describe a framing this hop redoes around the buffer,
      // except on a HEAD: there they describe the entity upstream is
      // reporting on, which is the whole of what a HEAD answers, and the
      // empty buffer is not that entity.
      const head = req.method === "HEAD";
      if (!head) {
        resHeaders.set("content-length", String(bodyBytes.byteLength));
        resHeaders.delete("content-encoding");
      }
      const level = response.status >= 500 ? "error" : "warn";
      log[level](
        {
          method: req.method,
          path: url.pathname,
          status: response.status,
          duration,
          bodyBytes: bodyBytes.byteLength,
        },
        "Upstream returned error",
      );
      return new Response(head ? null : bodyBytes, {
        status: response.status,
        headers: resHeaders,
      });
    }

    log.info(
      {
        method: req.method,
        path: url.pathname,
        status: response.status,
        duration,
      },
      "Proxy request completed",
    );

    return new Response(response.body, {
      status: response.status,
      headers: resHeaders,
    });
  }
}

export const ROUTES: RouteDefinition[] = [
  {
    // Runtime proxy catch-all — must be LAST so specific routes win first.
    // No method: every verb falls through here (daemon traffic is mostly
    // POST — sends, steering, deletes — and this row is their only route).
    path: /^\//,
    auth: "track-failures",
    handler: (req, _params, getClientIp) =>
      handleRuntimeProxy(req, getClientIp()),
  },
];
