import { afterEach } from "bun:test";

import { eq } from "drizzle-orm";
import { z } from "zod";

import { createDecision } from "../../notifications/decisions-store.js";
import { createDelivery } from "../../notifications/deliveries-store.js";
import { createEvent } from "../../notifications/events-store.js";
import type { NotificationDeliveryStatus } from "../../notifications/types.js";
import type { AttentionState } from "../../persistence/conversation-attention-store.js";
import { getDb, getSqlite } from "../../persistence/db-connection.js";
import { conversations } from "../../persistence/schema/conversations.js";
import {
  conversationAssistantAttentionState,
  notificationDecisions,
  notificationDeliveries,
  notificationEvents,
} from "../../persistence/schema/notifications.js";
import {
  registerBackgroundTool,
  removeBackgroundTool,
} from "../../tools/background-tool-registry.js";

export function clearSignals() {
  getDb().delete(notificationDeliveries).run();
  getDb().delete(notificationDecisions).run();
  getDb().delete(notificationEvents).run();
}

/**
 * How far the seeded signal got through the pipeline.
 *
 * - `no-verdict`: the event row exists and nothing else — the pipeline threw
 *   before the decision stage.
 * - `declined`: the engine decided not to notify.
 * - a delivery status: the engine said notify and dispatch recorded a delivery
 *   in that state.
 */
type SeedOutcome = "no-verdict" | "declined" | NotificationDeliveryStatus;

/**
 * Seed a signal and backdate its event: `createEvent` stamps `Date.now()`, but
 * the `since` cases turn entirely on where a row sits relative to a run's start.
 */
export function seedSignalAt(
  sourceContextId: string,
  createdAt: number,
  outcome: SeedOutcome = "sent",
  sourceEventName = "assistant.share",
): void {
  const eventId = crypto.randomUUID();
  createEvent({
    id: eventId,
    sourceEventName,
    sourceChannel: "assistant_tool",
    sourceContextId,
    attentionHints: {
      requiresAction: false,
      urgency: "low",
      isAsyncBackground: true,
      visibleInSourceNow: false,
    },
    payload: { requestedMessage: "sent by the run itself" },
  });
  getDb()
    .update(notificationEvents)
    .set({ createdAt })
    .where(eq(notificationEvents.id, eventId))
    .run();

  if (outcome === "no-verdict") {
    return;
  }
  const decision = createDecision({
    id: crypto.randomUUID(),
    notificationEventId: eventId,
    shouldNotify: outcome !== "declined",
    selectedChannels: outcome === "declined" ? [] : ["cadet"],
    reasoningSummary: "test",
    confidence: 1,
    fallbackUsed: false,
  });
  if (outcome === "declined") {
    return;
  }
  createDelivery({
    id: crypto.randomUUID(),
    notificationDecisionId: decision.id,
    channel: "cadet",
    destination: "cadet",
    status: outcome,
    attempt: 1,
  });
}

export function seedAttention(state: AttentionState | null) {
  const db = getDb();
  db.delete(conversationAssistantAttentionState).run();
  if (!state) {
    return;
  }
  db.insert(conversations)
    .values({
      id: state.conversationId,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
    })
    .onConflictDoNothing()
    .run();
  db.insert(conversationAssistantAttentionState).values(state).run();
}

export function useBackgroundTool(conversationId: string) {
  const id = crypto.randomUUID();
  function stopTool() {
    removeBackgroundTool(id);
  }
  afterEach(stopTool);
  return {
    stopTool,
    startTool(startedAt = Date.now()) {
      registerBackgroundTool({
        id,
        toolName: "bash",
        conversationId,
        command: "echo",
        startedAt,
        cancel: () => {},
      });
    },
  };
}

const fields = z.record(z.string(), z.unknown());
export function recordedSignals(event?: string) {
  return getDb()
    .select()
    .from(notificationEvents)
    .all()
    .filter((row) => !event || row.sourceEventName === event)
    .map((row) => ({
      ...row,
      attentionHints: fields.parse(JSON.parse(row.attentionHintsJson)),
      contextPayload: fields.parse(JSON.parse(row.payloadJson)),
    }));
}

/** Simulate an unavailable notification store without bypassing the producer's error handling. */
export function blockSignalInserts() {
  const db = getSqlite();
  db.exec(
    "CREATE TEMP TRIGGER block_notifications BEFORE INSERT ON notification_events BEGIN SELECT RAISE(ABORT,'notification write failed'); END",
  );
  return () => {
    db.exec("DROP TRIGGER IF EXISTS block_notifications");
  };
}
export function signalDeliveries() {
  return getDb().select().from(notificationDeliveries).all();
}
export function routingDecision() {
  const decision = getDb().select().from(notificationDecisions).all().at(-1);
  if (!decision) {
    throw new Error("Missing notification decision");
  }
  return {
    ...decision,
    channels: z.array(z.string()).parse(JSON.parse(decision.selectedChannels)),
  };
}
