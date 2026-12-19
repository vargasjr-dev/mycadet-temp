import { beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { FeedItem } from "../api/responses/notification-inbox.js";
import type { NotificationSignal } from "./signal.js";
import type {
  NotificationDecision,
  NotificationDeliveryResult,
} from "./types.js";

// ── Module mocks ───────────────────────────────────────────────────────
//
// `mock.module` is hoisted, so these intercepts apply before the module
// under test resolves its imports. Closures over the module-scoped
// arrays/flag below let each test reset state via `beforeEach` and
// inspect captured calls afterwards.

const appendCalls: FeedItem[] = [];
const conversationLookups: string[] = [];
const messageAppends: Array<{
  conversationId: string;
  role: string;
  content: string;
  options?: { skipIndexing?: boolean; skipResurface?: boolean };
}> = [];
const messageRewrites: Array<{ messageId: string; content: string }> = [];
/** messageId -> the conversation it belongs to, for the scoped lookup. */
const messageOwners = new Map<string, string>();
let conversationRow: { conversationType: string } | null = null;
/**
 * Rows for specific ids, consulted before the catch-all `conversationRow`,
 * so a test can hand the signal's source and the delivery's paired
 * conversation different shapes.
 */
const conversationRowsById = new Map<
  string,
  { conversationType: string; source?: string }
>();
let conversationLookupShouldThrow = false;
let messageAppendShouldThrow = false;
let messageRewriteShouldThrow = false;
let messageLookupShouldThrow = false;

let feedItemSchemaShouldReject = false;
const messagesInvalidated: string[] = [];

mock.module("../runtime/sync/resource-sync-events.js", () => ({
  publishConversationMessagesChanged: (conversationId: string) => {
    messagesInvalidated.push(conversationId);
  },
}));

// Both factories spread the actual module: the module under test reaches
// inbox-store through `guardian-feed-projection` too, and the real
// inbox-store needs `parseFeedFile` from legacy-inbox, so a partial factory
// would fail at import time on any export it omitted. The schema rejection
// seam sits on `api/responses/notification-inbox.js` — the module the code under test now
// imports its schemas from.
const actualInbox = await import("../api/responses/notification-inbox.js");
mock.module("../api/responses/notification-inbox.js", () => ({
  ...actualInbox,
  FeedItemSchema: {
    ...actualInbox.FeedItemSchema,
    parse: (item: unknown) => {
      if (feedItemSchemaShouldReject) {
        throw new Error("simulated schema rejection");
      }
      return item;
    },
  },
}));

const actualFeedWriter = await import("./inbox-store.js");
mock.module("./inbox-store.js", () => ({
  ...actualFeedWriter,
  appendFeedItem: async (item: FeedItem) => {
    appendCalls.push(item);
  },
}));

mock.module("../persistence/conversation-crud.js", () => ({
  getConversation: (id: string) => {
    conversationLookups.push(id);
    if (conversationLookupShouldThrow) {
      throw new Error("simulated conversation lookup failure");
    }
    return conversationRowsById.get(id) ?? conversationRow;
  },
  addMessage: async (
    conversationId: string,
    role: string,
    content: string,
    options?: { skipIndexing?: boolean; skipResurface?: boolean },
  ) => {
    if (messageAppendShouldThrow) {
      throw new Error("simulated message write failure");
    }
    messageAppends.push({ conversationId, role, content, options });
    return { id: `msg-${messageAppends.length}` };
  },
  getMessageById: (messageId: string, conversationId?: string) => {
    if (messageLookupShouldThrow) {
      throw new Error("simulated message lookup failure");
    }
    const owner = messageOwners.get(messageId);
    if (!owner || (conversationId && owner !== conversationId)) {
      return null;
    }
    return { id: messageId, conversationId: owner };
  },
  updateMessageContent: (messageId: string, content: string) => {
    if (messageRewriteShouldThrow) {
      throw new Error("simulated message rewrite failure");
    }
    messageRewrites.push({ messageId, content });
  },
  reserveMessage: mock(async () => ({ id: "msg-reserve" })),
}));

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
  appendCalls.length = 0;
  conversationLookups.length = 0;
  messageAppends.length = 0;
  messageRewrites.length = 0;
  messageOwners.clear();
  conversationRow = null;
  conversationRowsById.clear();
  conversationLookupShouldThrow = false;
  messageAppendShouldThrow = false;
  messageRewriteShouldThrow = false;
  messageLookupShouldThrow = false;
  feedItemSchemaShouldReject = false;
  messagesInvalidated.length = 0;
});

describe("writeNotificationInboxItemForSignal", () => {
  test.each([undefined, "sent", "failed", "skipped"] as const)(
    "recipient-owned completion stays out of the shared feed with delivery %s",
    async (status) => {
      conversationRowsById.set("conv-source", { conversationType: "standard" });
      conversationRowsById.set("conv-result", {
        conversationType: "background",
      });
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
      expect(appendCalls).toEqual([]);
      expect(messageAppends).toEqual([]);
      expect(messagesInvalidated).toEqual([]);
    },
  );

  test.each([null, {}, { recipientPrincipalId: "principal-1" }])(
    "malformed completion ownership cannot fall back to the assistant-wide feed (%j)",
    async (completion) => {
      conversationRow = { conversationType: "background" };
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
      expect(appendCalls).toEqual([]);
      expect(messageAppends).toEqual([]);
    },
  );

  test("background conversation signal writes a feed item with payload title + rendered body", async () => {
    conversationRow = { conversationType: "background" };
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

    expect(conversationLookups).toEqual(["conv-source-1"]);
    expect(item).not.toBeNull();
    expect(appendCalls).toHaveLength(1);
    const appended = appendCalls[0]!;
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
    conversationRow = { conversationType: "standard" };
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
    expect(appendCalls).toHaveLength(0);
  });

  test("chat assistant reply mirrors an interactive conversation into the notification inbox", async () => {
    // A chat reply can be delivered as an APNs push after
    // the user leaves an ordinary conversation. It must remain referenceable
    // from the notifications bell without changing its delivery policy.
    conversationRow = { conversationType: "standard" };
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
    expect(appendCalls).toHaveLength(1);
    expect(appendCalls[0]!.title).toBe("Project planning");
    expect(appendCalls[0]!.summary).toBe(
      "The deployment completed successfully.",
    );
    expect(appendCalls[0]!.conversationId).toBe("conv-source-1");
    expect(
      appendCalls[0]!.metadata?.notificationConversationMessageId,
    ).toBeUndefined();
    expect(messageAppends).toEqual([]);
    expect(messagesInvalidated).toEqual([]);
    expect(conversationLookups).toEqual(["conv-source-1"]);
  });

  test("isAsyncBackground hint writes even when sourceContextId does not resolve", async () => {
    // Source lookup throws — treated as non-navigable, so the item lands
    // without a `conversationId` and the "Go to Thread" button hides on the
    // client. The async-background hint still forces the mirror.
    conversationLookupShouldThrow = true;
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
    expect(appendCalls).toHaveLength(1);
    expect(appendCalls[0]!.urgency).toBe("high");
    expect(appendCalls[0]!.conversationId).toBeUndefined();
    expect(conversationLookups).toEqual(["not-a-conversation-id"]);
  });

  test("assistant_tool source mirrors to the notification inbox even without a background conversation or async hint", async () => {
    // Regression: the `notifications send` CLI/skill emits with
    // `sourceChannel: "assistant_tool"`, a synthetic `cli-<ts>` source
    // context id that does not resolve to a conversation, and
    // `isAsyncBackground: false`. The assistant_tool channel forces the
    // mirror; the source-id lookup misses so the item lands without a
    // `conversationId` and the "Go to Thread" button hides on the client.
    conversationRow = null;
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
    expect(appendCalls).toHaveLength(1);
    expect(appendCalls[0]!.title).toBe("Shared from CLI");
    expect(appendCalls[0]!.noteworthy).toBe(true);
    expect(appendCalls[0]!.conversationId).toBeUndefined();
    expect(conversationLookups).toEqual(["cli-12345"]);
  });

  test("assistant_tool source skips the automatic inbox entry when channelAllowlist omits cadet", async () => {
    conversationRow = null;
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
    expect(appendCalls).toHaveLength(0);
  });

  test("assistant_tool source still mirrors when channelAllowlist includes cadet", async () => {
    conversationRow = null;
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
    expect(appendCalls).toHaveLength(1);
  });

  test("assistant_tool exclusive allowlist still mirrors when isAsyncBackground is set", async () => {
    conversationRow = null;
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
    expect(appendCalls).toHaveLength(1);
    expect(appendCalls[0]!.noteworthy).toBe(true);
    expect(appendCalls[0]!.conversationId).toBeUndefined();
    expect(conversationLookups).toEqual(["cli-12345"]);
  });

  test("source conversation id does not propagate when the lookup misses", async () => {
    // When `sourceContextId` does not resolve to a real conversation row
    // (e.g. scheduler job id, watcher event id), the item is still mirrored
    // via the `isAsyncBackground` hint but `conversationId` stays undefined
    // so the client hides the "Go to Thread" affordance.
    conversationRow = null;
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
    expect(appendCalls[0]!.conversationId).toBeUndefined();
    expect(conversationLookups).toEqual(["scheduler-job-42"]);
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
    conversationRow = null;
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
    expect(appendCalls).toHaveLength(1);
    expect(appendCalls[0]!.conversationId).toBe("paired-delivery-conv-id");
  });

  describe("body append into the feed item's conversation", () => {
    test("appends the card summary when no cadet conversation was paired", async () => {
      // The Slack/Telegram-only routing case: nothing paired a cadet
      // conversation, so this seam is the only writer that can put the body
      // where the card's button points.
      conversationRow = { conversationType: "background" };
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
      expect(messageAppends).toHaveLength(1);
      expect(messageAppends[0]).toMatchObject({
        conversationId: "conv-source-1",
        role: "assistant",
        content: "Three things today.",
        options: { skipIndexing: true },
      });
      expect(item?.metadata?.notificationConversationMessageId).toBe("msg-1");
      // A client with the conversation open refetches only on the messages
      // tag; `addMessage` publishes the metadata tag alone.
      expect(messagesInvalidated).toEqual(["conv-source-1"]);
    });

    test("writes exactly the summary the card renders", async () => {
      // The button's promise is that the conversation holds what the card
      // shows, so the two read from the same resolved text.
      conversationRow = { conversationType: "background" };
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

      expect(messageAppends[0]!.content).toBe(item!.summary);
      expect(messageAppends[0]!.content).toBe(
        "**Digest**\n\n- First item\n- Second item",
      );
    });

    test("records the paired row when cadet already wrote the body", async () => {
      // `pairDeliveryWithConversation` wrote the body, so nothing is written
      // again here, but the card still records the row so an edit can reach it
      // when the delivery walk does not.
      conversationRow = { conversationType: "background" };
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
      expect(messageAppends).toHaveLength(0);
      expect(item?.metadata?.notificationConversationMessageId).toBe(
        "msg-paired",
      );
    });

    test("skips the append when a sentinel source context leaves no target", async () => {
      // No resolvable conversation means the client hides the button, so
      // there is nothing to keep honest.
      conversationRow = null;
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
      expect(messageAppends).toHaveLength(0);
    });

    test("writes no message when the card is rejected", async () => {
      // The body only belongs in a conversation because a card sends the user
      // there, so a rejected card must not leave one behind.
      conversationRow = { conversationType: "background" };
      feedItemSchemaShouldReject = true;
      const signal = makeSignal();
      const decision = makeDecision({
        selectedChannels: ["telegram"],
        renderedCopy: {
          telegram: { title: "Nightly briefing", body: "Three things today." },
        },
      });

      const item = await writeNotificationInboxItemForSignal(signal, decision);

      expect(item).toBeNull();
      expect(appendCalls).toHaveLength(0);
      expect(messageAppends).toHaveLength(0);
      expect(messagesInvalidated).toHaveLength(0);
    });

    test("a failed message write leaves the persisted feed item intact", async () => {
      conversationRow = { conversationType: "background" };
      messageAppendShouldThrow = true;
      const signal = makeSignal();
      const decision = makeDecision({
        selectedChannels: ["telegram"],
        renderedCopy: {
          telegram: { title: "Nightly briefing", body: "Three things today." },
        },
      });

      const item = await writeNotificationInboxItemForSignal(signal, decision);

      expect(item).not.toBeNull();
      expect(appendCalls).toHaveLength(1);
      expect(messageAppends).toHaveLength(0);
      expect(item?.metadata?.notificationConversationMessageId).toBeUndefined();
    });

    test("records the paired row when the cadet delivery failed", async () => {
      // The row exists whatever the delivery reported, and a failed delivery
      // is exactly the case the edit path's delivery walk skips.
      conversationRow = { conversationType: "background" };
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
      expect(messageAppends).toHaveLength(0);
    });

    test("records nothing when the paired row sits outside the card's conversation", async () => {
      // Guardian producers pair a fresh conversation rather than the one the
      // card opens, so its row is not the card's to rewrite.
      conversationRow = { conversationType: "background" };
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
      expect(messageAppends).toHaveLength(0);
    });

    test("records the paired row when it backs a sentinel card", async () => {
      // A sentinel `sourceContextId` puts the paired conversation behind the
      // button, so its row is the one the card carries.
      conversationRow = null;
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
      conversationRow = { conversationType: "background" };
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
      conversationRow = { conversationType: "background" };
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
      conversationRow = { conversationType: "background" };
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

      expect(item?.metadata?.notificationConversationMessageId).toBe("msg-1");
    });

    test("preserves producer metadata alongside the message handle", async () => {
      conversationRow = { conversationType: "background" };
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
        notificationConversationMessageId: "msg-1",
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
      messageOwners.set("msg-9", "conv-source-1");

      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
      );

      expect(rewritten).toBe(true);
      expect(messageRewrites).toEqual([
        { messageId: "msg-9", content: "Four things now." },
      ]);
      expect(messagesInvalidated).toEqual(["conv-source-1"]);
    });

    test("reports no rewrite when the card owns no message", () => {
      // The cadet-delivered case: the delivery row carries the handle and
      // the adapter rewrites it, so there is nothing to do here.
      const rewritten = updateFeedItemConversationMessage(
        makeItem({ scheduleId: "sched-7" }),
        "Four things now.",
      );

      expect(rewritten).toBe(false);
      expect(messageRewrites).toHaveLength(0);
    });

    test("refuses a handle addressing a row outside the card's conversation", () => {
      // Nothing should be able to point the rewrite at an unrelated message.
      messageOwners.set("msg-9", "conv-somebody-elses");

      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
      );

      expect(rewritten).toBe(false);
      expect(messageRewrites).toHaveLength(0);
    });

    test("refuses a handle whose row no longer exists", () => {
      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
      );

      expect(rewritten).toBe(false);
      expect(messageRewrites).toHaveLength(0);
    });

    test("stands down when the delivery walk already rewrote the row", () => {
      messageOwners.set("msg-9", "conv-source-1");

      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
        new Set(["msg-9"]),
      );

      expect(rewritten).toBe(false);
      expect(messageRewrites).toHaveLength(0);
    });

    test("rewrites when the walk touched some other row", () => {
      messageOwners.set("msg-9", "conv-source-1");

      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
        new Set(["1700000000.0001"]),
      );

      expect(rewritten).toBe(true);
      expect(messageRewrites).toHaveLength(1);
    });

    test("reports no rewrite when the ownership lookup throws", () => {
      // The edit has already patched the feed and run the channel updates by
      // the time this runs, so a store that cannot answer must not abort it.
      messageOwners.set("msg-9", "conv-source-1");
      messageLookupShouldThrow = true;

      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
      );

      expect(rewritten).toBe(false);
      expect(messageRewrites).toHaveLength(0);
    });

    test("reports no rewrite when the store write throws", () => {
      messageOwners.set("msg-9", "conv-source-1");
      messageRewriteShouldThrow = true;

      const rewritten = updateFeedItemConversationMessage(
        makeItem({ notificationConversationMessageId: "msg-9" }),
        "Four things now.",
      );

      expect(rewritten).toBe(false);
    });
  });
});
