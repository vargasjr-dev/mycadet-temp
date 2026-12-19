import {
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import { conversations } from "./conversations.js";

export const notificationEvents = sqliteTable("notification_events", {
  id: text("id").primaryKey(),
  sourceEventName: text("source_event_name").notNull(),
  sourceChannel: text("source_channel").notNull(),
  sourceContextId: text("source_context_id").notNull(),
  attentionHintsJson: text("attention_hints_json").notNull().default("{}"),
  payloadJson: text("payload_json").notNull().default("{}"),
  dedupeKey: text("dedupe_key"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const notificationDecisions = sqliteTable("notification_decisions", {
  id: text("id").primaryKey(),
  notificationEventId: text("notification_event_id")
    .notNull()
    .references(() => notificationEvents.id, { onDelete: "cascade" }),
  shouldNotify: integer("should_notify").notNull(),
  selectedChannels: text("selected_channels").notNull().default("[]"),
  reasoningSummary: text("reasoning_summary").notNull(),
  confidence: real("confidence").notNull(),
  fallbackUsed: integer("fallback_used").notNull().default(0),
  promptVersion: text("prompt_version"),
  validationResults: text("validation_results"),
  createdAt: integer("created_at").notNull(),
});

// The user-facing inbox is a subset of delivery projections. Some cards,
// such as connection suggestions, have no corresponding signal.
export const notificationInbox = sqliteTable("notification_inbox", {
  id: text("id").primaryKey(),
  payload: text("payload").notNull(),
  expiresAt: integer("expires_at"),
});

export const notificationInboxState = sqliteTable("notification_inbox_state", {
  singleton: integer("singleton").primaryKey(),
  updatedAt: text("updated_at").notNull(),
});

export const notificationPreferences = sqliteTable("notification_preferences", {
  id: text("id").primaryKey(),
  preferenceText: text("preference_text").notNull(),
  appliesWhenJson: text("applies_when_json").notNull().default("{}"),
  priority: integer("priority").notNull().default(0),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const notificationDeliveries = sqliteTable(
  "notification_deliveries",
  {
    id: text("id").primaryKey(),
    notificationDecisionId: text("notification_decision_id")
      .notNull()
      .references(() => notificationDecisions.id, { onDelete: "cascade" }),
    channel: text("channel").notNull(),
    destination: text("destination").notNull(),
    status: text("status").notNull().default("pending"),
    attempt: integer("attempt").notNull().default(1),
    renderedTitle: text("rendered_title"),
    renderedBody: text("rendered_body"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    sentAt: integer("sent_at"),
    conversationId: text("conversation_id"),
    messageId: text("message_id"),
    /**
     * The assistant row a successful channel delivery was recorded as, once
     * the channel acknowledged it. `messageId` keeps its meaning (provider
     * id for a channel delivery, row id for a cadet delivery); this names
     * the row for the edit and delete paths. NULL for cadet and platform
     * deliveries and for any channel delivery that did not succeed.
     */
    canonicalMessageId: text("canonical_message_id"),
    conversationStrategy: text("conversation_strategy"),
    conversationAction: text("conversation_action"),
    conversationTargetId: text("conversation_target_id"),
    conversationFallbackUsed: integer("conversation_fallback_used"),
    clientDeliveryStatus: text("client_delivery_status"),
    clientDeliveryError: text("client_delivery_error"),
    clientDeliveryAt: integer("client_delivery_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_notification_deliveries_decision_channel").on(
      table.notificationDecisionId,
      table.channel,
    ),
  ],
);

const ATTENTION_SIGNAL_TYPES = [
  "macos_notification_view",
  "macos_conversation_opened",
  "ios_conversation_opened",
  "web_bulk_mark_read",
  "telegram_inbound_message",
  "telegram_callback",
  "slack_inbound_message",
  "slack_callback",
] as const;
const ATTENTION_CONFIDENCES = ["explicit", "inferred"] as const;

export const conversationAttentionEvents = sqliteTable(
  "conversation_attention_events",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    sourceChannel: text("source_channel").notNull(),
    signalType: text("signal_type", { enum: ATTENTION_SIGNAL_TYPES }).notNull(),
    confidence: text("confidence", { enum: ATTENTION_CONFIDENCES }).notNull(),
    source: text("source").notNull(),
    evidenceText: text("evidence_text"),
    metadataJson: text("metadata_json").notNull().default("{}"),
    observedAt: integer("observed_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_conv_attn_events_conv_observed").on(
      table.conversationId,
      table.observedAt,
    ),
    index("idx_conv_attn_events_observed").on(table.observedAt),
    index("idx_conv_attn_events_channel_observed").on(
      table.sourceChannel,
      table.observedAt,
    ),
  ],
);

export const conversationAssistantAttentionState = sqliteTable(
  "conversation_assistant_attention_state",
  {
    conversationId: text("conversation_id")
      .primaryKey()
      .references(() => conversations.id, { onDelete: "cascade" }),
    latestAssistantMessageId: text("latest_assistant_message_id"),
    latestAssistantMessageAt: integer("latest_assistant_message_at"),
    lastSeenAssistantMessageId: text("last_seen_assistant_message_id"),
    lastSeenAssistantMessageAt: integer("last_seen_assistant_message_at"),
    lastSeenEventAt: integer("last_seen_event_at"),
    lastSeenConfidence: text("last_seen_confidence", {
      enum: ATTENTION_CONFIDENCES,
    }),
    lastSeenSignalType: text("last_seen_signal_type", {
      enum: ATTENTION_SIGNAL_TYPES,
    }),
    lastSeenSourceChannel: text("last_seen_source_channel"),
    lastSeenSource: text("last_seen_source"),
    lastSeenEvidenceText: text("last_seen_evidence_text"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("idx_conv_attn_state_latest_msg").on(table.latestAssistantMessageAt),
    index("idx_conv_attn_state_last_seen").on(table.lastSeenAssistantMessageAt),
  ],
);
