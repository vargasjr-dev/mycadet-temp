/**
 * Urgent notifications that a channel refused are sent again later.
 *
 * Runs against the real stores and broadcaster with a fake channel adapter.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { GuardianDelivery } from "@mycadet/gateway-client";
import { eq } from "drizzle-orm";

import { getDb, getSqlite } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { notificationDeliveries } from "../persistence/schema/notifications.js";
import { NotificationBroadcaster } from "./broadcaster.js";
import { createDecision } from "./decisions-store.js";
import { createDelivery } from "./deliveries-store.js";
import { sweepUndeliveredNotifications } from "./delivery-retry.js";
import { createEvent } from "./events-store.js";
import type { AttentionHints } from "./signal.js";
import { type DeliveryResult, RETRY_LATER_ERROR_CODE } from "./types.js";

await initializeDb();

const MINUTE_MS = 60_000;

const TELEGRAM_GUARDIAN: GuardianDelivery = {
  channelType: "telegram",
  contactId: "contact-1",
  address: "user-1",
  externalChatId: "chat-1",
  status: "active",
};

const REFUSED: DeliveryResult = {
  success: false,
  error: "Telegram sendMessage failed with status 429",
  undelivered: true,
};

let sent: Array<{ chatId: string | undefined; text: string }> = [];
let outcome: DeliveryResult;

const broadcaster = new NotificationBroadcaster([
  {
    channel: "telegram",
    send: async (payload, destination) => {
      sent.push({ chatId: destination.endpoint, text: payload.copy.body });
      return outcome;
    },
  },
]);

function sweep(guardians: GuardianDelivery[] | null = [TELEGRAM_GUARDIAN]) {
  return sweepUndeliveredNotifications(broadcaster, async () => guardians);
}

/** A Telegram delivery that failed `minutesAgo` and was marked for retry. */
function seedFailure({
  minutesAgo = 2,
  errorCode = RETRY_LATER_ERROR_CODE,
  sourceEventName = "assistant.share",
  hints = {},
}: {
  minutesAgo?: number;
  errorCode?: string;
  sourceEventName?: string;
  hints?: Partial<AttentionHints>;
} = {}): string {
  const id = crypto.randomUUID();
  createEvent({
    id: `event-${id}`,
    sourceEventName,
    sourceChannel: "assistant_tool",
    sourceContextId: "context-1",
    attentionHints: {
      requiresAction: false,
      urgency: "high",
      isAsyncBackground: true,
      visibleInSourceNow: false,
      ...hints,
    },
    payload: {},
  });
  createDecision({
    id: `decision-${id}`,
    notificationEventId: `event-${id}`,
    shouldNotify: true,
    selectedChannels: ["telegram"],
    reasoningSummary: "test",
    confidence: 1,
    fallbackUsed: false,
  });
  createDelivery({
    id,
    notificationDecisionId: `decision-${id}`,
    channel: "telegram",
    destination: "chat-1",
    status: "failed",
    attempt: 1,
    renderedTitle: "Server down",
    renderedBody: "The server is down.",
    errorCode,
    errorMessage: "unavailable",
  });
  setAge(id, minutesAgo);
  return id;
}

function setAge(
  id: string,
  createdMinutesAgo: number,
  updatedMinutesAgo = createdMinutesAgo,
) {
  const now = Date.now();
  getDb()
    .update(notificationDeliveries)
    .set({
      createdAt: now - createdMinutesAgo * MINUTE_MS,
      updatedAt: now - updatedMinutesAgo * MINUTE_MS,
    })
    .where(eq(notificationDeliveries.id, id))
    .run();
}

function row(id: string) {
  const found = getDb()
    .select()
    .from(notificationDeliveries)
    .where(eq(notificationDeliveries.id, id))
    .get();
  return (
    found && {
      status: found.status,
      attempt: found.attempt,
      errorCode: found.errorCode,
    }
  );
}

beforeEach(() => {
  getSqlite().run("DELETE FROM notification_events");
  getSqlite().run("DELETE FROM notification_deliveries");
  sent = [];
  outcome = { success: true, messageId: "101" };
});

describe("sweepUndeliveredNotifications", () => {
  test("sends a refused notification once, saying it is late", async () => {
    const id = seedFailure({ minutesAgo: 12 });

    await sweep();
    await sweep();

    expect(sent).toEqual([
      { chatId: "chat-1", text: "(Delayed 12 min) The server is down." },
    ]);
    expect(row(id)).toEqual({ status: "sent", attempt: 2, errorCode: null });
  });

  test("waits longer after each refusal", async () => {
    outcome = REFUSED;
    const id = seedFailure();
    await sweep();
    expect(row(id)).toEqual({
      status: "failed",
      attempt: 2,
      errorCode: RETRY_LATER_ERROR_CODE,
    });

    setAge(id, 3, 1.5);
    await sweep();
    expect(sent).toHaveLength(1);

    setAge(id, 4, 2.5);
    await sweep();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.text).toBe("(Delayed 4 min) The server is down.");
  });

  test("stops once a failure might have been delivered", async () => {
    outcome = { success: false, error: "timed out", undelivered: false };
    const id = seedFailure();
    await sweep();
    expect(row(id)).toEqual({ status: "failed", attempt: 2, errorCode: null });

    setAge(id, 60);
    await sweep();
    expect(sent).toHaveLength(1);
  });

  test("leaves alone a failure that is unmarked, too old, or past its deadline", async () => {
    seedFailure({ errorCode: "other" });
    seedFailure({ minutesAgo: 121 });
    seedFailure({ hints: { deadlineAt: Date.now() - 1 } });
    await sweep();
    expect(sent).toHaveLength(0);
  });

  test("never sends a low-urgency or guardian-request failure even if marked", async () => {
    outcome = REFUSED;
    const ids = [
      seedFailure({ hints: { urgency: "medium" } }),
      seedFailure({ sourceEventName: "guardian.question" }),
    ];
    await sweep();
    expect(sent).toHaveLength(0);
    for (const id of ids) {
      expect(row(id)?.attempt).toBe(1);
    }
  });

  test("never sends to a disconnected chat, and waits when the gateway is down", async () => {
    const id = seedFailure();
    await sweep([]);
    await sweep([{ ...TELEGRAM_GUARDIAN, externalChatId: "new-chat" }]);
    await sweep(null);
    expect(sent).toHaveLength(0);
    expect(row(id)?.errorCode).toBe(RETRY_LATER_ERROR_CODE);

    await sweep();
    expect(sent).toHaveLength(1);
  });

  test("two sweeps at once send one message", async () => {
    seedFailure();
    await Promise.all([sweep(), sweep()]);
    expect(sent).toHaveLength(1);
  });
});
