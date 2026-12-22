import { tunnelHostForCloudHost } from "@mycadet/service-contracts/ingress";
import { InjectedConfigSchema } from "@/lib/injected-config";

/**
 * Production tunnel host (no scheme). Fallback when neither the
 * `VITE_TUNNEL_HOST` override nor the cloud-host derivation applies.
 */
const DEFAULT_TUNNEL_HOST = "tunnel.mycadet.ai";

const LIVE_VOICE_ROUTE = "/v1/live-voice";

export class TunnelWsTokenError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "TunnelWsTokenError";
    this.status = status;
  }
}

export class GatewayWsIngressError extends Error {
  constructor(ingressUrl: string) {
    super(`Gateway WebSocket ingress "${ingressUrl}" can't carry an upgrade.`);
    this.name = "GatewayWsIngressError";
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

export interface BuildGatewayWsUrlArgs {
  assistantId: string;
  ingressUrl: string;
  /** Gateway route to open, e.g. `/v1/live-voice` or `/v1/stt/stream`. */
  routePath: string;
  /**
   * The connection slot's token when present: a browser socket can't set the
   * Authorization header (the gateway's other credential shape), so the query
   * param is its only credential transport. Local planes ride host-side auth
   * and pass none.
   */
  token?: string;
  /** Extra query params to append after `token` (e.g. `conversationId`). */
  params?: Record<string, string>;
}

export function buildGatewayWsUrl({
  assistantId,
  ingressUrl,
  routePath,
  token,
  params,
}: BuildGatewayWsUrlArgs): string {
  const ingress = new URL(ingressUrl);
  if (ingress.protocol !== "http:" && ingress.protocol !== "https:") {
    throw new GatewayWsIngressError(ingressUrl);
  }
  ingress.protocol = ingress.protocol === "http:" ? "ws:" : "wss:";
  const prefix = ingress.pathname.replace(/\/+$/, "");
  ingress.pathname = `${prefix}/v1/assistants/${encodeURIComponent(assistantId)}${routePath.replace(/^\/v1/, "")}`;
  ingress.search = "";
  ingress.hash = "";
  if (token) {
    ingress.searchParams.set("token", token);
  }
  for (const [key, value] of Object.entries(params ?? {})) {
    ingress.searchParams.set(key, value);
  }
  return ingress.toString();
}

export interface ResolveGatewayWsUrlArgs {
  assistantId: string;
  /** Gateway route to open, e.g. `/v1/live-voice`. */
  routePath: string;
  /** Extra query params to append after `token`. */
  params?: Record<string, string>;
}

/**
 * Resolve the tunnel URL for gateway streams served through Cloud.
 */
export async function resolveGatewayWsUrl({
  assistantId,
  routePath,
  params,
}: ResolveGatewayWsUrlArgs): Promise<string> {
  const { token } = await mintTunnelWsToken(assistantId);
  return buildTunnelWsUrl({ assistantId, routePath, token, params });
}

export interface ResolveLiveVoiceWsUrlArgs {
  assistantId: string;
  /** Optional conversation to attach the live-voice session to. */
  conversationId?: string;
}

/**
 * Resolve the live-voice WebSocket URL for the current assistant. Thin wrapper
 * over {@link resolveGatewayWsUrl} for the `/v1/live-voice` route.
 */
export async function resolveLiveVoiceWsUrl({
  assistantId,
  conversationId,
}: ResolveLiveVoiceWsUrlArgs): Promise<string> {
  const params = conversationId ? { conversationId } : undefined;
  const config = InjectedConfigSchema.safeParse(
    globalThis.window?.__CADET_CONFIG__,
  );
  if (config.success && config.data.localVoiceGatewayUrl) {
    if (config.data.assistantId !== assistantId) {
      throw new Error(
        "The active assistant changed before Voice Mode connected.",
      );
    }
    return buildGatewayWsUrl({
      assistantId,
      ingressUrl: config.data.localVoiceGatewayUrl,
      routePath: LIVE_VOICE_ROUTE,
      params,
    });
  }
  return resolveGatewayWsUrl({
    assistantId,
    routePath: LIVE_VOICE_ROUTE,
    params,
  });
}
