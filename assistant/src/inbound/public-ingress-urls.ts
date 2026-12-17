/**
 * Centralized URL builders for all public-facing ingress endpoints.
 * The workspace config supplies the public URL for both the Assistant and gateway.
 */

import {
  buildMcpOAuthCallbackUrl,
  buildMcpOAuthClientMetadataUrl,
} from "@mycadet/service-contracts/mcp-oauth";
import {
  buildTwilioMediaStreamUrl,
  buildTwilioStatusWebhookUrl,
  buildTwilioVoiceWebhookUrl,
  normalizePublicBaseUrl,
} from "@mycadet/service-contracts/twilio-ingress";

export interface IngressConfig {
  ingress?: {
    enabled?: boolean;
    publicBaseUrl?: string;
  };
}

/**
 * True when the user has explicitly switched public ingress off.
 *
 * An explicit opt-out is a decision not to accept inbound webhooks at all, so
 * it must not be silently routed around via cloud callbacks. An *absent*
 * ingress config is merely "not set up yet" and is eligible for the cloud
 * fallback, so only a literal `false` counts here.
 *
 * Every consumer that offers a cloud-callback fallback has to consult this
 * before falling back, which is why it lives here rather than in each caller.
 */
export function isPublicIngressDisabled(config: IngressConfig): boolean {
  return config.ingress?.enabled === false;
}

/**
 * Thrown when a URL builder is asked for a URL while ingress is opted out.
 *
 * Distinct from the "no URL configured" error so callers with a
 * platform-callback fallback can tell the two apart: "not set up yet" is
 * eligible for the fallback, an explicit opt-out is not. Matching on the
 * message text would break the moment the copy is reworded.
 */
export class PublicIngressDisabledError extends Error {
  constructor() {
    super(
      "Public ingress is disabled. Ask the assistant to enable it, or update it from the Settings page.",
    );
    this.name = "PublicIngressDisabledError";
  }
}

function assertPublicIngressEnabled(config: IngressConfig): void {
  if (isPublicIngressDisabled(config)) {
    throw new PublicIngressDisabledError();
  }
}

/**
 * When `ingress.enabled` is explicitly `false`, the public ingress is
 * considered disabled regardless of whether a URL is configured. This
 * allows the user to toggle ingress off without clearing the URL value.
 *
 * Throws if the URL is missing or if ingress is disabled.
 */
export function getPublicBaseUrl(config: IngressConfig): string {
  assertPublicIngressEnabled(config);

  const ingressValue = config.ingress?.publicBaseUrl;
  const normalizedIngressValue = normalizePublicBaseUrl(ingressValue);
  if (normalizedIngressValue) {
    return normalizedIngressValue;
  }

  throw new Error(
    "No public base URL configured. Set ingress.publicBaseUrl in config.",
  );
}

/**
 * Resolve the public ingress base URL, or `undefined` when none is configured
 * or ingress is explicitly disabled.
 */
export function tryGetPublicBaseUrl(config: IngressConfig): string | undefined {
  try {
    return getPublicBaseUrl(config);
  } catch {
    return undefined;
  }
}

/**
 * Build the Twilio voice webhook URL.
 *
 * When `callSessionId` is provided (outbound calls), it is included as a
 * query parameter so the gateway can correlate the webhook to an existing
 * session. When omitted (phone-number-level webhook configuration for
 * inbound calls), the URL is returned without the query parameter — the
 * gateway will create a new session for inbound calls.
 */
export function getTwilioVoiceWebhookUrl(
  config: IngressConfig,
  callSessionId?: string,
): string {
  return buildTwilioVoiceWebhookUrl(getPublicBaseUrl(config), callSessionId);
}

/**
 * Build the Twilio status callback URL.
 */
export function getTwilioStatusCallbackUrl(config: IngressConfig): string {
  return buildTwilioStatusWebhookUrl(getPublicBaseUrl(config));
}

/**
 * Build the Twilio media-stream WebSocket URL.
 * Used for the `<Stream>` TwiML path when the STT provider requires
 * custom server-side transcription (e.g. OpenAI Whisper).
 * Converts http:// → ws:// and https:// → wss://.
 */
export function getTwilioMediaStreamUrl(config: IngressConfig): string {
  return buildTwilioMediaStreamUrl(getPublicBaseUrl(config));
}

/**
 * Build the OAuth callback URL.
 */
export function getOAuthCallbackUrl(config: IngressConfig): string {
  return buildMcpOAuthCallbackUrl(getPublicBaseUrl(config));
}

/**
 * Build the public Client ID Metadata Document URL for MCP OAuth.
 */
export function getMcpOAuthClientMetadataUrl(config: IngressConfig): string {
  return buildMcpOAuthClientMetadataUrl(getPublicBaseUrl(config));
}

/**
 * Build the Telegram webhook URL.
 */
export function getTelegramWebhookUrl(config: IngressConfig): string {
  const base = getPublicBaseUrl(config);
  return `${base}/webhooks/telegram`;
}
