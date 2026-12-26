import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { captureSyncEvents } from "../__tests__/helpers/capture-broadcasts.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import type { FeedItem } from "../api/responses/notification-inbox.js";
import { getDb, getSqlite } from "../persistence/db-connection.js";
import { notificationInbox } from "../persistence/schema/notifications.js";
import { readNotificationInbox } from "./inbox-store.js";
import type { NotificationSignal } from "./signal.js";
import type {
  NotificationDecision,
  NotificationDeliveryResult,
} from "./types.js";

useWorkspaceDatabase();

import { seedHistory } from "../__tests__/helpers/conversation-history.js";
import { useMemoryJobQueue } from "../__tests__/helpers/memory-job-queue.js";
const { openQueue, queuedMessages } = useMemoryJobQueue();
function seedConversation(conversationType: string, id = "conv-source-1") {
  seedHistory(id, []);
  getSqlite().run("UPDATE conversations SET conversation_type=? WHERE id=?", [
    conversationType,
    id,
  ]);
}
function appended() {
  return getSqlite()
    .query<
      { id: string; content: string; role: string; conversationId: string },
      []
    >("SELECT id,role,content,conversation_id AS conversationId FROM messages WHERE id!='msg-9'")
    .all();
}
function rewrites() {
  return getSqlite()
    .query(
      "SELECT id as messageId,content FROM main.messages WHERE id='msg-9' AND content!='original'",
    )
    .all();
}
afterEach(() =>
  getSqlite().exec(
    "DROP TABLE IF EXISTS temp.messages;DROP TABLE IF EXISTS temp.conversations;DROP TRIGGER IF EXISTS temp.block_message",
  ),
);
const messagesInvalidated: string[] = [];

captureSyncEvents((tags) => {
  messagesInvalidated.push(...tags.filter((tag) => tag.endsWith(":messages")));
});

const {
  updateFeedItemConversationMessage,
  writeNotificationInboxItemForSignal,
} = await import("./inbox-projection.js");

// ── Test fixtures ──────────────────────────────────────────────────────

function makeSignal(
  overrides: Partial<NotificationSignal> = {},
): NotificationSignal {
  return {
    signalId: "sig-test-1",
    createdAt: 1700000000000,
    sourceChannel: "scheduler",
    sourceContextId: "conv-source-1",
    sourceEventName: "schedule.notify",
    contextPayload: {},
    attentionHints: {
      requiresAction: false,
      urgency: "medium",
      isAsyncBackground: false,
      visibleInSourceNow: false,
    },
    ...overrides,
  };
}

function makeCadetDelivery(
  overrides: Partial<NotificationDeliveryResult> = {},
): NotificationDeliveryResult {
  return {
    channel: "cadet",
    destination: "cadet",
    status: "sent",
    conversationId: "conv-source-1",
    messageId: "msg-paired",
    ...overrides,
  };
}

function makeDecision(
  overrides: Partial<NotificationDecision> = {},
): NotificationDecision {
  return {
    shouldNotify: true,
    selectedChannels: [],
    reasoningSummary: "test",
    renderedCopy: {},
    dedupeKey: "dk-1",
    confidence: 1,
    fallbackUsed: false,
    ...overrides,
  };
}

beforeEach(() => {
  getDb().delete(notificationInbox).run();
  openQueue();
  getSqlite().exec("DELETE FROM messages;DELETE FROM conversations");

  messagesInvalidated.length = 0;
});

describe("writeNotificationInboxItemForSignal", () => {
  test.each([undefined, "sent", "failed", "skipped"] as const)(
    "recipient-owned completion stays out of the shared feed with delivery %s",
    async (status) => {
      seedConversation("standard", "conv-source");
      seedConversation("background", "conv-result");
      const item = await writeNotificationInboxItemForSignal(
        makeSignal({
          sourceChannel: "assistant_tool",
          sourceContextId: "conv-source",
          sourceEventName: "activity.complete",
          contextPayload: {
            title: "Result ready",
            body: "Private result preview.",
            completion: {
              workId: "task-1",
              conversationId: "conv-result",
              recipientPrincipalId: "principal-1",
              owner: "parent_continuation",
            },
          },
          attentionHints: {
            requiresAction: false,
            urgency: "medium",
            isAsyncBackground: true,
            visibleInSourceNow: false,
          },
        }),
        makeDecision({
          selectedChannels: ["platform"],
          renderedCopy: {
            platform: { title: "Result ready", body: "The report is ready." },
          },
        }),
        status === undefined
          ? undefined
          : makeCadetDelivery({
              status,
              ...(status === "failed"
                ? { errorMessage: "completion recipient unavailable" }
                : {}),
            }),
      );

      expect(item).toBeNull();
      expect(readNotificationInbox().items).toEqual([]);
      expect(appended()).toEqual([]);
      expect(messagesInvalidated).toEqual([]);
    },
  );

  test.each([null, {}, { recipientPrincipalId: "principal-1" }])(
    "malformed completion ownership cannot fall back to the assistant-wide feed (%j)",
    async (completion) => {
      seedConversation("background");
      const item = await writeNotificationInboxItemForSignal(
        makeSignal({
          sourceChannel: "assistant_tool",
          sourceEventName: "activity.complete",
          contextPayload: {
            title: "Result ready",
            body: "Private result preview.",
            completion,
          },
        }),
        makeDecision(),
      );
      expect(item).toBeNull();
      expect(readNotificationInbox().items).toEqual([]);
      expect(appended()).toEqual([]);
    },
  );

  test("background conversation signal writes a feed item with payload title + rendered body", async () => {
    seedConversation("background");
    const signal = makeSignal({
      contextPayload: { title: "Background job done" },
    });
    const decision = makeDecision({
      renderedCopy: {
        cadet: {
          title: "Background job done",
          body: "Summary of what happened.",
        },
      },
    });

    const item = await writeNotificationInboxItemForSignal(signal, decision);

    expect(item).not.toBeNull();
    expect(readNotificationInbox().items).toHaveLength(1);
    const appended = readNotificationInbox().items[0]!;
    expect(appended.id).toBe("notif:sig-test-1");
    expect(appended.type).toBe("notification");
    // v2 dropped source/author — the side effect must construct items
    // without those fields.
    expect(
      z.looseObject({ source: z.unknown().optional() }).parse(appended).source,
    ).toBeUndefined();
    expect(
      z.looseObject({ author: z.unknown().optional() }).parse(appended).author,
    ).toBeUndefined();
    expect(appended.priority).toBe(50);
    expect(appended.status).toBe("new");
    expect(appended.title).toBe("Background job done");
    expect(appended.summary).toBe("Summary of what happened.");
    expect(appended.urgency).toBe("medium");
    // The button in the inbox detail panel navigates to the source
    // conversation that emitted the notification, not the conversation the
    // notification pipeline spawned to handle it.
    expect(appended.conversationId).toBe("conv-source-1");
    expect(typeof appended.timestamp).toBe("string");
    expect(appended.createdAt).toBe(appended.timestamp);
  });

  test("non-background conversation with no async hint returns null and does not write", async () => {
    seedConversation("standard");
    const signal = makeSignal({
      attentionHints: {
        requiresAction: false,
        urgency: "low",
        isAsyncBackground: false,
        visibleInSourceNow: true,
      },
    });

    const item = await writeNotificationInboxItemForSignal(
      signal,
      makeDecision(),
    );

    expect(item).toBeNull();
    expect(readNotificationInbox().items).toHaveLength(0);
  });

  test("chat assistant reply mirrors an interactive conversation into the notification inbox", async () => {
    // A chat reply can be delivered as an APNs push after
    // the user leaves an ordinary conversation. It must remain referenceable
    // from the notifications bell without changing its delivery policy.
    seedConversation("standard");
    const signal = makeSignal({
      sourceChannel: "cadet",
      sourceEventName: "chat.assistant_reply",
      contextPayload: {
        requestedTitle: "Project planning",
        requestedMessage: "The deployment completed successfully.",
      },
      attentionHints: {
        requiresAction: false,
        urgency: "medium",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
    });
    const decision = makeDecision({
      selectedChannels: ["platform"],
      renderedCopy: {
        platform: {
          title: "Project planning",
          body: "The deployment completed successfully.",
        },
      },
    });

    const item = await writeNotificationInboxItemForSignal(
      signal,
      decision,
      makeCadetDelivery(),
    );

    expect(item).not.toBeNull();
    expect(readNotificationInbox().items).toHaveLength(1);
    expect(readNotificationInbox().items[0]!.title).toBe("Project planning");
    expect(readNotificationInbox().items[0]!.summary).toBe(
      "The deployment completed successfully.",
    );
    expect(readNotificationInbox().items[0]!.conversationId).toBe(
      "conv-source-1",
    );
    expect(
      readNotificationInbox().items[0]!.metadata
        ?.notificationConversationMessageId,
    ).toBeUndefined();
    expect(appended()).toEqual([]);
    expect(messagesInvalidated).toEqual([]);
  });

  test("isAsyncBackground hint writes even when sourceContextId does not resolve", async () => {
    // Source lookup throws — treated as non-navigable, so the item lands
    // without a `conversationId` and the "Go to Thread" button hides on the
    // client. The async-background hint still forces the mirror.
    getSqlite().exec("CREATE TEMP TABLE conversations (unavailable TEXT)");
    const signal = makeSignal({
      sourceContextId: "not-a-conversation-id",
      attentionHints: {
        requiresAction: false,
        urgency: "high",
        isAsyncBackground: true,
        visibleInSourceNow: false,
      },
    });
    const decision = makeDecision({
      renderedCopy: {
        cadet: { title: "Async title", body: "Async body" },
      },
    });

    const item = await writeNotificationInboxItemForSignal(signal, decision);

    expect(item).not.toBeNull();
    expect(readNotificationInbox().items).toHaveLength(1);
    expect(readNotificationInbox().items[0]!.urgency).toBe("high");
    expect(readNotificationInbox().items[0]!.conversationId).toBeUndefined();
  });

  test("assistant_tool source mirrors to the notification inbox even without a background conversation or async hint", async () => {
    // Regression: the `notifications send` CLI/skill emits with
    // `sourceChannel: "assistant_tool"`, a synthetic `cli-<ts>` source
    // context id that does not resolve to a conversation, and
    // `isAsyncBackground: false`. The assistant_tool channel forces the
    // mirror; the source-id lookup misses so the item lands without a
    // `conversationId` and the "Go to Thread" button hides on the client.

    const signal = makeSignal({
      sourceChannel: "assistant_tool",
      sourceEventName: "assistant.share",
      sourceContextId: "cli-12345",
      contextPayload: { title: "Shared from CLI" },
      attentionHints: {
        requiresAction: false,
        urgency: "low",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
    });
    const decision = makeDecision({
      renderedCopy: {
        cadet: { title: "Shared from CLI", body: "Body from CLI share" },
      },
    });

    const item = await writeNotificationInboxItemForSignal(signal, decision);

    expect(item).not.toBeNull();
    expect(readNotificationInbox().items).toHaveLength(1);
    expect(readNotificationInbox().items[0]!.title).toBe("Shared from CLI");
    expect(readNotificationInbox().items[0]!.noteworthy).toBe(true);
    expect(readNotificationInbox().items[0]!.conversationId).toBeUndefined();
  });

  test("assistant_tool source skips the automatic inbox entry when channelAllowlist omits cadet", async () => {
    const signal = makeSignal({
      sourceChannel: "assistant_tool",
      sourceEventName: "assistant.share",
      sourceContextId: "cli-12345",
      contextPayload: {
        title: "Telegram only",
        channelAllowlist: ["telegram"],
      },
      attentionHints: {
        requiresAction: false,
        urgency: "critical",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
    });
    const decision = makeDecision({
      selectedChannels: ["telegram"],
      renderedCopy: {
        telegram: { title: "Telegram only", body: "Alarm body" },
      },
    });

    const item = await writeNotificationInboxItemForSignal(signal, decision);

    expect(item).toBeNull();
    expect(readNotificationInbox().items).toHaveLength(0);
  });

  test("assistant_tool source still mirrors when channelAllowlist includes cadet", async () => {
    const signal = makeSignal({
      sourceChannel: "assistant_tool",
      sourceEventName: "assistant.share",
      sourceContextId: "cli-12345",
      contextPayload: {
        title: "Inbox and telegram",
        channelAllowlist: ["cadet", "telegram"],
      },
    });
    const decision = makeDecision({
      selectedChannels: ["cadet", "telegram"],
      renderedCopy: {
        cadet: { title: "Inbox and telegram", body: "Shared body" },
      },
    });

    const item = await writeNotificationInboxItemForSignal(signal, decision);

    expect(item).not.toBeNull();
    expect(readNotificationInbox().items).toHaveLength(1);
  });

  test("assistant_tool exclusive allowlist still mirrors when isAsyncBackground is set", async () => {
    const signal = makeSignal({
      sourceChannel: "assistant_tool",
      sourceEventName: "assistant.share",
      sourceContextId: "cli-12345",
      contextPayload: {
        title: "Background telegram",
        channelAllowlist: ["telegram"],
      },
      attentionHints: {
        requiresAction: false,
        urgency: "low",
        isAsyncBackground: true,
        visibleInSourceNow: false,
      },
    });
    const decision = makeDecision({
      selectedChannels: ["telegram"],
      renderedCopy: {
        telegram: { title: "Background telegram", body: "Still a feed item" },
      },
    });

    const item = await writeNotificationInboxItemForSignal(signal, decision);

    expect(item).not.toBeNull();
    expect(readNotificationInbox().items).toHaveLength(1);
    expect(readNotificationInbox().items[0]!.noteworthy).toBe(true);
    expect(readNotificationInbox().items[0]!.conversationId).toBeUndefined();
  });

  test("source conversation id does not propagate when the lookup misses", async () => {
    // When `sourceContextId` does not resolve to a real conversation row
    // (e.g. scheduler job id, watcher event id), the item is still mirrored
    // via the `isAsyncBackground` hint but `conversationId` stays undefined
    // so the client hides the "Go to Thread" affordance.

    const signal = makeSignal({
      sourceContextId: "scheduler-job-42",
      attentionHints: {
        requiresAction: false,
        urgency: "medium",
        isAsyncBackground: true,
        visibleInSourceNow: false,
      },
    });
    const decision = makeDecision({
      renderedCopy: {
        cadet: { title: "Routed title", body: "Routed body" },
      },
    });

    const item = await writeNotificationInboxItemForSignal(signal, decision);

    expect(item?.conversationId).toBeUndefined();
    expect(readNotificationInbox().items[0]!.conversationId).toBeUndefined();
  });

  test("falls back to the paired delivery conversation when sourceContextId does not resolve", async () => {
    // Regression: producers whose `sourceContextId` is a sentinel string
    // (heartbeat startup `"heartbeat"`, credential health `connectionId`,
    // watcher `watcher-<ts>`, scheduler retries-exhausted `jobId`, sweep
    // job id) never resolve via `getConversation`. The notification
    // broadcaster pairs each cadet delivery with a real conversation
    // before the notification-inbox write runs, so the caller threads that paired
    // id through as the fallback — the "Go to Convo" button now points at
    // the conversation the notification was actually delivered into.

    const signal = makeSignal({
      sourceChannel: "assistant_tool",
      sourceEventName: "assistant.share",
      sourceContextId: "watcher-1700000000",
      contextPayload: { title: "Watcher alert" },
      attentionHints: {
        requiresAction: false,
        urgency: "medium",
        isAsyncBackground: true,
        visibleInSourceNow: false,
      },
    });
    const decision = makeDecision({
      renderedCopy: {
        cadet: { title: "Watcher alert", body: "Watcher body" },
      },
    });

    const item = await writeNotificationInboxItemForSignal(
      signal,
      decision,
      makeCadetDelivery({ conversationId: "paired-delivery-conv-id" }),
    );

    expect(item).not.toBeNull();
    expect(readNotificationInbox().items).toHaveLength(1);
    expect(readNotificationInbox().items[0]!.conversationId).toBe(
      "paired-delivery-conv-id",
    );
  });

  describe("body append into the feed item's conversation", () => {
    test("appends the card summary when no cadet conversation was paired", async () => {
      // The Slack/Telegram-only routing case: nothing paired a cadet
      // conversation, so this seam is the only writer that can put the body
      // where the card's button points.
      seedConversation("background");
      const signal = makeSignal({
        contextPayload: { title: "Nightly briefing" },
      });
      const decision = makeDecision({
        selectedChannels: ["telegram"],
        renderedCopy: {
          telegram: { title: "Nightly briefing", body: "Three things today." },
        },
      });

      const item = await writeNotificationInboxItemForSignal(signal, decision);

      expect(item?.conversationId).toBe("conv-source-1");
      expect(appended()).toHaveLength(1);
      expect(queuedMessages()).not.toContain(appended()[0]!.id);
      expect(appended()[0]).toMatchObject({
        conversationId: "conv-source-1",
        role: "assistant",
        content: "Three things today.",
      });
      expect(item?.metadata?.notificationConversationMessageId).toBe(
        appended()[0]!.id,
      );
      // A client with the conversation open refetches only on the messages
      // tag; `addMessage` publishes the metadata tag alone.
      expect(messagesInvalidated).toEqual([
        "conversation:conv-source-1:messages",
      ]);
    });

    test("writes exactly the summary the card renders", async () => {
      // The button's promise is that the conversation holds what the card
      // shows, so the two read from the same resolved text.
      seedConversation("background");
      const signal = makeSignal();
      const decision = makeDecision({
        selectedChannels: ["slack"],
        renderedCopy: {
          slack: {
            title: "Digest",
            body: "Short popup line.",
            conversationSeedMessage:
              "**Digest**\n\n- First item\n- Second item",
          },
        },
      });

      const item = await writeNotificationInboxItemForSignal(signal, decision);

      expect(appended()[0]!.content).toBe(item!.summary);
      expect(appended()[0]!.content).toBe(
        "**Digest**\n\n- First item\n- Second item",
      );
    });

    test("records the paired row when cadet already wrote the body", async () => {
      // `pairDeliveryWithConversation` wrote the body, so nothing is written
      // again here, but the card still records the row so an edit can reach it
      // when the delivery walk does not.
      seedConversation("background");
      const signal = makeSignal();
      const decision = makeDecision({
        selectedChannels: ["cadet"],
        renderedCopy: {
          cadet: { title: "Nightly briefing", body: "Three things today." },
        },
      });

      const item = await writeNotificationInboxItemForSignal(
        signal,
        decision,
        makeCadetDelivery(),
      );

      expect(item?.conversationId).toBe("conv-source-1");
      expect(appended()).toHaveLength(0);
      expect(item?.metadata?.notificationConversationMessageId).toBe(
        "msg-paired",
      );
    });

    test("skips the append when a sentinel source context leaves no target", async () => {
      // No resolvable conversation means the client hides the button, so
      // there is nothing to keep honest.

      const signal = makeSignal({
        sourceContextId: "job-1700000000",
        attentionHints: {
          requiresAction: false,
          urgency: "medium",
          isAsyncBackground: true,
          visibleInSourceNow: false,
        },
      });
      const decision = makeDecision({
        selectedChannels: ["telegram"],
        renderedCopy: {
          telegram: { title: "Retries exhausted", body: "Gave up after 3." },
        },
      });

      const item = await writeNotificationInboxItemForSignal(signal, decision);

      expect(item).not.toBeNull();
      expect(item?.conversationId).toBeUndefined();
      expect(appended()).toHaveLength(0);
    });

    test("a failed message write leaves the persisted feed item intact", async () => {
      seedConversation("background");
      getSqlite().exec(
        "CREATE TEMP TRIGGER block_message BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'unavailable');END",
      );
      const signal = makeSignal();
      const decision = makeDecision({
        selectedChannels: ["telegram"],
        renderedCopy: {
          telegram: { title: "Nightly briefing", body: "Three things today." },
        },
      });

      const item = await writeNotificationInboxItemForSignal(signal, decision);

      expect(item).not.toBeNull();
      expect(readNotificationInbox().items).toHaveLength(1);
      expect(appended()).toHaveLength(0);
      expect(item?.metadata?.notificationConversationMessageId).toBeUndefined();
    });

    test("records the paired row when the cadet delivery failed", async () => {
      // The row exists whatever the delivery reported, and a failed delivery
      // is exactly the case the edit path's delivery walk skips.
      seedConversation("background");
      const signal = makeSignal();
      const decision = makeDecision({
        selectedChannels: ["cadet"],
        renderedCopy: {
          cadet: { title: "Nightly briefing", body: "Three things today." },
        },
      });

      const item = await writeNotificationInboxItemForSignal(
        signal,
        decision,
        makeCadetDelivery({ status: "failed", messageId: "msg-paired" }),
      );

      expect(item?.metadata?.notificationConversationMessageId).toBe(
        "msg-paired",
      );
      // The row already exists, so nothing is written a second time.
      expect(appended()).toHaveLength(0);
    });

    test("records nothing when the paired row sits outside the card's conversation", async () => {
      // Guardian producers pair a fresh conversation rather than the one the
      // card opens, so its row is not the card's to rewrite.
      seedConversation("background");
      const signal = makeSignal();
      const decision = makeDecision({
        selectedChannels: ["cadet"],
        renderedCopy: {
          cadet: { title: "Approval needed", body: "Allow this?" },
        },
      });

      const item = await writeNotificationInboxItemForSignal(
        signal,
        decision,
        makeCadetDelivery({
          conversationId: "conv-guardian-request",
          messageId: "msg-guardian",
        }),
      );

      expect(item?.conversationId).toBe("conv-source-1");
      expect(item?.metadata?.notificationConversationMessageId).toBeUndefined();
      expect(appended()).toHaveLength(0);
    });

    test("records the paired row when it backs a sentinel card", async () => {
      // A sentinel `sourceContextId` puts the paired conversation behind the
      // button, so its row is the one the card carries.

      const signal = makeSignal({
        sourceContextId: "job-1700000000",
        attentionHints: {
          requiresAction: false,
          urgency: "medium",
          isAsyncBackground: true,
          visibleInSourceNow: false,
        },
      });
      const decision = makeDecision({
        selectedChannels: ["cadet"],
        renderedCopy: {
          cadet: { title: "Retries exhausted", body: "Gave up after 3." },
        },
      });

      const item = await writeNotificationInboxItemForSignal(
        signal,
        decision,
        makeCadetDelivery({ conversationId: "conv-paired", messageId: "m-p" }),
      );

      expect(item?.conversationId).toBe("conv-paired");
      expect(item?.metadata?.notificationConversationMessageId).toBe("m-p");
    });

    test("strips a producer-supplied handle from the card metadata", async () => {
      // `contextPayload` reaches the card verbatim, and this key addresses a
      // row for rewriting, so a producer must not be able to set it.
      seedConversation("background");
      const signal = makeSignal({
        contextPayload: {
          title: "Nightly briefing",
          notificationConversationMessageId: "msg-somebody-elses",
        },
      });
      const decision = makeDecision({
        selectedChannels: ["cadet"],
        renderedCopy: {
          cadet: { title: "Nightly briefing", body: "Three things today." },
        },
      });

      const item = await writeNotificationInboxItemForSignal(
        signal,
        decision,
        makeCadetDelivery(),
      );

      expect(item?.metadata?.notificationConversationMessageId).toBe(
        "msg-paired",
      );
    });

    test("drops a producer-supplied handle when the card records none", async () => {
      seedConversation("background");
      const signal = makeSignal({
        contextPayload: {
          title: "Approval needed",
          notificationConversationMessageId: "msg-somebody-elses",
        },
      });
      const decision = makeDecision({
        selectedChannels: ["cadet"],
        renderedCopy: {
          cadet: { title: "Approval needed", body: "Allow this?" },
        },
      });

      const item = await writeNotificationInboxItemForSignal(
        signal,
        decision,
        makeCadetDelivery({ conversationId: "conv-guardian-request" }),
      );

      expect(item?.metadata?.notificationConversationMessageId).toBeUndefined();
    });

    test("a producer-supplied handle never displaces the real one", async () => {
      seedConversation("background");
      const signal = makeSignal({
        contextPayload: {
          title: "Nightly briefing",
          notificationConversationMessageId: "msg-somebody-elses",
        },
      });
      const decision = makeDecision({
        selectedChannels: ["telegram"],
        renderedCopy: {
          telegram: { title: "Nightly briefing", body: "Three things today." },
        },
      });

      const item = await writeNotificationInboxItemForSignal(signal, decision);

      expect(item?.metadata?.notificationConversationMessageId).toBe(
        appended()[0]!.id,
      );
    });

    test("preserves producer metadata alongside the message handle", async () => {
      seedConversation("background");
      const signal = makeSignal({
        contextPayload: { title: "Nightly briefing", scheduleId: "sched-7" },
      });
      const decision = makeDecision({
        selectedChannels: ["telegram"],
        renderedCopy: {
          telegram: { title: "Nightly briefing", body: "Three things today." },
        },
      });

      const item = await writeNotificationInboxItemForSignal(signal, decision);

      expect(item?.metadata).toMatchObject({
        title: "Nightly briefing",
        scheduleId: "sched-7",
        notificationConversationMessageId: appended()[0]!.id,
      });
    });
  });

  describe("updateFeedItemConversationMessage", () => {
    function makeItem(metadata?: Record<string, unknown>): FeedItem {
      return {
        id: "notif:sig-test-1",
        type: "notification",
        priority: 50,
        title: "Nightly briefing",
        summary: "Three things today.",
        timestamp: "2026-08-19T00:00:00.000Z",
        createdAt: "2026-08-19T00:00:00.000Z",
        status: "new",
        category: "scheduling",
        noteworthy: false,
        fromAssistant: false,
        conversationId: "conv-source-1",
        ...(metadata ? { metadata } : {}),
      };
    }

    test("rewrites the message the card owns", () => {
      seedHistory("conv-source-1", [
        { id: "msg-9", role: "assistant", content: "original" },
      ]);

      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
      );

      expect(rewritten).toBe(true);
      expect(rewrites()).toEqual([
        { messageId: "msg-9", content: "Four things now." },
      ]);
      expect(messagesInvalidated).toEqual([
        "conversation:conv-source-1:messages",
      ]);
    });

    test("reports no rewrite when the card owns no message", () => {
      // The cadet-delivered case: the delivery row carries the handle and
      // the adapter rewrites it, so there is nothing to do here.
      const rewritten = updateFeedItemConversationMessage(
        makeItem({ scheduleId: "sched-7" }),
        "Four things now.",
      );

      expect(rewritten).toBe(false);
      expect(rewrites()).toHaveLength(0);
    });

    test("refuses a handle addressing a row outside the card's conversation", () => {
      // Nothing should be able to point the rewrite at an unrelated message.
      seedHistory("conv-somebody-elses", [
        { id: "msg-9", role: "assistant", content: "original" },
      ]);

      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
      );

      expect(rewritten).toBe(false);
      expect(rewrites()).toHaveLength(0);
    });

    test("refuses a handle whose row no longer exists", () => {
      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
      );

      expect(rewritten).toBe(false);
      expect(rewrites()).toHaveLength(0);
    });

    test("stands down when the delivery walk already rewrote the row", () => {
      seedHistory("conv-source-1", [
        { id: "msg-9", role: "assistant", content: "original" },
      ]);

      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
        new Set(["msg-9"]),
      );

      expect(rewritten).toBe(false);
      expect(rewrites()).toHaveLength(0);
    });

    test("rewrites when the walk touched some other row", () => {
      seedHistory("conv-source-1", [
        { id: "msg-9", role: "assistant", content: "original" },
      ]);

      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
        new Set(["1700000000.0001"]),
      );

      expect(rewritten).toBe(true);
      expect(rewrites()).toHaveLength(1);
    });

    test("reports no rewrite when the ownership lookup throws", () => {
      // The edit has already patched the feed and run the channel updates by
      // the time this runs, so a store that cannot answer must not abort it.
      seedHistory("conv-source-1", [
        { id: "msg-9", role: "assistant", content: "original" },
      ]);
      getSqlite().exec("CREATE TEMP TABLE messages (unavailable TEXT)");

      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
      );

      expect(rewritten).toBe(false);
      expect(rewrites()).toHaveLength(0);
    });

    test("reports no rewrite when the store write throws", () => {
      seedHistory("conv-source-1", [
        { id: "msg-9", role: "assistant", content: "original" },
      ]);
      getSqlite().exec(
        "CREATE TEMP TRIGGER block_message BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT,'unavailable');END",
      );

      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
      );

      expect(rewritten).toBe(false);
    });
  });
});
