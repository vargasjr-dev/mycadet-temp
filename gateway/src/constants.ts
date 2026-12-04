import type { InboundChannelId } from "./channels/inbound-event.js";

export type AttachmentByteChannel = InboundChannelId;

export type AttachmentByteLimits = {
  default: number;
} & Partial<Record<AttachmentByteChannel, number>>;

// ---------------------------------------------------------------------------
// Limits — constants, not configuration
//
// Nothing feeds these through loadConfig; consumers import them directly, so
// there is no illusion of tunability.
// ---------------------------------------------------------------------------

/** Per-channel inbound attachment caps. */
export const ATTACHMENT_BYTE_LIMITS: AttachmentByteLimits = {
  telegram: 20 * 1024 * 1024, // Telegram Bot API getFile (download) limit
  slack: 100 * 1024 * 1024, // Slack standard plan
  whatsapp: 16 * 1024 * 1024, // WhatsApp Business API limit
  // Discord's attachment limit can exceed this value; the runtime's
  // MAX_UPLOAD_BYTES cap of 100 MB is the effective ceiling.
  discord: 100 * 1024 * 1024,
  email: 25 * 1024 * 1024, // Platform inbound-attachment per-file cap
  default: 100 * 1024 * 1024, // Fallback; capped by runtime MAX_UPLOAD_BYTES (100 MB)
};

export const MAX_ATTACHMENT_CONCURRENCY = 3;

export const MAX_WEBHOOK_PAYLOAD_BYTES = 1024 * 1024;

/** Fits the cloud's inbound-attachment cap (25 MB/file × 10 files), expanded by base64 (~4/3) plus body/JSON overhead. */
export const MAX_EMAIL_WEBHOOK_PAYLOAD_BYTES = 350 * 1024 * 1024;

export const RUNTIME_RETRY_INITIAL_BACKOFF_MS = 500;

export const RUNTIME_RETRY_MAX_RETRIES = 2;
