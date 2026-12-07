/**
 * Reusable HTTP request helpers for gateway-to-assistant-runtime communication.
 *
 * Provides upstream URL construction, service-token auth header injection,
 * timeout handling, and hop-by-hop header stripping. These primitives are
 * consumed by proxy-forward (control-plane proxying) and directly by
 * gateway routes that need non-proxy HTTP calls to the runtime.
 */

// ---------------------------------------------------------------------------
// Hop-by-hop header stripping
// ---------------------------------------------------------------------------

/**
 * Headers that must be removed when proxying between hops (RFC 2616 / 7230).
 * The `Connection` header value is also consulted for additional names.
 */
const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/**
 * Strip hop-by-hop headers from a `Headers` instance.
 *
 * Also removes any additional header names referenced in the `Connection`
 * header value (per RFC 7230 section 6.1). Returns a new `Headers` instance;
 * the input is not mutated.
 */
export function stripHopByHop(headers: Headers): Headers {
  const cleaned = new Headers(headers);

  const connectionValue = cleaned.get("connection");
  if (connectionValue) {
    for (const name of connectionValue.split(",")) {
      const trimmed = name.trim().toLowerCase();
      if (trimmed) {
        try {
          cleaned.delete(trimmed);
        } catch {
          // Ignore invalid header names (e.g., malformed Connection tokens)
        }
      }
    }
  }

  for (const h of HOP_BY_HOP_HEADERS) {
    cleaned.delete(h);
  }
  return cleaned;
}

// ---------------------------------------------------------------------------
// Upstream URL construction
// ---------------------------------------------------------------------------

/**
 * Build a full upstream URL by joining a base URL with a path and optional
 * query string. Strips trailing slashes from the base to avoid double-slash
 * path segments.
 */
export function buildUpstreamUrl(
  baseUrl: string,
  path: string,
  search?: string,
): string {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const qs = search ?? "";
  return `${normalizedBase}${normalizedPath}${qs}`;
}

// ---------------------------------------------------------------------------
// Auth header injection
// ---------------------------------------------------------------------------

/**
 * The identity a dial asserts to the assistant runtime.
 *
 * The daemon verifies no tokens — it resolves the caller from these
 * forwarded headers, so the gateway (the only remote ingress) sets them
 * from claims it verified itself, and never passes a caller's own
 * identity headers through.
 */
export type ForwardedIdentity = {
  /** The verified token's `sub` (or the service subject). */
  subject: string;
  /** The principal type the subject parses to. */
  principalType: string;
  /** The scope profile the verified token carried. */
  scopeProfile: string;
};

/** The gateway's own service identity for runtime dials. */
export const GATEWAY_SERVICE_IDENTITY: ForwardedIdentity = {
  subject: "svc:gateway:self",
  principalType: "svc_gateway",
  scopeProfile: "gateway_service_v1",
};

/** The gateway's identity for webhook-ingress dials. */
export const GATEWAY_INGRESS_IDENTITY: ForwardedIdentity = {
  subject: "svc:gateway:self",
  principalType: "svc_gateway",
  scopeProfile: "gateway_ingress_v1",
};

/**
 * The `x-cadet-*` headers a forwarded identity travels in. Defaults to the
 * gateway's service identity — the common case for runtime dials; pass an
 * explicit identity for the rare ingress assertion.
 */
export function forwardedIdentityHeaders(
  identity: ForwardedIdentity = GATEWAY_SERVICE_IDENTITY,
): Record<string, string> {
  return {
    "x-cadet-subject": identity.subject,
    "x-cadet-principal-type": identity.principalType,
    "x-cadet-scope-profile": identity.scopeProfile,
  };
}

/**
 * Prepare request headers for an upstream call to the assistant runtime.
 *
 * - Strips hop-by-hop headers from the source
 * - Removes the incoming `host` and `authorization` headers — the daemon
 *   resolves identity from the forwarded `x-cadet-*` headers, never from
 *   a bearer, and a caller-supplied identity header must never survive
 * - Injects the forwarded identity headers
 */
export function prepareUpstreamHeaders(
  source: Headers,
  identity: ForwardedIdentity,
): Headers {
  const cleaned = stripHopByHop(source);
  cleaned.delete("host");
  cleaned.delete("authorization");
  cleaned.delete("x-cadet-subject");
  cleaned.delete("x-cadet-principal-type");
  cleaned.delete("x-cadet-scope-profile");
  for (const [name, value] of Object.entries(
    forwardedIdentityHeaders(identity),
  )) {
    cleaned.set(name, value);
  }
  return cleaned;
}

// ---------------------------------------------------------------------------
// Timeout helpers
// ---------------------------------------------------------------------------

/**
 * Status recorded when the client closed the request before the upstream
 * answered (nginx's 499). The client is gone, so nothing reads the response;
 * the status keeps such requests apart from upstream failures (502/504).
 */
export const CLIENT_CLOSED_REQUEST_STATUS = 499;

/**
 * Create an AbortController with a timeout. Returns both the controller and
 * a cleanup function that clears the timer. The timeout fires a
 * `DOMException` with name `"TimeoutError"` to match `AbortSignal.timeout()`
 * semantics.
 *
 * With a `parentSignal` (a proxied request's `req.signal`), the controller
 * also aborts when the parent does, with the parent's reason, so a client
 * that goes away stops the upstream request too. That link outlives
 * `clear()`, which stops only the timer: a client leaving mid-stream still
 * cancels the upstream body.
 */
export function createTimeoutController(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): {
  controller: AbortController;
  clear: () => void;
} {
  const controller = new AbortController();
  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason);
  } else {
    parentSignal?.addEventListener(
      "abort",
      () => controller.abort(parentSignal.reason),
      { once: true },
    );
  }
  const id = setTimeout(() => {
    controller.abort(
      new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      ),
    );
  }, timeoutMs);
  return {
    controller,
    clear: () => clearTimeout(id),
  };
}

/**
 * Returns `true` when the error represents a timeout abort (DOMException
 * with name "TimeoutError").
 */
export function isTimeoutError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "TimeoutError";
}

/**
 * Returns `true` when the error represents a connection-level failure
 * (anything that is not a timeout). This covers DNS resolution failures,
 * TCP connect errors, TLS handshake failures, etc.
 */
export function isConnectionError(err: unknown): boolean {
  return err instanceof Error && !isTimeoutError(err);
}
