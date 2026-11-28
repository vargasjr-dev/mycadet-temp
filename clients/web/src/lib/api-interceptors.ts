/**
 * Request/response interceptors for the generated HeyAPI clients.
 *
 * For daemon + gateway requests, attaches:
 *   - `X-Cadet-Client-Id` + `X-Cadet-Interface-Id` — identify the
 *     originating tab/interface to the daemon. Required by self-echo
 *     suppression: the daemon echoes the client id back on the resulting
 *     `sync_changed` so the originator's SSE subscriber can be skipped.
 *   - `Cadet-Device-Id` — the daemon's platform-path identity: the
 *     client's own device id, generated and persisted client side like
 *     every other client's.
 *
 * Import this module for its side effects in the app entrypoint
 * (`boot.tsx`) so interceptors are installed before any API call fires.
 *
 * There is no cloud client here: the web bundle dials the serving host
 * same-origin (cookies or proxy-injected credentials), and the one
 * direct-to-cloud dial (feedback) builds its own URL with
 * {@link getCloudBaseUrl}.
 *
 * Reference: https://heyapi.dev/openapi-ts/clients/fetch#interceptors
 */
import { client as daemonClient } from "@/generated/daemon/client.gen";
import { client as gatewayClient } from "@/generated/gateway/client.gen";
import { ApiError, toApiError } from "@/utils/api-errors";
import { currentLocale } from "@/i18n";
import { getClientRegistrationHeaders } from "@/lib/client-identity";
import { getDeviceId } from "@/runtime/device-id";

/**
 * Builds a request interceptor for a HeyAPI client. Every remaining
 * generated client targets the self-hosted daemon (directly or through
 * the gateway ingress), so all assistant sub-resource paths ride the
 * same stamping.
 */
function createRequestInterceptor() {
  const route = async (request: Request): Promise<Request> => {
    const newRequest = new Request(request);

    assertScopedAssistantsPath(newRequest.url);

    // Per-tab client identity — sent on *every* request (GET included)
    // so SSE-via-fetch readers and short-lived mutations carry the same
    // id.
    for (const [name, value] of Object.entries(
      getClientRegistrationHeaders(),
    )) {
      newRequest.headers.set(name, value);
    }

    newRequest.headers.set("Accept-Language", currentLocale());

    const deviceId = getDeviceId();
    if (deviceId) {
      newRequest.headers.set("Cadet-Device-Id", deviceId);
    }

    return newRequest;
  };

  return async (request: Request): Promise<Request> => {
    return route(request);
  };
}

/**
 * The scoped surfaces' transport contract: every `/v1/assistants/*` dial
 * names an assistant id in the first path segment. The generated SDKs
 * have no collection-level `/v1/assistants/<keyword>` routes — but a
 * caller that passes an empty `assistant_id` path param makes HeyAPI's
 * URL builder drop the segment, collapsing a scoped template
 * (`/v1/assistants/{assistant_id}/config`) into the collection shape
 * (`/v1/assistants/config`), which no surface serves and none should:
 * the only unscoped dial is `GET /v1/assistant` (resolution).
 *
 * Reject such dials at the transport — the request never leaves the tab,
 * and the failure is loud (a thrown {@link ApiError} instead of a quiet
 * 404 through the proxy). The denylist is every first subresource segment
 * the generated SDKs can produce; the test next to this module re-derives
 * it from the sdk.gen files and fails when the two drift apart.
 */
export const ASSISTANT_SUBRESOURCE_SEGMENTS: ReadonlySet<string> = new Set([
  "activation",
  "apps",
  "attachments",
  "audio",
  "audit",
  "auth",
  "avatar",
  "background-tools",
  "bookmarks",
  "brain-graph",
  "brain-graph-ui",
  "browser",
  "cache",
  "calls",
  "channel-admission-policy",
  "channel-ingress",
  "channel-permission-overrides",
  "channel-verification-sessions",
  "channels",
  "cloud",
  "composer",
  "composer-settings",
  "config",
  "confirm",
  "consolidation",
  "contact",
  "contact-channels",
  "contacts",
  "content-source",
  "conversations",
  "credential-requests",
  "credentials",
  "debug",
  "defer",
  "desktop",
  "dictation",
  "disk-pressure",
  "documents",
  "domain",
  "domains",
  "email",
  "events",
  "export",
  "filing",
  "gateway",
  "groups",
  "guardian",
  "guardian-actions",
  "handle",
  "handle-available",
  "health",
  "healthz",
  "heartbeat",
  "home",
  "identity",
  "image-generation",
  "inference",
  "integrations",
  "lifecycle",
  "live-voice",
  "llm-request-logs",
  "logs",
  "memory",
  "memory-graph",
  "memory-graph-node",
  "memory-items",
  "memory-nodes",
  "messages",
  "model",
  "monitoring",
  "notification-intent-result",
  "notifications",
  "oauth",
  "pages",
  "pending-interactions",
  "permissions",
  "plugins",
  "ps",
  "question-response",
  "recordings",
  "resolve",
  "resource-pressure",
  "retrospective",
  "routes",
  "schedules",
  "search",
  "secret",
  "secrets",
  "sequences",
  "settings",
  "skills",
  "slack",
  "sounds",
  "stt",
  "subagents",
  "suggestion",
  "surface-actions",
  "surfaces",
  "terminal",
  "thresholds",
  "tools",
  "transfers",
  "trust-rules",
  "tts",
  "ui",
  "upgrade-policy",
  "usage",
  "user",
  "user-routes",
  "watchers",
  "webhooks",
  "workflows",
  "workspace",
  "workspace-files",
  // The generic path proxy (/v1/assistants/{id}/x/{path}).
  "x",
]);

export function assertScopedAssistantsPath(url: string): void {
  const pathname = new URL(url).pathname;
  const match = /^\/v1\/assistants\/([^/]+)/.exec(pathname);
  if (!match) {
    return;
  }
  const firstSegment = decodeURIComponent(match[1]);
  if (ASSISTANT_SUBRESOURCE_SEGMENTS.has(firstSegment)) {
    throw new ApiError(
      400,
      `assistant dial refused: /v1/assistants/${firstSegment} is a collapsed scoped path — the caller passed an empty assistant_id (collection-level dials are structurally impossible by contract; only /assistant resolution and /assistants/{id}/* are served)`,
    );
  }
}

/** Shared by the daemon and gateway clients. */
export const daemonRequestInterceptor = createRequestInterceptor();

const gatewayRequestInterceptor = createRequestInterceptor();

/**
 * Normalizes HeyAPI's raw thrown errors into {@link ApiError} instances
 * for `throwOnError: true` calls only.
 *
 * HeyAPI's fetch client throws the parsed JSON response body (a plain
 * object) on non-OK responses. Downstream consumers like
 * {@link shouldRetryDaemonError} match on `error instanceof ApiError`
 * to decide whether to retry transient HTTP errors (503, 502, 401).
 * Without this interceptor, those checks always fail and retries never
 * fire.
 *
 * Only applies when the caller set `throwOnError: true` (generated
 * query factories). Callers using `throwOnError: false` inspect the
 * raw error body for machine-readable fields (e.g. `error: "secret_blocked"`
 * from `postChatMessage`) — wrapping those into `ApiError` would discard
 * the structured payload.
 *
 * Reference: https://heyapi.dev/openapi-ts/clients/fetch#interceptors
 */
export function daemonErrorInterceptor(
  error: unknown,
  response: Response | undefined,
  _request: Request | undefined,
  options: { throwOnError?: boolean },
): unknown {
  if (!options.throwOnError) {
    return error;
  }
  if (error instanceof ApiError) {
    return error;
  }
  if (!response || response.ok) {
    return error;
  }
  return toApiError(error, response);
}

// Register the post-resume counting window here, alongside the interceptors
// that feed it. `main.tsx` imports this module for its side effects before
// React renders, so the counter's `app.resume` handler lands ahead of every
// subscriber the React tree adds and the requests they fire synchronously on
// resume are counted. See the function's docstring for why a React effect
// cannot give that guarantee.

daemonClient.interceptors.request.use(daemonRequestInterceptor);
daemonClient.interceptors.error.use(daemonErrorInterceptor);

// Gateway client uses the same routing as daemon: all gateway endpoints
// are proxied through the same self-hosted ingress / platform gateway path.
// Gateway-only responses do not prove daemon readiness.
gatewayClient.interceptors.request.use(gatewayRequestInterceptor);
gatewayClient.interceptors.error.use(daemonErrorInterceptor);

// Force JSON body parsing for both generated clients. The default
// `parseAs: 'auto'` infers the parsing strategy from the Content-Type
// response header. When the header is absent (observed on iOS WKWebView
// under concurrent fetch load), the client falls back to `'stream'`
// mode and returns `response.body` (a ReadableStream or null) as
// `data` — producing the "body=null" errors reported in LUM-2371.
//
// Every endpoint in these OpenAPI specs returns JSON; non-JSON call
// sites (blob downloads) explicitly override `parseAs` per-request.
//
// Reference: https://heyapi.dev/openapi-ts/clients/fetch#parser
for (const apiClient of [daemonClient, gatewayClient]) {
  apiClient.setConfig({ parseAs: "json" });
}
