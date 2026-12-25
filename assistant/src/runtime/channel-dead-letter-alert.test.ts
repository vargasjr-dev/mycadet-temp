/**
 * Giving up on a channel message tells the guardian.
 *
 * Runs the real notification pipeline against the test database, so what is
 * covered is the event that lands in the notification store.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { listEvents } from "../notifications/events-store.js";
import { getSqlite } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { recordInbound } from "../persistence/delivery-crud.js";
import { markProcessed } from "../persistence/delivery-status.js";
import { RETRY_MAX_ATTEMPTS } from "../persistence/job-utils.js";
import {
  reportDeliveryFailure,
  reportProcessingFailure,
  reportRetryableFailure,
} from "./channel-dead-letter-alert.js";

await initializeDb();

const FATAL = { status: 400, message: "secret detail" };

const payloadSchema = z.object({
  requestedTitle: z.string(),
  requestedMessage: z.string(),
});

function storedAlerts() {
  return listEvents({ sourceEventName: "channel.message_failed" });
}

/**
 * The stored alerts, once `expected` of them have landed. The reporters do not
 * wait for the alert, so this does, then leaves time for any extra one.
 */
async function alerts(expected: number) {
  const deadline = Date.now() + 4_000;
  while (storedAlerts().length < expected && Date.now() < deadline) {
    await Bun.sleep(10);
  }
  await Bun.sleep(50);
  return storedAlerts().map((event) => ({
    conversationId: event.sourceContextId,
    ...payloadSchema.parse(JSON.parse(event.payloadJson)),
  }));
}

beforeEach(() => {
  getSqlite().run("DELETE FROM notification_events");
  getSqlite().run("DELETE FROM channel_inbound_events");
});

describe("channel dead-letter alert", () => {
  test("a message that cannot be processed alerts without the raw error", async () => {
    const event = recordInbound("telegram", "chat-1", "msg-1");
    reportProcessingFailure(event.eventId, FATAL);

    const [alert, ...rest] = await alerts(1);
    expect(rest).toHaveLength(0);
    expect(alert?.conversationId).toBe(event.conversationId);
    expect(alert?.requestedTitle).toBe("Couldn't answer a message on Telegram");
    expect(alert?.requestedMessage).not.toContain("secret detail");
    expect(alert?.requestedMessage).toContain(
      "assistant conversations list --status failed",
    );
  });

  test("a reply that cannot be delivered says so", async () => {
    const event = recordInbound("slack", "chat-1", "msg-1");
    markProcessed(event.eventId);
    reportDeliveryFailure(event.eventId, FATAL);

    expect((await alerts(1)).map((a) => a.requestedTitle)).toEqual([
      "Couldn't deliver a reply on Slack",
    ]);
  });

  test("a failure that will be retried stays quiet until the last attempt", async () => {
    const event = recordInbound("telegram", "chat-1", "msg-1");
    for (let i = 1; i < RETRY_MAX_ATTEMPTS; i++) {
      reportRetryableFailure(event.eventId, "not yet");
    }
    expect(await alerts(0)).toHaveLength(0);

    reportRetryableFailure(event.eventId, "not yet");
    expect(await alerts(1)).toHaveLength(1);
  });

  test("an outage alerts once per channel", async () => {
    for (const channel of ["telegram", "telegram", "telegram", "slack"]) {
      const event = recordInbound(channel, "chat-1", crypto.randomUUID());
      reportProcessingFailure(event.eventId, FATAL);
    }
    expect((await alerts(2)).map((a) => a.requestedTitle).sort()).toEqual([
      "Couldn't answer a message on Slack",
      "Couldn't answer a message on Telegram",
    ]);
  });
});
