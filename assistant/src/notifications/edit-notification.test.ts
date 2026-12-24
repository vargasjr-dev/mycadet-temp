import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { ne } from "drizzle-orm";

import { seedHistory } from "../__tests__/helpers/conversation-history.js";
import { useConversationRegistry } from "../__tests__/helpers/conversation-registry.js";
import { useMemoryJobQueue } from "../__tests__/helpers/memory-job-queue.js";
import { clearSignals } from "../__tests__/helpers/notifications.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import { FeedItem } from "../api/responses/notification-inbox.js";
import { getDb, getSqlite } from "../persistence/db-connection.js";
import { messages } from "../persistence/schema/conversations.js";
import {
  notificationDecisions,
  notificationDeliveries,
  notificationEvents,
  notificationInbox,
} from "../persistence/schema/notifications.js";
import {
  setBroadcastOverrideForTesting,
  setHubPublishOverrideForTesting,
} from "../runtime/assistant-event-hub.js";
import type { NotificationDeliveryRow } from "./deliveries-store.js";

const { openQueue, queuedMessages } = useMemoryJobQueue();

setBroadcastOverrideForTesting(() => {});
setHubPublishOverrideForTesting(() => {});

const adapterUpdates: Array<{ title?: string; body?: string }> = [];
let adapterSupportsUpdate = true;

const staleMarkedConversations: string[] = [];
const registry = useConversationRegistry();

mock.module("./emit-signal.js", () => ({
  getBroadcaster: () => ({
    getAdapter: () =>
      adapterSupportsUpdate
        ? {
            update: async (
              target: { messageId?: string | null },
              patch: { title?: string; body?: string },
            ) => {
              adapterUpdates.push(patch);
              return {
                success: true,
                messageId: target.messageId ?? undefined,
              };
            },
          }
        : {},
  }),
}));

const { appendFeedItem, readNotificationInbox } =
  await import("./inbox-store.js");
const { editNotification, normalizeFeedItemId, feedItemIdToSignalId } =
  await import("./edit-notification.js");

// ── Fixtures ───────────────────────────────────────────────────────────

const SIGNAL_ID = "sig-1";
const FEED_ITEM_ID = `notif:${SIGNAL_ID}`;

function makeItem(overrides: Partial<FeedItem> = {}): FeedItem {
  return {
    id: FEED_ITEM_ID,
    type: "notification",
    priority: 50,
    title: "Backup complete",
    summary: "Nightly backup finished",
    timestamp: "2026-04-14T12:00:00.000Z",
    status: "new",
    createdAt: "2026-04-14T12:00:00.000Z",
    ...overrides,
  };
}

function makeDelivery(
  overrides: Partial<NotificationDeliveryRow> = {},
): NotificationDeliveryRow {
  return {
    id: "del-1",
    notificationDecisionId: "dec-1",
    channel: "slack",
    destination: "C123",
    status: "sent",
    attempt: 1,
    renderedTitle: "Backup complete",
    renderedBody: "Nightly backup finished",
    errorCode: null,
    errorMessage: null,
    sentAt: 1700000000000,
    canonicalMessageId: null,
    conversationId: null,
    messageId: "1700000000.0001",
    conversationStrategy: null,
    conversationAction: null,
    conversationTargetId: null,
    conversationFallbackUsed: null,
    clientDeliveryStatus: null,
    clientDeliveryError: null,
    clientDeliveryAt: null,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

function readItem(id = FEED_ITEM_ID): FeedItem | undefined {
  return readNotificationInbox().items.find((item) => item.id === id);
}

useWorkspaceDatabase();
function seedDelivery(row: NotificationDeliveryRow) {
  const db = getDb();
  db.insert(notificationEvents)
    .values({
      id: SIGNAL_ID,
      sourceEventName: "schedule.notify",
      sourceChannel: "schedule",
      sourceContextId: "conv-source-1",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(notificationDecisions)
    .values({
      id: "dec-1",
      notificationEventId: SIGNAL_ID,
      shouldNotify: 1,
      reasoningSummary: "Backup complete",
      confidence: 1,
      createdAt: 1,
    })
    .run();
  db.insert(notificationDeliveries).values(row).run();
}
function renderedCopy() {
  return getDb()
    .select({
      renderedBody: notificationDeliveries.renderedBody,
      renderedTitle: notificationDeliveries.renderedTitle,
    })
    .from(notificationDeliveries)
    .get();
}
function changedMessages() {
  return getDb()
    .select({ messageId: messages.id, content: messages.content })
    .from(messages)
    .where(ne(messages.content, "Original"))
    .all();
}
beforeEach(() => {
  clearSignals();
  seedHistory("conv-somebody-elses", []);
  getDb().delete(notificationInbox).run();
  seedHistory("conv-source-1", [
    { id: "msg-9", role: "assistant", content: "Original" },
  ]);
  seedHistory("conv-chat-home", [
    { id: "row-42", role: "assistant", content: "Original" },
  ]);
  adapterUpdates.length = 0;

  openQueue();
  staleMarkedConversations.length = 0;
  for (const id of ["conv-chat-home", "conv-source-1"]) {
    registry.register(id, {
      markHistoryStale: () => {
        staleMarkedConversations.push(id);
      },
    });
  }

  adapterSupportsUpdate = true;
});

afterEach(() => {
  getSqlite().exec("DROP TABLE IF EXISTS temp.messages");
});
// ── Tests ──────────────────────────────────────────────────────────────

describe("normalizeFeedItemId", () => {
  test("adds the notif: prefix to a bare uuid and leaves prefixed ids alone", () => {
    expect(normalizeFeedItemId(SIGNAL_ID)).toBe(FEED_ITEM_ID);
    expect(normalizeFeedItemId(` ${FEED_ITEM_ID} `)).toBe(FEED_ITEM_ID);
    expect(feedItemIdToSignalId(FEED_ITEM_ID)).toBe(SIGNAL_ID);
  });
});

describe("editNotification", () => {
  test("applies a title edit to the feed item", async () => {
    await appendFeedItem(makeItem());

    const result = await editNotification({
      id: FEED_ITEM_ID,
      title: "Backup finished early",
    });

    expect(result).not.toBeNull();
    expect(result!.feedItem.title).toBe("Backup finished early");
    expect(readItem()!.title).toBe("Backup finished early");
    expect(readItem()!.summary).toBe("Nightly backup finished");
  });

  test("accepts a bare signal uuid as the id", async () => {
    await appendFeedItem(makeItem());

    const result = await editNotification({
      id: SIGNAL_ID,
      title: "Renamed via bare id",
    });

    expect(result!.feedItem.id).toBe(FEED_ITEM_ID);
    expect(readItem()!.title).toBe("Renamed via bare id");
  });

  test("an empty title edit leaves the previous title intact", async () => {
    await appendFeedItem(makeItem());

    const result = await editNotification({ id: FEED_ITEM_ID, title: "" });

    expect(result).not.toBeNull();
    expect(result!.feedItem.title).toBe("Backup complete");
    expect(readItem()!.title).toBe("Backup complete");
  });

  test("a whitespace-only title edit leaves the previous title intact", async () => {
    await appendFeedItem(makeItem());

    const result = await editNotification({ id: FEED_ITEM_ID, title: "   \t" });

    expect(result!.feedItem.title).toBe("Backup complete");
    expect(readItem()!.title).toBe("Backup complete");
  });

  test("an empty title edit does not push a channel update", async () => {
    await appendFeedItem(makeItem());
    seedDelivery(makeDelivery());

    const result = await editNotification({ id: FEED_ITEM_ID, title: "" });

    expect(result!.channels).toEqual([]);
    expect(adapterUpdates).toHaveLength(0);
    expect(renderedCopy()).toEqual({
      renderedTitle: "Backup complete",
      renderedBody: "Nightly backup finished",
    });
  });

  test("a body-only edit does not disturb the title", async () => {
    await appendFeedItem(makeItem());

    const result = await editNotification({
      id: FEED_ITEM_ID,
      body: "Nightly backup finished in 4 minutes",
    });

    expect(result!.feedItem.title).toBe("Backup complete");
    expect(result!.feedItem.summary).toBe(
      "Nightly backup finished in 4 minutes",
    );
    expect(readItem()!.title).toBe("Backup complete");
  });

  test("a feed-only edit skips channel updates entirely", async () => {
    await appendFeedItem(makeItem());
    seedDelivery(makeDelivery());

    const result = await editNotification({
      id: FEED_ITEM_ID,
      status: "dismissed",
    });

    expect(result!.feedItem.status).toBe("dismissed");
    expect(result!.channels).toEqual([]);
    expect(adapterUpdates).toHaveLength(0);
  });

  test("returns null for an unknown id", async () => {
    await appendFeedItem(makeItem());

    const result = await editNotification({
      id: "notif:does-not-exist",
      title: "Nope",
    });

    expect(result).toBeNull();
  });

  test("pushes the new copy to update-capable channel deliveries", async () => {
    await appendFeedItem(makeItem());
    seedDelivery(makeDelivery());

    const result = await editNotification({
      id: FEED_ITEM_ID,
      title: "Backup finished early",
      body: "Done in 4 minutes",
    });

    expect(adapterUpdates).toEqual([
      { title: "Backup finished early", body: "Done in 4 minutes" },
    ]);
    expect(renderedCopy()).toEqual({
      renderedTitle: "Backup finished early",
      renderedBody: "Done in 4 minutes",
    });
    expect(result!.channels).toEqual([
      { channel: "slack", deliveryId: "del-1", outcome: "updated" },
    ]);
  });

  test("a body edit rewrites the delivery's canonical row, re-indexes it, and marks its conversation stale", async () => {
    await appendFeedItem(makeItem());
    seedDelivery(
      makeDelivery({
        conversationId: "conv-chat-home",
        canonicalMessageId: "row-42",
      }),
    );

    await editNotification({ id: FEED_ITEM_ID, body: "Done in 4 minutes" });

    expect(changedMessages()).toContainEqual({
      messageId: "row-42",
      content: "Done in 4 minutes",
    });
    expect(queuedMessages()).toEqual(["row-42"]);
    expect(staleMarkedConversations).toEqual(["conv-chat-home"]);
  });

  test("a title-only edit leaves the canonical row alone", async () => {
    await appendFeedItem(makeItem());
    seedDelivery(
      makeDelivery({
        conversationId: "conv-chat-home",
        canonicalMessageId: "row-42",
      }),
    );

    await editNotification({
      id: FEED_ITEM_ID,
      title: "Backup finished early",
    });

    expect(changedMessages().some((r) => r.messageId === "row-42")).toBe(false);
    expect(queuedMessages()).toEqual([]);
    expect(staleMarkedConversations).toEqual([]);
  });

  test("reports channels whose adapter cannot edit in place as unsupported", async () => {
    await appendFeedItem(makeItem());
    seedDelivery(makeDelivery());
    adapterSupportsUpdate = false;

    const result = await editNotification({
      id: FEED_ITEM_ID,
      title: "Backup finished early",
    });

    expect(result!.channels[0]!.outcome).toBe("unsupported");
    expect(renderedCopy()).toEqual({
      renderedTitle: "Backup complete",
      renderedBody: "Nightly backup finished",
    });
  });

  test("skips deliveries that never reached sent", async () => {
    await appendFeedItem(makeItem());
    seedDelivery(makeDelivery({ status: "failed" }));

    const result = await editNotification({
      id: FEED_ITEM_ID,
      title: "Backup finished early",
    });

    expect(result!.channels[0]!.outcome).toBe("skipped");
    expect(adapterUpdates).toHaveLength(0);
  });

  test("skips channel updates when the feed item has no persisted decision", async () => {
    await appendFeedItem(makeItem());

    const result = await editNotification({
      id: FEED_ITEM_ID,
      title: "Backup finished early",
    });

    expect(result!.channels).toEqual([]);
    expect(adapterUpdates).toHaveLength(0);
  });

  describe("a card that owns its conversation message", () => {
    // Signals no channel delivered a body for carry the message id on the
    // feed item, so the rewrite hangs off the card rather than a delivery row.
    const OWNED = {
      conversationId: "conv-source-1",
      metadata: { notificationConversationMessageId: "msg-9" },
    };

    test("a body edit rewrites the owned message", async () => {
      await appendFeedItem(makeItem(OWNED));

      const result = await editNotification({
        id: FEED_ITEM_ID,
        body: "Backup finished, 3 volumes",
      });

      expect(result).not.toBeNull();
      expect(changedMessages()).toEqual([
        { messageId: "msg-9", content: "Backup finished, 3 volumes" },
      ]);
    });

    test("the rewrite runs even when the signal recorded no deliveries", async () => {
      await appendFeedItem(makeItem(OWNED));

      await editNotification({
        id: FEED_ITEM_ID,
        body: "Backup finished, 3 volumes",
      });

      expect(changedMessages()).toHaveLength(1);
    });

    test("a title-only edit leaves the owned message alone", async () => {
      // The feed keeps its summary on a title-only patch, and the message
      // holds the body, so rewriting it would put the two out of step.
      await appendFeedItem(makeItem(OWNED));

      const result = await editNotification({
        id: FEED_ITEM_ID,
        title: "Backup finished early",
      });

      expect(result!.feedItem.summary).toBe("Nightly backup finished");
      expect(changedMessages()).toHaveLength(0);
    });

    test("stands down when the adapter already rewrote that row", async () => {
      // The ordinary cadet case: the delivery walk rewrites the paired row,
      // so the card must not write it a second time.
      await appendFeedItem(makeItem(OWNED));
      seedDelivery(makeDelivery({ channel: "cadet", messageId: "msg-9" }));

      await editNotification({ id: FEED_ITEM_ID, body: "New body" });

      expect(adapterUpdates).toHaveLength(1);
      expect(changedMessages()).toHaveLength(0);
    });

    test("rewrites when a sent delivery's status write was lost", async () => {
      // `sendAndRecord` swallows a failed status write after a successful
      // send, leaving a row that reads pending, which the walk skips.
      await appendFeedItem(makeItem(OWNED));
      seedDelivery(
        makeDelivery({
          channel: "cadet",
          messageId: "msg-9",
          status: "pending",
        }),
      );

      await editNotification({ id: FEED_ITEM_ID, body: "New body" });

      expect(adapterUpdates).toHaveLength(0);
      expect(changedMessages()).toEqual([
        { messageId: "msg-9", content: "New body" },
      ]);
    });

    test("rewrites when the adapter update failed", async () => {
      await appendFeedItem(makeItem(OWNED));
      seedDelivery(makeDelivery({ channel: "cadet", messageId: "msg-9" }));
      adapterSupportsUpdate = false;

      await editNotification({ id: FEED_ITEM_ID, body: "New body" });

      expect(changedMessages()).toHaveLength(1);
    });

    test("a title-only edit leaves the row alone even with deliveries", async () => {
      await appendFeedItem(makeItem(OWNED));
      seedDelivery(makeDelivery({ channel: "cadet", messageId: "msg-9" }));

      await editNotification({ id: FEED_ITEM_ID, title: "Renamed" });

      expect(changedMessages()).toHaveLength(0);
    });

    test("a handle addressing another conversation is refused", async () => {
      await appendFeedItem(makeItem(OWNED));
      seedHistory("conv-source-1", []);
      seedHistory("conv-somebody-elses", [
        { id: "msg-9", role: "assistant", content: "Original" },
      ]);

      await editNotification({ id: FEED_ITEM_ID, body: "New body" });

      expect(changedMessages()).toHaveLength(0);
    });

    test("an ownership lookup failure does not abort the edit", async () => {
      // The feed patch and any channel updates have already landed at this
      // point, so the edit must still report them rather than throwing.
      await appendFeedItem(makeItem(OWNED));
      getSqlite().exec("CREATE TEMP TABLE messages (unavailable TEXT)");

      const result = await editNotification({
        id: FEED_ITEM_ID,
        body: "Backup finished, 3 volumes",
      });

      expect(result).not.toBeNull();
      expect(result!.feedItem.summary).toBe("Backup finished, 3 volumes");
      expect(readItem()!.summary).toBe("Backup finished, 3 volumes");
      getSqlite().exec("DROP TABLE temp.messages");
      expect(changedMessages()).toHaveLength(0);
    });

    test("a card owning no message is untouched by a body edit", async () => {
      await appendFeedItem(makeItem());

      await editNotification({ id: FEED_ITEM_ID, body: "New body" });

      expect(changedMessages()).toHaveLength(0);
    });
  });
});
