/**
 * Records a channel message failure and, when the retries are used up, tells
 * the guardian.
 *
 * A dead-lettered message gets no further automatic retry, and on most
 * channels the sender sees nothing. These wrappers are the one place where
 * giving up on a message becomes a notification, so every path that records a
 * failure reports it the same way.
 */

import {
  type DeadLetterStage,
  getChannelEventOrigin,
  markRetryableFailure,
  recordDeliveryFailure,
  recordProcessingFailure,
} from "../persistence/delivery-status.js";
import { getLogger } from "../util/logger.js";

const log = getLogger("channel-dead-letter-alert");

/**
 * One alert per channel in each window. An outage fails every message that
 * arrives during it, and the guardian needs to hear about the outage, not
 * about each message.
 */
const ALERT_WINDOW_MS = 6 * 60 * 60 * 1000;

const CHANNEL_NAMES: Readonly<Record<string, string>> = {
  telegram: "Telegram",
  slack: "Slack",
  discord: "Discord",
  whatsapp: "WhatsApp",
  email: "email",
  phone: "phone",
};

const NEXT_STEP =
  "Other messages may be affected. Ask me to list or retry failed channel messages, or run `assistant conversations list --status failed`.";

function alertCopy(
  sourceChannel: string,
  stage: DeadLetterStage,
): { title: string; message: string } {
  const name = CHANNEL_NAMES[sourceChannel] ?? "a connected channel";
  return stage === "processing"
    ? {
        title: `Couldn't answer a message on ${name}`,
        message: `A message on ${name} could not be processed, and automatic retries have stopped. ${NEXT_STEP}`,
      }
    : {
        title: `Couldn't deliver a reply on ${name}`,
        message: `A reply was written for a message on ${name} but could not be fully delivered, and automatic retries have stopped. ${NEXT_STEP}`,
      };
}

/**
 * Never throws and never blocks the caller: a notification problem must not
 * interrupt the sweep or the turn that reports the failure. Neither the
 * message nor the raw error is included, since a notification can be shown
 * outside the app.
 */
async function alertDeadLetter(
  eventId: string,
  stage: DeadLetterStage,
): Promise<void> {
  try {
    const origin = getChannelEventOrigin(eventId);
    if (!origin) {
      return;
    }
    const { title, message } = alertCopy(origin.sourceChannel, stage);
    const window = Math.floor(Date.now() / ALERT_WINDOW_MS);
    // Loaded on use: the notification pipeline imports the channel delivery
    // code that reports failures here.
    const { emitNotificationSignal } =
      await import("../notifications/emit-signal.js");
    await emitNotificationSignal({
      sourceEventName: "channel.message_failed",
      // The copy is already written, so it is delivered verbatim.
      sourceChannel: "assistant_tool",
      sourceContextId: origin.conversationId,
      attentionHints: {
        requiresAction: false,
        urgency: "medium",
        isAsyncBackground: true,
        visibleInSourceNow: false,
      },
      contextPayload: { requestedTitle: title, requestedMessage: message },
      dedupeKey: `channel.message_failed:${origin.sourceChannel}:${window}`,
    });
  } catch (err) {
    log.warn({ err, eventId, stage }, "Failed to send the dead-letter alert");
  }
}

/** {@link recordProcessingFailure}, alerting when it dead-letters. */
export function reportProcessingFailure(eventId: string, err: unknown): void {
  if (recordProcessingFailure(eventId, err)) {
    void alertDeadLetter(eventId, "processing");
  }
}

/** {@link markRetryableFailure}, alerting when it dead-letters. */
export function reportRetryableFailure(eventId: string, reason: string): void {
  if (markRetryableFailure(eventId, reason)) {
    void alertDeadLetter(eventId, "processing");
  }
}

/** {@link recordDeliveryFailure}, alerting when it dead-letters. */
export function reportDeliveryFailure(eventId: string, err: unknown): void {
  if (recordDeliveryFailure(eventId, err)) {
    void alertDeadLetter(eventId, "delivery");
  }
}
