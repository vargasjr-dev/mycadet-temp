import { z } from "zod";

/**
 * WhatsApp Business Cloud API client for direct outbound messaging.
 *
 * Calls the Meta Cloud API directly using credentials from the secure store,
 * eliminating the gateway HTTP proxy hop. Retry logic, error classification,
 * and payload shapes mirror the gateway's whatsapp/api.ts so behavior is
 * identical.
 */
import { credentialKey } from "../../../security/credential-key.js";
import { getSecureKeyAsync } from "../../../security/secure-keys.js";
import { getLogger } from "../../../util/logger.js";
import { retryableCall } from "../retry-policy.js";

const log = getLogger("whatsapp-api");

// Meta Cloud API v20 endpoint template
const WHATSAPP_API_BASE = "https://graph.facebook.com/v20.0";

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_INITIAL_BACKOFF_MS = 1000;
const DEFAULT_TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

class WhatsAppNonRetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WhatsAppNonRetryableError";
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function isAuthError(status: number): boolean {
  return status === 401 || status === 403;
}

function whatsappCall<T>(
  operation: string,
  schema: z.ZodType<T>,
  doFetch: () => Promise<Response>,
): Promise<T> {
  return retryableCall<T>({
    provider: "WhatsApp",
    operation,
    maxRetries: DEFAULT_MAX_RETRIES,
    initialBackoffMs: DEFAULT_INITIAL_BACKOFF_MS,
    log,
    doFetch,
    detailFrom: (body) => {
      try {
        return z
          .looseObject({
            error: z
              .looseObject({
                message: z.string().optional(),
                type: z.string().optional(),
                code: z.number().optional(),
                fbtrace_id: z.string().optional(),
              })
              .optional(),
          })
          .parse(JSON.parse(body)).error?.message;
      } catch {
        return undefined;
      }
    },
    // An auth failure is the operator's to fix, not a delivery fault, so it
    // surfaces as a plain Error rather than the channel's retryable type.
    nonRetryableError: ({ status, message }) =>
      isAuthError(status)
        ? new Error(message)
        : new WhatsAppNonRetryableError(message),
    decode: (body) => schema.parse(JSON.parse(body)),
  });
}

// ---------------------------------------------------------------------------
// Credential resolution
// ---------------------------------------------------------------------------

async function resolveCredentials(): Promise<{
  phoneNumberId: string;
  accessToken: string;
}> {
  const phoneNumberId = await getSecureKeyAsync(
    credentialKey("whatsapp", "phone_number_id"),
  );
  const accessToken = await getSecureKeyAsync(
    credentialKey("whatsapp", "access_token"),
  );
  if (!phoneNumberId || !accessToken) {
    throw new Error("WhatsApp credentials not configured");
  }
  return { phoneNumberId, accessToken };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const sendMessageResult = z.looseObject({
  messaging_product: z.string(),
  contacts: z.array(z.looseObject({ input: z.string(), wa_id: z.string() })),
  messages: z.array(z.looseObject({ id: z.string() })),
});
export type WhatsAppSendMessageResult = z.infer<typeof sendMessageResult>;

export async function sendWhatsAppTextMessage(
  to: string,
  text: string,
): Promise<WhatsAppSendMessageResult> {
  const { phoneNumberId, accessToken } = await resolveCredentials();

  return whatsappCall("sendMessage", sendMessageResult, () =>
    fetch(`${WHATSAPP_API_BASE}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "text",
        text: { body: text, preview_url: false },
      }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    }),
  );
}

const mediaUploadResult = z.looseObject({ id: z.string() });
export type WhatsAppMediaUploadResult = z.infer<typeof mediaUploadResult>;

export async function uploadWhatsAppMedia(
  blob: Blob,
  filename: string,
  mimeType: string,
): Promise<WhatsAppMediaUploadResult> {
  const { phoneNumberId, accessToken } = await resolveCredentials();

  return whatsappCall("uploadMedia", mediaUploadResult, () => {
    const form = new FormData();
    form.set("messaging_product", "whatsapp");
    form.set("file", blob, filename);
    form.set("type", mimeType);

    return fetch(`${WHATSAPP_API_BASE}/${phoneNumberId}/media`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      body: form,
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
  });
}

export type WhatsAppMediaType = "image" | "video" | "document";

export async function sendWhatsAppMediaMessage(
  to: string,
  mediaType: WhatsAppMediaType,
  mediaId: string,
  filename?: string,
  caption?: string,
): Promise<WhatsAppSendMessageResult> {
  const { phoneNumberId, accessToken } = await resolveCredentials();

  const mediaPayload: Record<string, unknown> = { id: mediaId };
  if (caption) {
    mediaPayload.caption = caption;
  }
  if (mediaType === "document" && filename) {
    mediaPayload.filename = filename;
  }

  return whatsappCall("sendMediaMessage", sendMessageResult, () =>
    fetch(`${WHATSAPP_API_BASE}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: mediaType,
        [mediaType]: mediaPayload,
      }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    }),
  );
}

export async function sendWhatsAppInteractiveMessage(
  to: string,
  bodyText: string,
  buttons: Array<{ id: string; title: string }>,
): Promise<WhatsAppSendMessageResult> {
  const { phoneNumberId, accessToken } = await resolveCredentials();

  return whatsappCall("sendInteractiveMessage", sendMessageResult, () =>
    fetch(`${WHATSAPP_API_BASE}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "interactive",
        interactive: {
          type: "button",
          body: { text: bodyText },
          action: {
            buttons: buttons.map((b) => ({
              type: "reply",
              reply: { id: b.id, title: b.title },
            })),
          },
        },
      }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    }),
  );
}
