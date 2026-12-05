/**
 * Daily spending alert: tells the guardian, once a day, when that day's
 * estimated LLM spend (every conversation, schedule, heartbeat, and
 * background call) passes `notifications.dailySpendAlertUsd`.
 *
 * Checked after a conversation turn records its usage rather than on a timer,
 * at most once per {@link DAILY_SPEND_CHECK_INTERVAL_MS} per process, since
 * the day's total is one indexed sum. The total counts every recorded call,
 * including call-site calls outside a turn; those just do not trigger the
 * check themselves (the provider usage wrapper sits under the notification
 * pipeline's own imports). Usage is recorded from more than one process, so
 * the alert is deduplicated in the notification event store by a key naming
 * the day, not by in-process state alone.
 *
 * The copy is computed here and sent through the decision engine's verbatim
 * pass-through, so the alert itself makes no LLM call, which would record
 * more usage and re-enter this check.
 *
 * The day is the local calendar day, matching the heartbeat's daily run cap.
 */

import { getConfig } from "../config/loader.js";
import { emitNotificationSignal } from "../notifications/emit-signal.js";
import { getUsageTotals } from "../persistence/llm-usage-store.js";
import { getLogger } from "../util/logger.js";

const log = getLogger("daily-spend-alert");

/** Least time between two checks of the day's spend in one process. */
export const DAILY_SPEND_CHECK_INTERVAL_MS = 60_000;

let lastCheckAt = Number.NEGATIVE_INFINITY;
let alertedDayKey: string | null = null;

/** The local calendar day of `now`: a `YYYY-MM-DD` key and its midnight. */
function localDay(now: Date): { key: string; startMs: number } {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return {
    key: `${year}-${month}-${day}`,
    startMs: new Date(year, now.getMonth(), now.getDate()).getTime(),
  };
}

/**
 * Alert the guardian when today's spend has passed the configured threshold
 * and today's alert has not gone out. Cheap to call after every usage write:
 * it returns at once when no threshold is set or the last check was recent.
 * Never rejects; callers on the usage-write path need not await it.
 */
export async function checkDailySpendAlert(
  now: Date = new Date(),
): Promise<void> {
  const thresholdUsd = getConfig().notifications.dailySpendAlertUsd;
  if (thresholdUsd === null) {
    return;
  }
  const nowMs = now.getTime();
  if (nowMs - lastCheckAt < DAILY_SPEND_CHECK_INTERVAL_MS) {
    return;
  }
  lastCheckAt = nowMs;

  const today = localDay(now);
  if (alertedDayKey === today.key) {
    return;
  }

  let spentUsd: number;
  try {
    spentUsd = getUsageTotals({
      from: today.startMs,
      to: nowMs,
    }).totalEstimatedCostUsd;
  } catch (err) {
    log.warn({ err }, "Could not read today's spend for the daily alert");
    return;
  }
  if (spentUsd < thresholdUsd) {
    return;
  }
  alertedDayKey = today.key;

  const title = "Daily spending alert";
  const message = `Your assistant has spent $${spentUsd.toFixed(2)} on AI model usage today, past your $${thresholdUsd.toFixed(2)} daily alert. Usage in Settings shows where it went.`;
  await emitNotificationSignal({
    sourceEventName: "usage.daily_spend_alert",
    // "assistant_tool" with a requestedMessage takes the verbatim
    // pass-through, so no classifier call spends money to announce spending.
    sourceChannel: "assistant_tool",
    sourceContextId: `daily-spend:${today.key}`,
    dedupeKey: `usage-daily-spend:${today.key}`,
    attentionHints: {
      requiresAction: false,
      urgency: "medium",
      isAsyncBackground: true,
      visibleInSourceNow: false,
    },
    contextPayload: {
      // requestedTitle/requestedMessage are the pass-through's contract;
      // title and body are what the home-feed writer reads.
      requestedTitle: title,
      requestedMessage: message,
      title,
      body: message,
      spentUsd,
      thresholdUsd,
      day: today.key,
    },
    routingIntent: "single_channel",
    conversationMetadata: {
      source: "daily-spend-alert",
      groupId: "system:background",
      conversationType: "background",
    },
  });
}

/** @internal Clear the per-process check state between tests. */
export function resetDailySpendAlertForTesting(): void {
  lastCheckAt = Number.NEGATIVE_INFINITY;
  alertedDayKey = null;
}
