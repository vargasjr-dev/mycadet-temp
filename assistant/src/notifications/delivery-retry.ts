/**
 * Sends urgent notifications again when their channel was down.
 *
 * The broadcaster marks a failed delivery for retry only when the provider
 * certainly did not accept it. This sweep picks those rows up with growing
 * waits until the notification is too old to be useful.
 */

import type { GuardianDelivery } from "@mycadet/gateway-client";
import type { StopTask } from "@mycadet/shared/lifecycle";

import { getGuardianDelivery } from "../contacts/guardian-delivery-reader.js";
import { getDbMigrationReadiness } from "../daemon/daemon-readiness.js";
import { startPeriodicSweep } from "../daemon/periodic-sweep.js";
import { getLogger } from "../util/logger.js";
import {
  canRetryNotification,
  type NotificationBroadcaster,
} from "./broadcaster.js";
import {
  claimDeliveryRetry,
  findRetryableDeliveries,
  type NotificationDeliveryRow,
  type RetryableDelivery,
} from "./deliveries-store.js";
import { resolveDestinations } from "./destination-resolver.js";
import { AttentionHintsSchema } from "./signal.js";

const log = getLogger("notification-retry");

const MINUTE_MS = 60_000;

/** Past this age an alert is more confusing than useful. */
const MAX_AGE_MS = 2 * 60 * MINUTE_MS;

const MAX_WAIT_MS = 30 * MINUTE_MS;

export function startNotificationRetrySweep(): StopTask | void {
  if (getDbMigrationReadiness().state !== "ready") {
    return;
  }
  return startPeriodicSweep(30_000, async () => {
    const { getBroadcaster } = await import("./emit-signal.js");
    await sweepUndeliveredNotifications(getBroadcaster());
  });
}

/** One minute after the first failure, doubling to half an hour. */
function nextAttemptAt({
  attempt,
  updatedAt,
}: NotificationDeliveryRow): number {
  return updatedAt + Math.min(MINUTE_MS * 2 ** (attempt - 1), MAX_WAIT_MS);
}

async function retryDelivery(
  candidate: RetryableDelivery,
  broadcaster: NotificationBroadcaster,
  guardians: GuardianDelivery[],
): Promise<void> {
  const { delivery, event } = candidate;
  const { channel } = delivery;
  if (channel !== "telegram" && channel !== "discord" && channel !== "slack") {
    return;
  }
  const signal = {
    signalId: event.id,
    sourceEventName: event.sourceEventName,
    attentionHints: AttentionHintsSchema.parse(
      JSON.parse(event.attentionHintsJson),
    ),
  };
  // Never redirect the original conversation's content to a new binding.
  const destination = resolveDestinations([channel], guardians).get(channel);
  const now = Date.now();
  if (
    !destination ||
    destination.endpoint !== delivery.destination ||
    now >= delivery.createdAt + MAX_AGE_MS ||
    !delivery.renderedBody?.trim() ||
    !canRetryNotification(signal) ||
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

/** The periodic scheduler skips overlapping ticks. The claim also guards other processes. */
export async function sweepUndeliveredNotifications(
  broadcaster: NotificationBroadcaster,
  readGuardians: () => Promise<GuardianDelivery[] | null> = getGuardianDelivery,
): Promise<void> {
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
      await retryDelivery(candidate, broadcaster, guardians);
    } catch (err) {
      log.error(
        { err, deliveryId: candidate.delivery.id },
        "Failed to retry a notification delivery",
      );
    }
  }
}
