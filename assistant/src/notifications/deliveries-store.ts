/**
 * Delivery audit records for notifications.
 *
 * Each row represents a single attempt to deliver a notification decision
 * to a specific channel and destination. Multiple attempts for the same
 * (decision, channel, destination) are tracked via the `attempt` counter.
 */

import { and, asc, eq, gte } from "drizzle-orm";

import { getDb } from "../persistence/db-connection.js";
import { rawChanges } from "../persistence/raw-query.js";
import {
  notificationDecisions,
  notificationDeliveries,
  notificationEvents,
} from "../persistence/schema/notifications.js";
import type { NotificationEventRow } from "./events-store.js";
import {
  type NotificationChannel,
  type NotificationDeliveryStatus,
  RETRY_LATER_ERROR_CODE,
} from "./types.js";

export interface NotificationDeliveryRow {
  id: string;
  notificationDecisionId: string;
  channel: string;
  destination: string;
  status: string;
  attempt: number;
  renderedTitle: string | null;
  renderedBody: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  sentAt: number | null;
  conversationId: string | null;
  messageId: string | null;
  /** Assistant row a successful channel delivery was recorded as. */
  canonicalMessageId: string | null;
  conversationStrategy: string | null;
  conversationAction: string | null;
  conversationTargetId: string | null;
  conversationFallbackUsed: number | null;
  clientDeliveryStatus: string | null;
  clientDeliveryError: string | null;
  clientDeliveryAt: number | null;
  createdAt: number;
  updatedAt: number;
}

function rowToDelivery(
  row: typeof notificationDeliveries.$inferSelect,
): NotificationDeliveryRow {
  return {
    id: row.id,
    notificationDecisionId: row.notificationDecisionId,
    channel: row.channel,
    destination: row.destination,
    status: row.status,
    attempt: row.attempt,
    renderedTitle: row.renderedTitle,
    renderedBody: row.renderedBody,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    sentAt: row.sentAt,
    conversationId: row.conversationId,
    messageId: row.messageId,
    canonicalMessageId: row.canonicalMessageId,
    conversationStrategy: row.conversationStrategy,
    conversationAction: row.conversationAction,
    conversationTargetId: row.conversationTargetId,
    conversationFallbackUsed: row.conversationFallbackUsed,
    clientDeliveryStatus: row.clientDeliveryStatus,
    clientDeliveryError: row.clientDeliveryError,
    clientDeliveryAt: row.clientDeliveryAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export interface CreateDeliveryParams {
  id: string;
  notificationDecisionId: string;
  channel: NotificationChannel;
  destination: string;
  status: NotificationDeliveryStatus;
  attempt: number;
  renderedTitle?: string;
  renderedBody?: string;
  errorCode?: string;
  errorMessage?: string;
  sentAt?: number;
  conversationId?: string;
  messageId?: string;
  conversationStrategy?: string;
  conversationAction?: string;
  conversationTargetId?: string;
  conversationFallbackUsed?: boolean;
}

/** Create a new delivery audit record. */
export function createDelivery(
  params: CreateDeliveryParams,
): NotificationDeliveryRow {
  const db = getDb();
  const now = Date.now();

  const row = {
    id: params.id,
    notificationDecisionId: params.notificationDecisionId,
    channel: params.channel,
    destination: params.destination,
    status: params.status,
    attempt: params.attempt,
    renderedTitle: params.renderedTitle ?? null,
    renderedBody: params.renderedBody ?? null,
    errorCode: params.errorCode ?? null,
    errorMessage: params.errorMessage ?? null,
    sentAt: params.sentAt ?? null,
    conversationId: params.conversationId ?? null,
    messageId: params.messageId ?? null,
    canonicalMessageId: null,
    conversationStrategy: params.conversationStrategy ?? null,
    conversationAction: params.conversationAction ?? null,
    conversationTargetId: params.conversationTargetId ?? null,
    conversationFallbackUsed:
      params.conversationFallbackUsed != null
        ? params.conversationFallbackUsed
          ? 1
          : 0
        : null,
    clientDeliveryStatus: null,
    clientDeliveryError: null,
    clientDeliveryAt: null,
    createdAt: now,
    updatedAt: now,
  };

  db.insert(notificationDeliveries).values(row).run();

  return row;
}

/** Update the status of an existing delivery record. */
export function updateDeliveryStatus(
  id: string,
  status: NotificationDeliveryStatus,
  error?: { code?: string; message?: string },
  patch?: {
    messageId?: string;
    canonicalMessageId?: string;
    renderedBody?: string;
  },
): boolean {
  const db = getDb();
  const now = Date.now();

  const updates: Record<string, unknown> = { status, updatedAt: now };
  if (status === "sent") {
    updates.sentAt = now;
  }
  if (error?.code) {
    updates.errorCode = error.code;
  }
  if (error?.message) {
    updates.errorMessage = error.message;
  }
  if (patch?.renderedBody !== undefined) {
    updates.renderedBody = patch.renderedBody;
  }
  if (patch?.messageId !== undefined) {
    updates.messageId = patch.messageId;
  }
  if (patch?.canonicalMessageId !== undefined) {
    updates.canonicalMessageId = patch.canonicalMessageId;
  }

  db.update(notificationDeliveries)
    .set(updates)
    .where(eq(notificationDeliveries.id, id))
    .run();

  return rawChanges() > 0;
}

export interface RetryableDelivery {
  delivery: NotificationDeliveryRow;
  event: Pick<
    NotificationEventRow,
    "id" | "sourceEventName" | "attentionHintsJson"
  >;
}

/** Deliveries marked for another attempt, created since `sinceMs`. */
export function findRetryableDeliveries(sinceMs: number): RetryableDelivery[] {
  return getDb()
    .select({
      delivery: notificationDeliveries,
      event: {
        id: notificationEvents.id,
        sourceEventName: notificationEvents.sourceEventName,
        attentionHintsJson: notificationEvents.attentionHintsJson,
      },
    })
    .from(notificationDeliveries)
    .innerJoin(
      notificationDecisions,
      eq(
        notificationDeliveries.notificationDecisionId,
        notificationDecisions.id,
      ),
    )
    .innerJoin(
      notificationEvents,
      eq(notificationDecisions.notificationEventId, notificationEvents.id),
    )
    .where(
      and(
        eq(notificationDeliveries.status, "failed"),
        eq(notificationDeliveries.errorCode, RETRY_LATER_ERROR_CODE),
        gte(notificationDeliveries.createdAt, sinceMs),
      ),
    )
    .orderBy(asc(notificationDeliveries.createdAt))
    .all()
    .map(({ delivery, event }) => ({
      delivery: rowToDelivery(delivery),
      event,
    }));
}

/**
 * Take a marked delivery for its next attempt. Returns false when another
 * process already took it.
 *
 * The row becomes `pending` with the mark cleared before anything is sent, so
 * a crash during the send loses the retry rather than sending twice.
 */
export function claimDeliveryRetry(
  delivery: Pick<NotificationDeliveryRow, "id" | "attempt">,
): boolean {
  getDb()
    .update(notificationDeliveries)
    .set({
      status: "pending",
      attempt: delivery.attempt + 1,
      errorCode: null,
      errorMessage: null,
      updatedAt: Date.now(),
    })
    .where(
      and(
        eq(notificationDeliveries.id, delivery.id),
        eq(notificationDeliveries.status, "failed"),
        eq(notificationDeliveries.attempt, delivery.attempt),
        eq(notificationDeliveries.errorCode, RETRY_LATER_ERROR_CODE),
      ),
    )
    .run();
  return rawChanges() > 0;
}

/**
 * Update the rendered copy on an existing delivery row.
 *
 * Used by the edit pipeline so the delivery audit reflects the latest
 * title/body shown to the user, not just the original send.
 */
export function updateDeliveryRenderedCopy(
  id: string,
  patch: { renderedTitle?: string; renderedBody?: string },
): boolean {
  const updates: Record<string, unknown> = { updatedAt: Date.now() };
  if (patch.renderedTitle !== undefined) {
    updates.renderedTitle = patch.renderedTitle;
  }
  if (patch.renderedBody !== undefined) {
    updates.renderedBody = patch.renderedBody;
  }
  if (Object.keys(updates).length === 1) {
    return false;
  }

  getDb()
    .update(notificationDeliveries)
    .set(updates)
    .where(eq(notificationDeliveries.id, id))
    .run();

  return rawChanges() > 0;
}

/** Check whether a delivery already exists for a given decision+channel pair. */
export function findDeliveryByDecisionAndChannel(
  decisionId: string,
  channel: NotificationChannel,
): NotificationDeliveryRow | undefined {
  const db = getDb();
  const row = db
    .select()
    .from(notificationDeliveries)
    .where(
      and(
        eq(notificationDeliveries.notificationDecisionId, decisionId),
        eq(notificationDeliveries.channel, channel),
      ),
    )
    .get();
  return row ? rowToDelivery(row) : undefined;
}

/** Return every delivery row for a given decision. */
export function findDeliveriesByDecisionId(
  decisionId: string,
): NotificationDeliveryRow[] {
  const db = getDb();
  const rows = db
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.notificationDecisionId, decisionId))
    .all();
  return rows.map(rowToDelivery);
}
