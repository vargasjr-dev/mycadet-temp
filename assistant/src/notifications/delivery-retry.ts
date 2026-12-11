/**
 * Sends urgent notifications again when their channel was down.
 *
 * The broadcaster marks a failed delivery for retry only when the provider
 * certainly did not accept it. This sweep picks those rows up with growing
 * waits until the notification is too old to be useful.
 */

import type { GuardianDelivery } from "@mycadet/gateway-client";
import { isChannelId } from "@mycadet/service-contracts/channels";
import { z } from "zod";

import { getGuardianDelivery } from "../contacts/guardian-delivery-reader.js";
import { getLogger } from "../util/logger.js";
import type { NotificationBroadcaster } from "./broadcaster.js";
import {
  claimDeliveryRetry,
  findRetryableDeliveries,
  type NotificationDeliveryRow,
  type RetryableDelivery,
} from "./deliveries-store.js";
import { resolveDestinations } from "./destination-resolver.js";
import {
  AttentionHintsSchema,
  type NotificationSignal,
  NotificationSourceChannelSchema,
} from "./signal.js";

const log = getLogger("notification-retry");

const MINUTE_MS = 60_000;

/** Past this age an alert is more confusing than useful. */
const MAX_AGE_MS = 2 * 60 * MINUTE_MS;

const MAX_WAIT_MS = 30 * MINUTE_MS;

const payloadSchema = z.record(z.string(), z.unknown());

let sweeping = false;

/** One minute after the first failure, doubling to half an hour. */
function nextAttemptAt({
  attempt,
  updatedAt,
}: NotificationDeliveryRow): number {
  return updatedAt + Math.min(MINUTE_MS * 2 ** (attempt - 1), MAX_WAIT_MS);
}

function rebuildSignal({ event }: RetryableDelivery): NotificationSignal {
  return {
    signalId: event.id,
    createdAt: event.createdAt,
    sourceChannel: NotificationSourceChannelSchema.parse(event.sourceChannel),
    sourceContextId: event.sourceContextId,
    sourceEventName: event.sourceEventName,
    contextPayload: payloadSchema.parse(JSON.parse(event.payloadJson)),
    attentionHints: AttentionHintsSchema.parse(
      JSON.parse(event.attentionHintsJson),
    ),
  };
}

async function retryDelivery(
  candidate: RetryableDelivery,
  broadcaster: NotificationBroadcaster,
  guardians: GuardianDelivery[],
  now: number,
): Promise<void> {
  const { delivery } = candidate;
  const signal = rebuildSignal(candidate);
  const { deadlineAt } = signal.attentionHints;
  // Resolved again, so a retry follows a chat that moved and never reaches
  // one that was disconnected.
  const [destination] = isChannelId(delivery.channel)
    ? resolveDestinations([delivery.channel], guardians).values()
    : [];
  if (
    !destination ||
    !delivery.renderedBody?.trim() ||
    (deadlineAt !== undefined && deadlineAt <= now) ||
    !claimDeliveryRetry(delivery)
  ) {
    return;
  }
  // The text may say "now" or "in five minutes", so the reader has to know it
  // is late.
  const minutesLate = Math.round((now - delivery.createdAt) / MINUTE_MS);
  await broadcaster.redeliver(
    signal,
    delivery,
    destination,
    `(Delayed ${minutesLate} min) ${delivery.renderedBody}`,
  );
}

/** Send every marked delivery that is due. Skipped while a sweep is running. */
export async function sweepUndeliveredNotifications(
  broadcaster: NotificationBroadcaster,
  readGuardians: () => Promise<GuardianDelivery[] | null> = getGuardianDelivery,
): Promise<void> {
  if (sweeping) {
    return;
  }
  sweeping = true;
  try {
    const now = Date.now();
    const due = findRetryableDeliveries(now - MAX_AGE_MS).filter(
      ({ delivery }) => nextAttemptAt(delivery) <= now,
    );
    if (due.length === 0) {
      return;
    }
    const guardians = await readGuardians();
    if (!guardians) {
      // The gateway is unreachable, so wait for the next sweep.
      return;
    }
    for (const candidate of due) {
      try {
        await retryDelivery(candidate, broadcaster, guardians, now);
      } catch (err) {
        log.error(
          { err, deliveryId: candidate.delivery.id },
          "Failed to retry a notification delivery",
        );
      }
    }
  } finally {
    sweeping = false;
  }
}
