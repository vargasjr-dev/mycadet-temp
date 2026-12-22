import { tunnelHostForCloudHost } from "@mycadet/service-contracts/ingress";

/**
 * Production tunnel host (no scheme). Fallback when neither the
 * `VITE_TUNNEL_HOST` override nor the cloud-host derivation applies.
 */
const DEFAULT_TUNNEL_HOST = "tunnel.mycadet.ai";


export class TunnelWsTokenError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "TunnelWsTokenError";
    this.status = status;
  }
}

/** The mint endpoint's body, carried locally off the sdk. */
export interface TunnelWsTokenResponse {
  token: string;
  /** ISO-8601 instant the token stops working at. */
  expiresAt: string;
}

function isTunnelWsToken(value: unknown): value is TunnelWsTokenResponse {
  if (!value || typeof value !== "object") {
    return false;
  }
  const v = value as Record<string, unknown>;
  return typeof v.token === "string" && typeof v.expiresAt === "string";
}

export async function mintTunnelWsToken(
  assistantId: string,
): Promise<TunnelWsTokenResponse> {
  // Same-origin swap of the generated cloud dial - the tts voice catalog
  // is the precedent; credentials ride the cookie jar or the shell's proxy.
  // eslint-disable-next-line no-restricted-syntax -- same-origin swap of the generated cloud dial; see above
  const response = await fetch("/v1/auth/live-voice-token/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ assistantId }),
  });
  if (!response.ok) {
    throw new TunnelWsTokenError(
      response.status,
      `Tunnel WS token request failed (HTTP ${response.status})`,
    );
  }
  const data: unknown = await response.json().catch(() => null);
  if (!isTunnelWsToken(data)) {
    throw new TunnelWsTokenError(0, "Tunnel WS token response was malformed");
  }
  return data;
}

function getTunnelHost(): string {
  if (import.meta.env.VITE_TUNNEL_HOST) {
    return import.meta.env.VITE_TUNNEL_HOST;
  }
  const derived = tunnelHostForCloudHost();
  if (derived) {
    return derived;
  }
  return DEFAULT_TUNNEL_HOST;
}

/**
 * Pick the WebSocket scheme for a tunnel host. Production tunnel is TLS (`wss`),
 * but the local `vel up` tunnel is plain HTTP on a loopback port
 * (`localhost:8501`), which a `wss` dial can't reach. Detect a loopback host and
 * downgrade to `ws` so local-dev (incl. cloud assistants tunnelled through the
 * local tunnel) works without TLS. Everything else stays `wss`.
 *
 * Exported for direct unit testing (the env-driven host resolution is separate).
 */
export function getTunnelWsScheme(host: string): "ws" | "wss" {
  let hostname: string;
  try {
    ({ hostname } = new URL(`http://${host}`));
  } catch {
    return "wss";
  }
  const loopback =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1";
  return loopback ? "ws" : "wss";
}

export interface BuildTunnelWsUrlArgs {
  assistantId: string;
  /** Gateway route to open, e.g. `/v1/live-voice`. */
  routePath: string;
  /** Short-lived token from {@link mintTunnelWsToken}. */
  token: string;
  /** Extra query params to append after `token` (e.g. `conversationId`). */
  params?: Record<string, string>;
}

export function buildTunnelWsUrl({
  assistantId,
  routePath,
  token,
  params,
}: BuildTunnelWsUrlArgs): string {
  const host = getTunnelHost();
  const scheme = getTunnelWsScheme(host);
  const url = new URL(`${scheme}://${host}/${assistantId}${routePath}`);
  url.searchParams.set("token", token);
  for (const [key, value] of Object.entries(params ?? {})) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

export interface ResolveTunnelWsUrlArgs {
  assistantId: string;
  /** Gateway route to open, e.g. `/v1/live-voice`. */
  routePath: string;
  /** Extra query params to append after `token`. */
  params?: Record<string, string>;
}

/** Legacy transport for managed hosts that still require a tunnel token. */
export async function resolveTunnelWsUrl({
  assistantId,
  routePath,
  params,
}: ResolveTunnelWsUrlArgs): Promise<string> {
  const { token } = await mintTunnelWsToken(assistantId);
  return buildTunnelWsUrl({ assistantId, routePath, token, params });
}
