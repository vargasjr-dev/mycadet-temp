/**
 * Core domain types for the unified notification system.
 *
 * Data shapes are defined as Zod schemas — types derived via `z.infer`
 * so runtime validation and compile-time types stay in sync.
 *
 * Behavioral interfaces (ChannelAdapter) remain as TypeScript interfaces.
 */

import { ApprovalUIMetadataSchema } from "@mycadet/gateway-client";
import { z } from "zod";

import type { DeliverableChannelId } from "../channels/config.js";
import { AccessRequestPayloadSchema } from "./access-request-copy.js";
import { ToolApprovalSourceViewSchema } from "./tool-approval-source-view.js";
import { UrgencySchema } from "./urgency.js";

/**
 * Derived from the channel policy registry: only channels whose
 * deliveryEnabled flag is true are valid notification channels.
 */
export type NotificationChannel = DeliverableChannelId;

export const NotificationDeliveryStatusSchema = z.enum([
  "pending",
  "sent",
  "failed",
  "skipped",
]);
export type NotificationDeliveryStatus = z.infer<
  typeof NotificationDeliveryStatusSchema
>;

/**
 * `error_code` of a failed delivery that should be sent again: the provider
 * did not accept it, and the notification is worth sending late.
 */
export const RETRY_LATER_ERROR_CODE = "retry_later";

export const NotificationDeliveryResultSchema = z.object({
  channel: z.string(),
  destination: z.string(),
  status: NotificationDeliveryStatusSchema,
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
  sentAt: z.number().optional(),
  conversationId: z.string().optional(),
  messageId: z.string().optional(),
  conversationStrategy: z.string().optional(),
});
export type NotificationDeliveryResult = z.infer<
  typeof NotificationDeliveryResultSchema
>;

/**
 * Strongest delivery proof the emit path can report. These are receipts,
 * not intents: `client_os_posted` is reserved for a client ACK that the
 * OS banner was posted, which this return path does not observe.
 */
export const NotificationReceiptClassSchema = z.enum([
  "provider_accepted",
  "gateway_accepted",
  "client_os_posted",
  "unknown",
]);
export type NotificationReceiptClass = z.infer<
  typeof NotificationReceiptClassSchema
>;

// -- Channel adapter data shapes ----------------------------------------------

export const DeliveryResultSchema = z.object({
  success: z.boolean(),
  /** Delivery was intentionally suppressed before the provider accepted it. */
  skipped: z.boolean().optional(),
  error: z.string().optional(),
  /**
   * Set on a failure the provider certainly did not accept, so sending the
   * same notification again later cannot post it twice.
   */
  undelivered: z.boolean().optional(),
  messageId: z.string().optional(),
  /** Set only by the cloud push adapter: true when the cloud accepted
   *  at least one device push for delivery (not proof of device receipt). */
  remotePushAccepted: z.boolean().optional(),
  remotePushPlatforms: z.array(z.enum(["ios", "android"])).optional(),
});
export type DeliveryResult = z.infer<typeof DeliveryResultSchema>;

/** Resolved destination for a specific channel. */
export interface ChannelDestination {
  channel: NotificationChannel;
  endpoint?: string;
  metadata?: Record<string, unknown>;
  /** Stable binding data for channel-scoped conversation continuation. */
  bindingContext?: DestinationBindingContext;
}

/**
 * Binding data that identifies a specific external chat for a channel.
 * Used by conversation pairing to look up or create channel-scoped
 * conversations keyed by (sourceChannel, externalChatId).
 */
export interface DestinationBindingContext {
  sourceChannel: NotificationChannel;
  externalChatId: string;
  externalUserId?: string;
}

// -- Rendered copy & delivery payload -----------------------------------------

import {
  type RenderedChannelCopy,
  RenderedChannelCopySchema,
} from "./rendered-channel-copy.js";

export const ChannelDeliveryPayloadSchema = z.object({
  deliveryId: z.string().optional(),
  correlationId: z.string().optional(),
  sourceEventName: z.string(),
  copy: RenderedChannelCopySchema,
  deepLinkTarget: z.record(z.string(), z.unknown()).optional(),
  contextPayload: z.record(z.string(), z.unknown()).optional(),
  urgency: UrgencySchema,
  /** Local presentation resolved by the broadcaster, independent of urgency. */
  silent: z.boolean().optional(),
  approvalContext: ApprovalUIMetadataSchema.optional(),
  accessRequestContext: AccessRequestPayloadSchema.optional(),
  /** Source reference for a tool-approval card, projected once by the
   *  broadcaster so channel adapters render it without re-parsing
   *  `contextPayload`. */
  toolApprovalSource: ToolApprovalSourceViewSchema.optional(),
  /** True when the cloud (APNs) channel accepted a remote push for this
   *  delivery. Set only on the cadet channel's payload so clients can avoid
   *  double-bannering. */
  remotePushDispatched: z.boolean().optional(),
  remotePushPlatforms: z.array(z.enum(["ios", "android"])).optional(),
});
export type ChannelDeliveryPayload = z.infer<
  typeof ChannelDeliveryPayloadSchema
>;

export interface ChannelUpdatePayload {
  title?: string;
  body?: string;
}

// -- Channel adapter interface ------------------------------------------------

/** Interface that each channel adapter must implement. */
export type ChannelDeliveryObserver = {
  onRemotePushPlatforms(platforms: ("ios" | "android")[]): void;
};

export interface ChannelAdapter {
  channel: NotificationChannel;
  send(
    payload: ChannelDeliveryPayload,
    destination: ChannelDestination,
    observer?: ChannelDeliveryObserver,
  ): Promise<DeliveryResult>;
  update?(
    delivery: ChannelUpdateContext,
    patch: ChannelUpdatePayload,
  ): Promise<DeliveryResult>;
}

export interface ChannelUpdateContext {
  deliveryId: string;
  destination: string;
  messageId: string | null;
  /**
   * Conversation the delivery paired, for adapters whose message lives in one.
   * Channel-native adapters patch a channel message and leave this unread.
   */
  conversationId?: string | null;
}

// -- Conversation action types ------------------------------------------------

export const ConversationActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start_new") }),
  z.object({
    action: z.literal("reuse_existing"),
    conversationId: z.string(),
  }),
]);
export type ConversationAction = z.infer<typeof ConversationActionSchema>;

/**
 * Decision engine output. `selectedChannels` and `renderedCopy` are keyed
 * by `NotificationChannel` — narrower than the Zod schema's `string` since
 * `NotificationChannel` is a computed type derived from the channel config
 * registry and cannot be expressed as a Zod enum.
 */
export interface NotificationDecision {
  shouldNotify: boolean;
  selectedChannels: NotificationChannel[];
  reasoningSummary: string;
  renderedCopy: Partial<Record<NotificationChannel, RenderedChannelCopy>>;
  conversationActions?: Partial<
    Record<NotificationChannel, ConversationAction>
  >;
  deepLinkTarget?: Record<string, unknown>;
  dedupeKey: string;
  confidence: number;
  fallbackUsed: boolean;
  /** Set by deterministic pass-through branches whose copy is producer-supplied verbatim; exempts the copy from the event-name-collision quality check. */
  verbatimCopy?: boolean;
  persistedDecisionId?: string;
}
