import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { eq } from "drizzle-orm";
import { z } from "zod";

import { handleChannelInbound } from "../../__tests__/helpers/channel-test-adapter.js";
import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { seedContactChannel } from "../../__tests__/helpers/seed-contact-channel.js";
import {
  loadRawConfig,
  saveRawConfig,
  setNestedValue,
} from "../../config/loader.js";
import type { Message } from "../../messaging/provider-types.js";
import {
  readSlackMetadata,
  readSlackMetadataFromMessageMetadata,
  type SlackMessageMetadata,
  writeSlackMetadata,
} from "../../messaging/providers/slack/message-metadata.js";
import { readProviderMetadata } from "../../messaging/read-provider-metadata.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { linkMessage, recordInbound } from "../../persistence/delivery-crud.js";
import { messages } from "../../persistence/schema/conversations.js";
import { _setDeleteLookupConfigForTests } from "./inbound-message-handler.js";

/**
 * Tests for delete propagation into stored messages.
 *
 * The gateway forwards delete events with `eventKind: "delete"` and
 * `sourceMetadata.messageId` set to the deleted message's ts. The daemon
 * marks the corresponding stored row's `slackMeta.deletedAt` while leaving
 * the `content` column untouched (audit retention; the renderer elides based
 * on the deletedAt marker).
 */

const capturedStringSchema = z.string();

const previousAuth = process.env.DISABLE_HTTP_AUTH;
process.env.DISABLE_HTTP_AUTH = "true";
afterAll(() => {
  if (previousAuth === undefined) {
    delete process.env.DISABLE_HTTP_AUTH;
  } else {
    process.env.DISABLE_HTTP_AUTH = previousAuth;
  }
});

// A client showing the conversation learns of the deletion through the
// messages-changed invalidation; capture it rather than opening the SSE hub.
const publishedConversationIds: string[] = [];
const syncEvents = await import("../sync/resource-sync-events.js");
const publishSpy = spyOn(
  syncEvents,
  "publishConversationMessagesChanged",
).mockImplementation((id) => {
  publishedConversationIds.push(id);
});
afterAll(() => publishSpy.mockRestore());

await initializeDb();

const TEST_BEARER_TOKEN = "test-token";
// Slack `message_deleted` events stamp the deleted message's original author
// as the actor (gateway: `event.previous_message.user`). The author must be a
// recognised member for the inbound ACL to admit the event — gating delete
// behind ACL is the contract under test.
const SLACK_DELETE_ACTOR_ID = "U_DELETE_ACTOR";
const SLACK_DELETE_ACTOR_DISPLAY_NAME = "Delete Actor";

function resetDeleteState(): void {
  publishedConversationIds.length = 0;
  const db = getDb();
  db.run("DELETE FROM channel_inbound_events");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
  db.run("DELETE FROM conversation_keys");
  db.run("DELETE FROM contact_channels");
  db.run("DELETE FROM contacts");
}

function seedActiveDeleteActor(externalChatId: string): void {
  seedContactChannel({
    sourceChannel: "slack",
    externalUserId: SLACK_DELETE_ACTOR_ID,
    externalChatId,
    status: "active",
    policy: "allow",
    displayName: SLACK_DELETE_ACTOR_DISPLAY_NAME,
  });
}

interface SeededMessage {
  conversationId: string;
  messageId: string;
  originalTs: string;
  externalChatId: string;
}

function seedSlackMessage(opts: {
  externalChatId: string;
  originalTs: string;
  content?: string;
  withSlackMeta?: boolean;
}): SeededMessage {
  const db = getDb();
  // Record the inbound event so channel_inbound_events has an entry
  // (sourceMessageId = ts for the lookup join).
  const inbound = recordInbound("slack", opts.externalChatId, opts.originalTs, {
    sourceMessageId: opts.originalTs,
  });

  const messageId = `msg-${opts.originalTs}`;
  const slackMeta = opts.withSlackMeta
    ? writeSlackMetadata({
        source: "slack",
        channelId: opts.externalChatId,
        channelTs: opts.originalTs,
        eventKind: "message",
        displayName: "Test User",
      })
    : undefined;
  const metadata = slackMeta
    ? JSON.stringify({
        userMessageChannel: "slack",
        userMessageInterface: "slack",
        slackMeta,
      })
    : JSON.stringify({
        userMessageChannel: "slack",
        userMessageInterface: "slack",
      });

  db.insert(messages)
    .values({
      id: messageId,
      conversationId: inbound.conversationId,
      role: "user",
      content: opts.content ?? "Original message text",
      createdAt: Date.now(),
      metadata,
    })
    .run();
  linkMessage(inbound.eventId, messageId);

  return {
    conversationId: inbound.conversationId,
    messageId,
    originalTs: opts.originalTs,
    externalChatId: opts.externalChatId,
  };
}

function buildSlackDeleteRequest(opts: {
  externalChatId: string;
  deletedTs: string;
  eventId?: string;
  actorExternalId?: string;
}): Request {
  const eventId = opts.eventId ?? `evt-del-${opts.deletedTs}`;
  return new Request("http://localhost:8080/channels/inbound", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Gateway-Origin": TEST_BEARER_TOKEN,
    },
    body: JSON.stringify({
      sourceChannel: "slack",
      interface: "slack",
      conversationExternalId: opts.externalChatId,
      // Delete events get a fresh externalMessageId per-event (PR 5).
      externalMessageId: eventId,
      content: "",
      callbackData: "message_deleted",
      actorExternalId: opts.actorExternalId ?? SLACK_DELETE_ACTOR_ID,
      sourceMetadata: {
        // The original (deleted) message's ts — the lookup key.
        messageId: opts.deletedTs,
      },
    }),
  });
}

describe("Discord delete propagation (unattributed)", () => {
  beforeEach(() => {
    resetDeleteState();
    _setDeleteLookupConfigForTests(2, 20);
  });

  test("an unattributed delete applies only to an ingested row, without ACL identity", async () => {
    // Discord's MESSAGE_DELETE names no actor, so the gateway forwards the
    // synthetic discord-system id with actorUnattributed stated. No member
    // exists for that id and no trust verdict rides the event; the delete
    // still applies, because the original's author cleared the ACL when the
    // message arrived and the stamp touches only that ingested row.
    const chatId = "999888777666555444";
    const originalId = "111222333444555001";
    const inbound = recordInbound("discord", chatId, originalId, {
      sourceMessageId: originalId,
    });
    const messageId = `msg-${originalId}`;
    getDb()
      .insert(messages)
      .values({
        id: messageId,
        conversationId: inbound.conversationId,
        role: "user",
        content: "A message someone later deleted",
        metadata: JSON.stringify({ userMessageChannel: "discord" }),
        createdAt: Date.now(),
      })
      .run();
    linkMessage(inbound.eventId, messageId);

    const req = new Request("http://localhost:8080/channels/inbound", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gateway-Origin": TEST_BEARER_TOKEN,
      },
      body: JSON.stringify({
        sourceChannel: "discord",
        interface: "discord",
        conversationExternalId: chatId,
        externalMessageId: `${originalId}:delete`,
        eventKind: "delete",
        content: "",
        actorExternalId: "discord-system",
        sourceMetadata: {
          messageId: originalId,
          actorUnattributed: true,
        },
      }),
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());

    expect(json.accepted).toBe(true);
    expect(json.deleted).toBe(true);

    const row = getDb()
      .select()
      .from(messages)
      .where(eq(messages.id, messageId))
      .get();
    expect(row!.content).toBe("A message someone later deleted");
    const neutral = readProviderMetadata(row!.metadata);
    expect(neutral).not.toBeNull();
    expect(neutral!.source).toBe("discord");
    expect(neutral!.deletedAt).toBeDefined();
  });

  test("deleting the assistant's own post stamps its row via the stored provider id", async () => {
    // A moderator removing the assistant's reply: the post opened no inbound
    // event, so resolution can only go through the provider id its row
    // carries (stamped at reserve, reconciled at delivery). The retry window
    // is not paid: no inbound event exists to wait on.
    const chatId = "999888777666555444";
    const sentId = "111222333444555777";
    const minted = recordInbound("discord", chatId, "evt-earlier-user-msg");
    const messageId = "assistant-reply-1";
    getDb()
      .insert(messages)
      .values({
        id: messageId,
        conversationId: minted.conversationId,
        role: "assistant",
        content: "The reply a moderator later removed",
        metadata: JSON.stringify({
          assistantMessageChannel: "discord",
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: chatId,
            messageId: sentId,
            eventKind: "message",
          }),
        }),
        createdAt: Date.now(),
      })
      .run();

    const req = new Request("http://localhost:8080/channels/inbound", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gateway-Origin": TEST_BEARER_TOKEN,
      },
      body: JSON.stringify({
        sourceChannel: "discord",
        interface: "discord",
        conversationExternalId: chatId,
        externalMessageId: `${sentId}:delete`,
        eventKind: "delete",
        content: "",
        actorExternalId: "discord-system",
        sourceMetadata: {
          messageId: sentId,
          actorUnattributed: true,
        },
      }),
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());

    expect(json.accepted).toBe(true);
    expect(json.deleted).toBe(true);
    expect(json.messageId).toBe(messageId);

    const row = getDb()
      .select()
      .from(messages)
      .where(eq(messages.id, messageId))
      .get();
    // Content survives: the stamp records loss of channel visibility, not an
    // erasure of what the assistant said.
    expect(row!.content).toBe("The reply a moderator later removed");
    const neutral = readProviderMetadata(row!.metadata);
    expect(neutral!.deletedAt).toBeDefined();
    expect(neutral!.messageId).toBe(sentId);
    expect(publishedConversationIds).toEqual([minted.conversationId]);
  });

  test("deleting one post of a split reply keeps the surviving posts live", async () => {
    const chatId = "999888777666555444";
    const minted = recordInbound("discord", chatId, "evt-split-seed");
    const primaryId = "111222333444555801";
    const additionalId = "111222333444555802";
    getDb()
      .insert(messages)
      .values({
        id: "assistant-split-reply",
        conversationId: minted.conversationId,
        role: "assistant",
        content: "part one and part two",
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: chatId,
            messageId: primaryId,
            additionalMessageIds: [additionalId],
            eventKind: "message",
          }),
        }),
        createdAt: Date.now(),
      })
      .run();

    const deleteReq = (postId: string) =>
      new Request("http://localhost:8080/channels/inbound", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gateway-Origin": TEST_BEARER_TOKEN,
        },
        body: JSON.stringify({
          sourceChannel: "discord",
          interface: "discord",
          conversationExternalId: chatId,
          externalMessageId: `${postId}:delete`,
          eventKind: "delete",
          content: "",
          actorExternalId: "discord-system",
          sourceMetadata: { messageId: postId, actorUnattributed: true },
        }),
      });

    // Deleting the ADDITIONAL post: tracked per id, the row stays visible.
    const first = await handleChannelInbound(
      deleteReq(additionalId),
      undefined,
      TEST_BEARER_TOKEN,
    );
    expect(jsonObjectSchema.parse(await first.json()).deleted).toBe(true);
    const afterFirst = readProviderMetadata(
      getDb()
        .select()
        .from(messages)
        .where(eq(messages.id, "assistant-split-reply"))
        .get()!.metadata,
    );
    expect(afterFirst!.deletedMessageIds).toEqual([additionalId]);
    expect(afterFirst!.deletedAt).toBeUndefined();

    // Deleting the PRIMARY post too: every post is gone, the row-level
    // marker lands.
    const second = await handleChannelInbound(
      deleteReq(primaryId),
      undefined,
      TEST_BEARER_TOKEN,
    );
    expect(jsonObjectSchema.parse(await second.json()).deleted).toBe(true);
    const afterSecond = readProviderMetadata(
      getDb()
        .select()
        .from(messages)
        .where(eq(messages.id, "assistant-split-reply"))
        .get()!.metadata,
    );
    expect(new Set(afterSecond!.deletedMessageIds)).toEqual(
      new Set([additionalId, primaryId]),
    );
    expect(afterSecond!.deletedAt).toBeDefined();
  });

  test("a delete racing the outbound id reconciliation resolves on retry", async () => {
    _setDeleteLookupConfigForTests(3, 30);
    const chatId = "999888777666555444";
    const sentId = "111222333444555803";
    const minted = recordInbound("discord", chatId, "evt-race-seed");
    // The pre-send stamp: the envelope names no id yet, exactly the state a
    // fast automated deletion races.
    getDb()
      .insert(messages)
      .values({
        id: "assistant-racing-reply",
        conversationId: minted.conversationId,
        role: "assistant",
        content: "posted a moment ago",
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: chatId,
            eventKind: "message",
          }),
        }),
        createdAt: Date.now(),
      })
      .run();
    // The post-send reconciliation lands while the delete lookup is in its
    // backoff window.
    setTimeout(() => {
      getDb()
        .update(messages)
        .set({
          metadata: JSON.stringify({
            providerMeta: JSON.stringify({
              source: "discord",
              conversationExternalId: chatId,
              messageId: sentId,
              eventKind: "message",
            }),
          }),
        })
        .where(eq(messages.id, "assistant-racing-reply"))
        .run();
    }, 45);

    const resp = await handleChannelInbound(
      new Request("http://localhost:8080/channels/inbound", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gateway-Origin": TEST_BEARER_TOKEN,
        },
        body: JSON.stringify({
          sourceChannel: "discord",
          interface: "discord",
          conversationExternalId: chatId,
          externalMessageId: `${sentId}:delete`,
          eventKind: "delete",
          content: "",
          actorExternalId: "discord-system",
          sourceMetadata: { messageId: sentId, actorUnattributed: true },
        }),
      }),
      undefined,
      TEST_BEARER_TOKEN,
    );
    expect(jsonObjectSchema.parse(await resp.json()).deleted).toBe(true);
    const meta = readProviderMetadata(
      getDb()
        .select()
        .from(messages)
        .where(eq(messages.id, "assistant-racing-reply"))
        .get()!.metadata,
    );
    expect(meta!.deletedAt).toBeDefined();
  });

  test("deleting an old post beyond the recency window resolves via the deep scan", async () => {
    const chatId = "999888777666555444";
    const oldId = "111222333444555804";
    const minted = recordInbound("discord", chatId, "evt-old-seed");
    const db = getDb();
    db.insert(messages)
      .values({
        id: "assistant-old-post",
        conversationId: minted.conversationId,
        role: "assistant",
        content: "an old reply",
        metadata: JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: chatId,
            messageId: oldId,
            eventKind: "message",
          }),
        }),
        createdAt: 1_000_000,
      })
      .run();
    // Bury it under more metadata-bearing rows than the recency-capped
    // reaction lookup examines.
    const insert = db.$client.prepare(
      `INSERT INTO messages (id, conversation_id, role, content, created_at, metadata)
       VALUES (?, ?, 'user', 'filler', ?, ?)`,
    );
    for (let i = 0; i < 450; i++) {
      insert.run(
        `filler-${i}`,
        minted.conversationId,
        2_000_000 + i,
        JSON.stringify({
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: chatId,
            messageId: `filler-post-${i}`,
            eventKind: "message",
          }),
        }),
      );
    }

    const resp = await handleChannelInbound(
      new Request("http://localhost:8080/channels/inbound", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gateway-Origin": TEST_BEARER_TOKEN,
        },
        body: JSON.stringify({
          sourceChannel: "discord",
          interface: "discord",
          conversationExternalId: chatId,
          externalMessageId: `${oldId}:delete`,
          eventKind: "delete",
          content: "",
          actorExternalId: "discord-system",
          sourceMetadata: { messageId: oldId, actorUnattributed: true },
        }),
      }),
      undefined,
      TEST_BEARER_TOKEN,
    );
    const json = jsonObjectSchema.parse(await resp.json());
    expect(json.deleted).toBe(true);
    expect(json.messageId).toBe("assistant-old-post");
  });

  test("an unattributed delete for a never-ingested message is a no-op", async () => {
    const req = new Request("http://localhost:8080/channels/inbound", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gateway-Origin": TEST_BEARER_TOKEN,
      },
      body: JSON.stringify({
        sourceChannel: "discord",
        interface: "discord",
        conversationExternalId: "999888777666555444",
        externalMessageId: "111222333444555002:delete",
        eventKind: "delete",
        content: "",
        actorExternalId: "discord-system",
        sourceMetadata: {
          messageId: "111222333444555002",
          actorUnattributed: true,
        },
      }),
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());

    expect(json.accepted).toBe(true);
    expect(json.deleted).toBe(false);
  });
});

describe("Slack delete propagation", () => {
  beforeEach(() => {
    resetDeleteState();
    seedActiveDeleteActor("C0123CHANNEL");
    // Keep the lookup retry-loop fast by default so the "no such message"
    // paths don't pay the full production backoff. The race-test below
    // overrides this to a longer delay so the first retry can observe
    // the deferred linkMessage.
    _setDeleteLookupConfigForTests(2, 20);
  });

  test("marks slackMeta.deletedAt and leaves content untouched", async () => {
    const seeded = seedSlackMessage({
      externalChatId: "C0123CHANNEL",
      originalTs: "1234.5678",
      content: "Original audited text",
      withSlackMeta: true,
    });

    const before = Date.now();
    const req = buildSlackDeleteRequest({
      externalChatId: seeded.externalChatId,
      deletedTs: seeded.originalTs,
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());
    const after = Date.now();

    expect(resp.status).toBe(200);
    expect(json.accepted).toBe(true);
    expect(json.deleted).toBe(true);
    expect(json.messageId).toBe(seeded.messageId);

    const db = getDb();
    const row = db
      .select()
      .from(messages)
      .where(eq(messages.id, seeded.messageId))
      .get();

    expect(row).toBeDefined();
    // Content column MUST be unchanged for audit.
    expect(row!.content).toBe("Original audited text");

    // Parent metadata still has its sibling keys intact.
    const parsed = jsonObjectSchema.parse(JSON.parse(row!.metadata!));
    expect(parsed.userMessageChannel).toBe("slack");
    expect(parsed.userMessageInterface).toBe("slack");
    expect(typeof parsed.slackMeta).toBe("string");

    // slackMeta.deletedAt is set to a recent timestamp.
    const slackMeta = readSlackMetadata(
      capturedStringSchema.parse(parsed.slackMeta),
    );
    expect(slackMeta).not.toBeNull();
    expect(slackMeta!.deletedAt).toBeDefined();
    expect(slackMeta!.deletedAt!).toBeGreaterThanOrEqual(before);
    expect(slackMeta!.deletedAt!).toBeLessThanOrEqual(after);
    // Existing slackMeta fields are preserved.
    expect(slackMeta!.channelId).toBe("C0123CHANNEL");
    expect(slackMeta!.channelTs).toBe("1234.5678");
    expect(slackMeta!.eventKind).toBe("message");
    expect(slackMeta!.displayName).toBe("Test User");
    // A client showing the conversation is told to refetch.
    expect(publishedConversationIds).toEqual([seeded.conversationId]);
  });

  test("deleting the assistant's own Slack post is recorded without an actor", async () => {
    // Slack names a deleted post's author and never who deleted it, so the
    // gateway forwards a deletion of the assistant's own post unattributed
    // (LUM-3521). The post opened no inbound event; the row resolves through
    // the `channelTs` its Slack envelope carries, and the stamp lands on
    // that envelope, where the Slack renderers read it.
    const chatId = "C0123CHANNEL";
    const postTs = "1725100000.000900";
    const minted = recordInbound("slack", chatId, "evt-earlier-user-msg");
    const messageId = "assistant-slack-reply-1";
    getDb()
      .insert(messages)
      .values({
        id: messageId,
        conversationId: minted.conversationId,
        role: "assistant",
        content: "The reply that was later deleted from the thread",
        metadata: JSON.stringify({
          assistantMessageChannel: "slack",
          slackMeta: writeSlackMetadata({
            source: "slack",
            channelId: chatId,
            channelTs: postTs,
            threadTs: "1725100000.000100",
            eventKind: "message",
          }),
        }),
        createdAt: Date.now(),
      })
      .run();

    const req = new Request("http://localhost:8080/channels/inbound", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gateway-Origin": TEST_BEARER_TOKEN,
      },
      body: JSON.stringify({
        sourceChannel: "slack",
        interface: "slack",
        conversationExternalId: chatId,
        externalMessageId: "evt-del-own-post",
        eventKind: "delete",
        content: "",
        actorExternalId: "slack-system",
        sourceMetadata: {
          messageId: postTs,
          threadId: "1725100000.000100",
          actorUnattributed: true,
        },
      }),
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());

    expect(json.accepted).toBe(true);
    expect(json.deleted).toBe(true);
    expect(json.messageId).toBe(messageId);

    const row = getDb()
      .select()
      .from(messages)
      .where(eq(messages.id, messageId))
      .get();
    // Content survives: the stamp records loss of channel visibility, not an
    // erasure of what the assistant said.
    expect(row!.content).toBe(
      "The reply that was later deleted from the thread",
    );
    const parsed = jsonObjectSchema.parse(JSON.parse(row!.metadata!));
    const slackMeta = readSlackMetadata(
      capturedStringSchema.parse(parsed.slackMeta),
    );
    expect(slackMeta!.deletedAt).toBeDefined();
    expect(slackMeta!.channelTs).toBe(postTs);
    expect(readProviderMetadata(row!.metadata)!.deletedAt).toBeDefined();
  });

  test("deleting the assistant's own Slack post stamps its neutral envelope per post", async () => {
    // A Slack reply row carries the neutral envelope every channel writes,
    // so its deletion takes the same per-post path as any channel's: the
    // gateway forwards the delete unattributed (Slack names the author,
    // never the deleter), the row resolves through the id its envelope
    // names, and the Slack renderers read the stamp through the Slack view.
    const chatId = "C0123CHANNEL";
    const postTs = "1725100000.000900";
    const minted = recordInbound("slack", chatId, "evt-earlier-user-msg");
    const messageId = "assistant-slack-reply-1";
    getDb()
      .insert(messages)
      .values({
        id: messageId,
        conversationId: minted.conversationId,
        role: "assistant",
        content: "The reply that was later deleted from the thread",
        metadata: JSON.stringify({
          assistantMessageChannel: "slack",
          providerMeta: JSON.stringify({
            source: "slack",
            conversationExternalId: chatId,
            messageId: postTs,
            threadId: "1725100000.000100",
            eventKind: "message",
            timestampTimezone: "America/New_York",
          }),
        }),
        createdAt: Date.now(),
      })
      .run();

    const req = new Request("http://localhost:8080/channels/inbound", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gateway-Origin": TEST_BEARER_TOKEN,
      },
      body: JSON.stringify({
        sourceChannel: "slack",
        interface: "slack",
        conversationExternalId: chatId,
        externalMessageId: "evt-del-own-post",
        eventKind: "delete",
        content: "",
        actorExternalId: "slack-system",
        sourceMetadata: {
          messageId: postTs,
          threadId: "1725100000.000100",
          actorUnattributed: true,
        },
      }),
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());
    expect(json.accepted).toBe(true);
    expect(json.deleted).toBe(true);
    expect(json.messageId).toBe(messageId);

    const row = getDb()
      .select()
      .from(messages)
      .where(eq(messages.id, messageId))
      .get();
    expect(row!.content).toBe(
      "The reply that was later deleted from the thread",
    );
    const neutral = readProviderMetadata(row!.metadata);
    expect(neutral!.deletedMessageIds).toEqual([postTs]);
    expect(neutral!.deletedAt).toBeDefined();
    const view = readSlackMetadataFromMessageMetadata(row!.metadata);
    expect(view!.channelTs).toBe(postTs);
    expect(view!.deletedAt).toBe(neutral!.deletedAt);
    expect(view!.timestampTimezone).toBe("America/New_York");
  });

  test("delete for unknown ts is a no-op", async () => {
    // Seed an unrelated message so the conversation exists but ts mismatches.
    const seeded = seedSlackMessage({
      externalChatId: "C0123CHANNEL",
      originalTs: "1111.1111",
      content: "Should remain untouched",
      withSlackMeta: true,
    });

    const req = buildSlackDeleteRequest({
      externalChatId: seeded.externalChatId,
      deletedTs: "9999.9999", // not seeded
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());

    expect(resp.status).toBe(200);
    expect(json.accepted).toBe(true);
    expect(json.deleted).toBe(false);

    // Original message must not be modified.
    const db = getDb();
    const row = db
      .select()
      .from(messages)
      .where(eq(messages.id, seeded.messageId))
      .get();

    expect(row!.content).toBe("Should remain untouched");
    const parsed = jsonObjectSchema.parse(JSON.parse(row!.metadata!));
    const slackMeta = readSlackMetadata(
      capturedStringSchema.parse(parsed.slackMeta),
    );
    expect(slackMeta!.deletedAt).toBeUndefined();
  });

  test("a never-ingested delete returns without paying the retry window", async () => {
    // The retry loop exists for one race: an inbound-event row written
    // before its message link lands. No row at all means nothing can appear
    // by waiting, and the wait would hold the conversation's serialized
    // forward lane for every unrelated delete a busy room produces.
    _setDeleteLookupConfigForTests(2, 500);
    const started = Date.now();
    const req = buildSlackDeleteRequest({
      externalChatId: "C0123CHANNEL",
      deletedTs: "0000.0000",
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());

    expect(json.accepted).toBe(true);
    expect(json.deleted).toBe(false);
    // Far under a single 500ms retry delay: the loop short-circuited.
    expect(Date.now() - started).toBeLessThan(400);
  });

  test("delete for row without slackMeta stamps the neutral metadata", async () => {
    // A legacy pre-enrichment row still gets its delete marked: the neutral
    // envelope is synthesized so readProviderMetadata serves the stamp to
    // every channel-agnostic reader, and content stays for audit.
    const seeded = seedSlackMessage({
      externalChatId: "C0123CHANNEL",
      originalTs: "2222.2222",
      content: "Legacy pre-upgrade text",
      withSlackMeta: false,
    });

    const before = Date.now();
    const req = buildSlackDeleteRequest({
      externalChatId: seeded.externalChatId,
      deletedTs: seeded.originalTs,
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());

    expect(json.accepted).toBe(true);
    expect(json.deleted).toBe(true);

    const db = getDb();
    const row = db
      .select()
      .from(messages)
      .where(eq(messages.id, seeded.messageId))
      .get();

    expect(row!.content).toBe("Legacy pre-upgrade text");
    const parsed = jsonObjectSchema.parse(JSON.parse(row!.metadata!));
    expect(parsed.slackMeta).toBeUndefined();
    const neutral = readProviderMetadata(row!.metadata);
    expect(neutral).not.toBeNull();
    expect(neutral!.source).toBe("slack");
    expect(neutral!.messageId).toBe(seeded.originalTs);
    expect(neutral!.deletedAt).toBeDefined();
    expect(neutral!.deletedAt!).toBeGreaterThanOrEqual(before);
  });

  test("a flat-legacy row's fields survive the delete stamp", async () => {
    // Rows written before slackMeta nesting carry the Slack envelope flat in
    // messages.metadata. The stamp bases on the mapped envelope, so thread
    // and display identity remain readable beside deletedAt instead of
    // being shadowed by a minimal synthesis.
    const seeded = seedSlackMessage({
      externalChatId: "C0123CHANNEL",
      originalTs: "3333.3333",
      content: "Flat legacy text",
      withSlackMeta: false,
    });
    const db = getDb();
    db.update(messages)
      .set({
        metadata: JSON.stringify({
          source: "slack",
          channelId: seeded.externalChatId,
          channelTs: seeded.originalTs,
          threadTs: "3000.0001",
          eventKind: "message",
          displayName: "Flat User",
        }),
      })
      .where(eq(messages.id, seeded.messageId))
      .run();

    const req = buildSlackDeleteRequest({
      externalChatId: seeded.externalChatId,
      deletedTs: seeded.originalTs,
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());
    expect(json.deleted).toBe(true);

    const row = db
      .select()
      .from(messages)
      .where(eq(messages.id, seeded.messageId))
      .get();
    const neutral = readProviderMetadata(row!.metadata);
    expect(neutral).not.toBeNull();
    expect(neutral!.deletedAt).toBeDefined();
    expect(neutral!.threadId).toBe("3000.0001");
    expect(neutral!.displayName).toBe("Flat User");
  });

  test("a row with malformed metadata still records its delete", async () => {
    const seeded = seedSlackMessage({
      externalChatId: "C0123CHANNEL",
      originalTs: "4444.4444",
      content: "Row with broken envelope",
      withSlackMeta: false,
    });
    const db = getDb();
    db.update(messages)
      .set({ metadata: "{not json" })
      .where(eq(messages.id, seeded.messageId))
      .run();

    const req = buildSlackDeleteRequest({
      externalChatId: seeded.externalChatId,
      deletedTs: seeded.originalTs,
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());
    expect(json.accepted).toBe(true);
    expect(json.deleted).toBe(true);

    const row = db
      .select()
      .from(messages)
      .where(eq(messages.id, seeded.messageId))
      .get();
    const neutral = readProviderMetadata(row!.metadata);
    expect(neutral).not.toBeNull();
    expect(neutral!.deletedAt).toBeDefined();
  });

  test("delete missing sourceMetadata.messageId is a no-op", async () => {
    const seeded = seedSlackMessage({
      externalChatId: "C0123CHANNEL",
      originalTs: "3333.3333",
      content: "Untouched",
      withSlackMeta: true,
    });

    const req = new Request("http://localhost:8080/channels/inbound", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gateway-Origin": TEST_BEARER_TOKEN,
      },
      body: JSON.stringify({
        sourceChannel: "slack",
        interface: "slack",
        conversationExternalId: seeded.externalChatId,
        externalMessageId: "evt-del-no-source",
        content: "",
        callbackData: "message_deleted",
        actorExternalId: SLACK_DELETE_ACTOR_ID,
        // sourceMetadata intentionally omitted
      }),
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());

    expect(json.accepted).toBe(true);
    expect(json.deleted).toBe(false);

    const db = getDb();
    const row = db
      .select()
      .from(messages)
      .where(eq(messages.id, seeded.messageId))
      .get();
    const parsed = jsonObjectSchema.parse(JSON.parse(row!.metadata!));
    const slackMeta = readSlackMetadata(
      capturedStringSchema.parse(parsed.slackMeta),
    );
    expect(slackMeta!.deletedAt).toBeUndefined();
  });

  test("delete that races ahead of linkMessage is retried until the link lands", async () => {
    // Simulates the race: a delete webhook arrives after `recordInbound`
    // has inserted the original event row but before the agent-loop path
    // has called `linkMessage` to bind it to a stored message. Without
    // the retry loop the delete would silently no-op and the deletion
    // signal would be lost.
    const db = getDb();
    const externalChatId = "C0123CHANNEL";
    const originalTs = "5555.5555";
    const inbound = recordInbound("slack", externalChatId, originalTs, {
      sourceMessageId: originalTs,
    });

    const messageId = `msg-${originalTs}`;
    const slackMeta = writeSlackMetadata({
      source: "slack",
      channelId: externalChatId,
      channelTs: originalTs,
      eventKind: "message",
      displayName: "Test User",
    });
    db.insert(messages)
      .values({
        id: messageId,
        conversationId: inbound.conversationId,
        role: "user",
        content: "Original text",
        createdAt: Date.now(),
        metadata: JSON.stringify({
          userMessageChannel: "slack",
          userMessageInterface: "slack",
          slackMeta,
        }),
      })
      .run();

    // Shorten retries to a handful of small backoffs so the test is fast
    // while still exercising the loop.
    _setDeleteLookupConfigForTests(5, 50);

    // Link the message after a short delay — this lands during one of the
    // retry backoffs. Intentionally not awaited.
    const LINK_DELAY_MS = 120;
    setTimeout(() => {
      linkMessage(inbound.eventId, messageId);
    }, LINK_DELAY_MS);

    const req = buildSlackDeleteRequest({
      externalChatId,
      deletedTs: originalTs,
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());

    expect(resp.status).toBe(200);
    expect(json.accepted).toBe(true);
    expect(json.deleted).toBe(true);
    expect(json.messageId).toBe(messageId);

    const row = db
      .select()
      .from(messages)
      .where(eq(messages.id, messageId))
      .get();
    const parsed = jsonObjectSchema.parse(JSON.parse(row!.metadata!));
    const parsedSlackMeta = readSlackMetadata(
      capturedStringSchema.parse(parsed.slackMeta),
    );
    expect(parsedSlackMeta!.deletedAt).toBeDefined();
  });

  test("delete from non-member actor is rejected by ACL and does not apply", async () => {
    // Use a channel where NO active member is seeded so the actor cannot
    // resolve via the channel's externalChatId either. Verifies that ACL
    // enforcement rejects delete events from non-members before the delete
    // handler processes them — the delete must not apply and no row should
    // be mutated when the actor is not an active member of the target
    // channel. Also clear the C0123CHANNEL seed for the alt channel below
    // since beforeEach wires the seed on C0123CHANNEL only.
    const altChannel = "C0_NON_MEMBER_CHAN";
    const seeded = seedSlackMessage({
      externalChatId: altChannel,
      originalTs: "7777.7777",
      content: "Original audited text",
      withSlackMeta: true,
    });

    const req = buildSlackDeleteRequest({
      externalChatId: seeded.externalChatId,
      deletedTs: seeded.originalTs,
      actorExternalId: "U_NON_MEMBER",
    });
    const resp = await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);
    const json = jsonObjectSchema.parse(await resp.json());

    // ACL denies the inbound — the response must not carry `deleted: true`.
    expect(json.deleted).not.toBe(true);

    // The original row remains unmodified — content untouched and no
    // deletedAt marker stamped on slackMeta.
    const db = getDb();
    const row = db
      .select()
      .from(messages)
      .where(eq(messages.id, seeded.messageId))
      .get();
    expect(row!.content).toBe("Original audited text");
    const parsed = jsonObjectSchema.parse(JSON.parse(row!.metadata!));
    const slackMeta = readSlackMetadata(
      capturedStringSchema.parse(parsed.slackMeta),
    );
    expect(slackMeta!.deletedAt).toBeUndefined();
  });
});

/**
 * The daemon backfills Slack DM history when the first message arrives
 * in a conversation below the warm-storage threshold.
 *
 * Behaviour under test (see `inbound-message-handler.ts`):
 *  - On a fresh DM, `backfillDm` is invoked exactly once and every returned
 *    message is persisted as a `messages` row with a `slackMeta` envelope.
 *  - Once warm storage exceeds the threshold, subsequent inbound DMs do
 *    not re-trigger backfill.
 *  - When `backfillDm` throws, the turn proceeds without a crash and
 *    nothing extra is persisted.
 */

// Backfilled senders are classified by the gateway verdict; with no gateway
// in the test process the read reports unreachable unless a test says so.
const slackBackfill =
  await import("../../messaging/providers/slack/backfill.js");
const slackAdapter = await import("../../messaging/providers/slack/adapter.js");
const resolveBot = spyOn(
  slackAdapter,
  "resolveSlackBotUserId",
).mockImplementation(async (_account, botId) =>
  botId === "B_ASSISTANT" ? "U_BOT" : null,
);
const backfillDmMock = spyOn(slackBackfill, "backfillDm");
const inboundTrustReader = await import("../../calls/inbound-trust-reader.js");
const readInboundTrustMock = spyOn(inboundTrustReader, "readInboundTrust");

afterAll(() => {
  readInboundTrustMock.mockRestore();
  resolveBot.mockRestore();
  backfillDmMock.mockRestore();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SLACK_DM_CHANNEL_ID = "D0BACKFILL";
const SLACK_DM_USER_ID = "U_DM_USER";
const SLACK_DM_DISPLAY_NAME = "DM Sender";

function resetState(): void {
  const db = getDb();
  db.run("DELETE FROM messages");
  db.run("DELETE FROM channel_inbound_events");
  db.run("DELETE FROM conversations");
  db.run("DELETE FROM contact_channels");
  db.run("DELETE FROM contacts");
  db.run("DELETE FROM external_conversation_bindings");
  setConfiguredSlackBotUserId("U_BOT");
}

function setConfiguredSlackBotUserId(botUserId: string): void {
  const raw = loadRawConfig();
  setNestedValue(raw, "slack.botUserId", botUserId);
  saveRawConfig(raw);
}

function seedActiveMember(): void {
  seedContactChannel({
    sourceChannel: "slack",
    externalUserId: SLACK_DM_USER_ID,
    externalChatId: SLACK_DM_CHANNEL_ID,
    status: "active",
    policy: "allow",
    displayName: SLACK_DM_DISPLAY_NAME,
  });
}

function seedSlackGuardian(): void {
  seedContactChannel({
    sourceChannel: "slack",
    externalUserId: SLACK_DM_USER_ID,
    externalChatId: SLACK_DM_CHANNEL_ID,
    status: "active",
    policy: "allow",
    displayName: SLACK_DM_DISPLAY_NAME,
    role: "guardian",
  });
}

let msgCounter = 0;

function buildDmRequest(
  text: string,
  overrides: Record<string, unknown> = {},
): Request {
  msgCounter++;
  const ts = `1700000000.${String(100000 + msgCounter).padStart(6, "0")}`;
  const body: Record<string, unknown> = {
    sourceChannel: "slack",
    interface: "slack",
    conversationExternalId: SLACK_DM_CHANNEL_ID,
    externalMessageId: `${SLACK_DM_CHANNEL_ID}:${ts}`,
    content: text,
    actorExternalId: SLACK_DM_USER_ID,
    actorDisplayName: SLACK_DM_DISPLAY_NAME,
    actorUsername: "dm_user",
    replyCallbackUrl: "http://localhost:7830/deliver/slack",
    sourceMetadata: {
      messageId: ts,
      // Critical — the cold-start trigger requires `chatType: "im"`.
      chatType: "im",
    },
    ...overrides,
  };
  return new Request("http://localhost:8080/channels/inbound", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Gateway-Origin": TEST_BEARER_TOKEN,
    },
    body: JSON.stringify(body),
  });
}

function readPersistedSlackRows(): Array<{
  role: string;
  content: string;
  rawContent: string;
  slackMeta: SlackMessageMetadata | null;
  provenanceTrustClass: string | undefined;
  provenanceSourceChannel: string | undefined;
  provenanceGuardianExternalUserId: string | undefined;
  provenanceRequesterIdentifier: string | undefined;
  provenanceContactId: string | undefined;
  provenanceLookupFailed: boolean | undefined;
  sentAt: number | undefined;
  createdAt: number;
}> {
  const db = getDb();
  return db
    .select({
      role: messages.role,
      content: messages.content,
      metadata: messages.metadata,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .all()
    .map((row) => {
      let envelope: Record<string, unknown> = {};
      if (row.metadata) {
        try {
          envelope = jsonObjectSchema.parse(JSON.parse(row.metadata));
        } catch {
          envelope = {};
        }
      }
      const slackMeta =
        typeof envelope.slackMeta === "string"
          ? readSlackMetadata(envelope.slackMeta)
          : null;
      return {
        role: row.role,
        content: unwrapExternalContent(row.content),
        rawContent: row.content,
        slackMeta,
        provenanceTrustClass:
          typeof envelope.provenanceTrustClass === "string"
            ? envelope.provenanceTrustClass
            : undefined,
        provenanceSourceChannel:
          typeof envelope.provenanceSourceChannel === "string"
            ? envelope.provenanceSourceChannel
            : undefined,
        provenanceGuardianExternalUserId:
          typeof envelope.provenanceGuardianExternalUserId === "string"
            ? envelope.provenanceGuardianExternalUserId
            : undefined,
        provenanceRequesterIdentifier:
          typeof envelope.provenanceRequesterIdentifier === "string"
            ? envelope.provenanceRequesterIdentifier
            : undefined,
        provenanceContactId:
          typeof envelope.provenanceContactId === "string"
            ? envelope.provenanceContactId
            : undefined,
        provenanceLookupFailed:
          typeof envelope.provenanceLookupFailed === "boolean"
            ? envelope.provenanceLookupFailed
            : undefined,
        sentAt:
          typeof envelope.sentAt === "number" ? envelope.sentAt : undefined,
        createdAt: row.createdAt,
      };
    });
}

const EXTERNAL_CONTENT_WRAPPER =
  /^<external_content[^>]*>\n([\s\S]*?)\n<\/external_content>$/;

function unwrapExternalContent(content: string): string {
  const match = content.match(EXTERNAL_CONTENT_WRAPPER);
  return match ? match[1] : content;
}

function makeBackfilledMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "1700000000.090000",
    conversationId: SLACK_DM_CHANNEL_ID,
    sender: { id: SLACK_DM_USER_ID, name: "Backfilled Sender" },
    text: "older message",
    timestamp: 1700000000_000,
    platform: "slack",
    ...overrides,
  };
}

function noopProcessMessage(): Promise<{ messageId: string }> {
  // The agent loop is fire-and-forget in production, so the handler never
  // awaits a result. Returning a sentinel is enough to satisfy the type.
  return Promise.resolve({ messageId: "agent-stub" });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Slack DM cold-start backfill", () => {
  beforeEach(() => {
    resetState();
    seedActiveMember();
    msgCounter = 0;
    backfillDmMock.mockReset();
    backfillDmMock.mockImplementation(async () => []);

    readInboundTrustMock.mockReset();
    readInboundTrustMock.mockImplementation(async () => ({ ok: false }));
  });

  test("first DM in cold conversation triggers backfill exactly once and persists history", async () => {
    const olderMessages: Message[] = [
      makeBackfilledMessage({
        id: "1700000000.000001",
        text: "older A",
        sender: { id: SLACK_DM_USER_ID, name: "Alice" },
      }),
      makeBackfilledMessage({
        id: "1700000000.000002",
        text: "older B",
        sender: { id: SLACK_DM_USER_ID, name: "Alice" },
      }),
      makeBackfilledMessage({
        id: "1700000000.000003",
        text: "older C",
        sender: { id: SLACK_DM_USER_ID, name: "Alice" },
      }),
    ];
    backfillDmMock.mockImplementation(async () => olderMessages);

    const req = buildDmRequest("live new DM");
    const resp = await handleChannelInbound(
      req,
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    const json = jsonObjectSchema.parse(await resp.json());

    expect(json.accepted).toBe(true);
    expect(backfillDmMock).toHaveBeenCalledTimes(1);
    const [channelArg, optsArg] = backfillDmMock.mock.calls[0];
    expect(channelArg).toBe(SLACK_DM_CHANNEL_ID);
    // The webhook message's own ts must be passed as `before` so Slack's
    // history window excludes it — otherwise backfill would re-insert the
    // message that the live inbound path is already persisting.
    expect(optsArg?.limit).toBe(50);
    expect(typeof optsArg?.before).toBe("string");
    expect(optsArg?.before).toMatch(/^1700000000\.10000/);

    // All three backfilled rows are persisted with a slackMeta envelope.
    // The live new DM's row is enqueued on the agent loop's persistence path
    // (which is mocked out here via `noopProcessMessage`), so the rows we
    // see in storage are exactly the backfilled ones.
    const rows = readPersistedSlackRows();
    expect(rows.length).toBe(3);

    const persistedTs = rows.map((r) => {
      const meta = r.slackMeta;
      expect(meta).not.toBeNull();
      expect(meta!.source).toBe("slack");
      expect(meta!.eventKind).toBe("message");
      expect(meta!.channelId).toBe(SLACK_DM_CHANNEL_ID);
      expect(meta!.actorExternalUserId).toBe(SLACK_DM_USER_ID);
      expect(r.provenanceTrustClass).toBe("unknown");
      // No gateway in the test process: the lookup failed, and the row says so.
      expect(r.provenanceLookupFailed).toBe(true);
      expect(r.provenanceSourceChannel).toBe("slack");
      expect(r.provenanceRequesterIdentifier).toBe(SLACK_DM_USER_ID);
      return meta!.channelTs;
    });
    expect(new Set(persistedTs)).toEqual(
      new Set(["1700000000.000001", "1700000000.000002", "1700000000.000003"]),
    );

    // Backfilled rows preserve their original text content so the renderer
    // has something to display.
    const texts = rows.map((r) => r.content).sort();
    expect(texts).toEqual(["older A", "older B", "older C"]);
  });

  test("guardian DM backfill persists guardian text without external_content wrapping", async () => {
    resetState();
    seedSlackGuardian();

    backfillDmMock.mockImplementation(async () => [
      makeBackfilledMessage({
        id: "1700000000.000001",
        text: "trusted older context",
        sender: { id: SLACK_DM_USER_ID, name: "Guardian Sender" },
      }),
    ]);

    await handleChannelInbound(
      buildDmRequest("live guardian DM"),
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );

    const [row] = readPersistedSlackRows();
    expect(row).toBeDefined();
    expect(row.role).toBe("user");
    expect(row.rawContent).toBe("trusted older context");
    expect(row.rawContent).not.toContain("<external_content");
    expect(row.slackMeta?.actorExternalUserId).toBe(SLACK_DM_USER_ID);
    expect(row.provenanceTrustClass).toBe("guardian");
    expect(row.provenanceSourceChannel).toBe("slack");
    expect(row.provenanceGuardianExternalUserId).toBe(SLACK_DM_USER_ID);
    expect(row.provenanceRequesterIdentifier).toBe(SLACK_DM_USER_ID);
  });

  test("warm storage prevents re-trigger on subsequent DMs", async () => {
    backfillDmMock.mockImplementation(async () => [
      makeBackfilledMessage({ id: "1700000000.000001", text: "older A" }),
      makeBackfilledMessage({ id: "1700000000.000002", text: "older B" }),
      makeBackfilledMessage({ id: "1700000000.000003", text: "older C" }),
    ]);

    // First inbound: cold path, fires backfill.
    await handleChannelInbound(
      buildDmRequest("first live DM"),
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    expect(backfillDmMock).toHaveBeenCalledTimes(1);
    const rowsAfterFirst = readPersistedSlackRows();
    expect(rowsAfterFirst.length).toBe(3);

    // Second inbound: storage now has three slackMeta-tagged rows from the
    // backfill, which meets the warm threshold. Backfill MUST NOT be
    // re-invoked.
    const resp2 = await handleChannelInbound(
      buildDmRequest("second live DM"),
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    expect(resp2.status).toBe(200);
    expect(backfillDmMock).toHaveBeenCalledTimes(1);
    expect(readPersistedSlackRows().length).toBe(3);
  });

  test("backfill failure is non-fatal: turn proceeds without crash", async () => {
    backfillDmMock.mockImplementation(async () => {
      throw new Error("Slack API error: rate_limited");
    });

    const resp = await handleChannelInbound(
      buildDmRequest("live DM despite backfill failure"),
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    const json = jsonObjectSchema.parse(await resp.json());

    expect(resp.status).toBe(200);
    expect(json.accepted).toBe(true);
    expect(json.duplicate).toBe(false);
    expect(backfillDmMock).toHaveBeenCalledTimes(1);

    // No backfilled rows persisted because the call threw.
    const rows = readPersistedSlackRows();
    expect(rows.length).toBe(0);
  });

  test("non-DM Slack inbound does not trigger backfill", async () => {
    // chatType=channel must skip the cold-start branch entirely. This guards
    // against the trigger accidentally widening to channel messages.
    const req = buildDmRequest("channel message", {
      sourceMetadata: {
        messageId: "1700000000.999999",
        chatType: "channel",
      },
    });
    await handleChannelInbound(req, noopProcessMessage, TEST_BEARER_TOKEN);
    expect(backfillDmMock).toHaveBeenCalledTimes(0);
  });

  test("concurrent cold DMs share a single backfill (no double-write)", async () => {
    // Two near-simultaneous DMs into the same cold conversation must not
    // each trigger their own backfill — the in-flight lock dedupes them so
    // Slack history is fetched once and rows are written once.
    let resolveBackfill: ((messages: Message[]) => void) | null = null;
    backfillDmMock.mockImplementation(
      () =>
        new Promise<Message[]>((resolve) => {
          resolveBackfill = resolve;
        }),
    );

    const first = handleChannelInbound(
      buildDmRequest("first concurrent DM"),
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    const second = handleChannelInbound(
      buildDmRequest("second concurrent DM"),
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );

    // Wait for both handlers to register their await on the in-flight
    // promise before resolving the underlying backfill fetch.
    await new Promise((r) => setTimeout(r, 10));
    expect(resolveBackfill).not.toBeNull();
    resolveBackfill!([
      makeBackfilledMessage({ id: "1700000000.000001", text: "older A" }),
      makeBackfilledMessage({ id: "1700000000.000002", text: "older B" }),
    ]);

    await Promise.all([first, second]);

    expect(backfillDmMock).toHaveBeenCalledTimes(1);
    const rows = readPersistedSlackRows();
    expect(rows.length).toBe(2);
    const texts = rows.map((r) => r.content).sort();
    expect(texts).toEqual(["older A", "older B"]);
  });

  test("bot-authored backfilled messages are persisted raw as user history", async () => {
    // Backfilled Slack history is third-party channel replay. Even bot rows
    // must not become `assistant` messages; that role is reserved for outputs
    // produced by the local assistant loop.
    backfillDmMock.mockImplementation(async () => [
      makeBackfilledMessage({
        id: "1700000000.000001",
        text: "user reply",
        sender: { id: SLACK_DM_USER_ID, name: "Alice" },
      }),
      makeBackfilledMessage({
        id: "1700000000.000002",
        text: "assistant reply",
        sender: { id: "B_BOT", name: "assistant-bot" },
        metadata: { isBot: true },
      }),
    ]);

    await handleChannelInbound(
      buildDmRequest("live new DM"),
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );

    const rows = readPersistedSlackRows();
    expect(rows.length).toBe(2);
    const byText = new Map(rows.map((r) => [r.content, r.role]));
    expect(byText.get("user reply")).toBe("user");
    expect(byText.get("assistant reply")).toBe("user");
    const botRow = rows.find((r) => r.content === "assistant reply");
    expect(botRow?.rawContent).toBe("assistant reply");
    expect(botRow?.rawContent).not.toContain("<external_content");
    expect(botRow?.slackMeta?.actorExternalUserId).toBe("B_BOT");
    expect(botRow?.provenanceTrustClass).toBe("unknown");
    expect(botRow?.provenanceSourceChannel).toBe("slack");
    expect(botRow?.provenanceRequesterIdentifier).toBe("B_BOT");
  });

  test("backfilled rows record the sender's gateway trust class and contact id", async () => {
    readInboundTrustMock.mockImplementation(async (input) =>
      input.actorExternalId === SLACK_DM_USER_ID
        ? {
            ok: true,
            verdict: {
              trustClass: "trusted_contact",
              canonicalSenderId: SLACK_DM_USER_ID,
              contactId: "contact-dm-user",
              channelId: "channel-dm-user",
              status: "active",
              policy: "allow",
            },
            admissionPolicy: null,
          }
        : { ok: false },
    );
    backfillDmMock.mockImplementation(async () => [
      makeBackfilledMessage({
        id: "1700000000.000001",
        text: "first from member",
      }),
      makeBackfilledMessage({
        id: "1700000000.000002",
        text: "assistant's own post",
        sender: { id: "U_BOT", name: "assistant-bot" },
        metadata: { isBot: true },
      }),
      makeBackfilledMessage({
        id: "1700000000.000003",
        text: "second from member",
      }),
    ]);

    await handleChannelInbound(
      buildDmRequest("live new DM"),
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );

    const rows = readPersistedSlackRows();
    const memberRows = rows.filter((r) => r.role === "user");
    expect(memberRows.map((r) => r.content).sort()).toEqual([
      "first from member",
      "second from member",
    ]);
    for (const row of memberRows) {
      expect(row.provenanceTrustClass).toBe("trusted_contact");
      expect(row.provenanceContactId).toBe("contact-dm-user");
      expect(row.provenanceLookupFailed).toBeUndefined();
    }
    const ownPost = rows.find((r) => r.role === "assistant");
    expect(ownPost?.provenanceTrustClass).toBe("unknown");
    expect(ownPost?.provenanceContactId).toBeUndefined();
    // One read per distinct sender, the member's rows sharing theirs.
    expect(readInboundTrustMock).toHaveBeenCalledTimes(2);
  });

  test("skips Slack assistant new-thread placeholder during DM backfill", async () => {
    backfillDmMock.mockImplementation(async () => [
      makeBackfilledMessage({
        id: "1700000000.000001",
        text: "New Assistant Thread",
        sender: { id: "B_ASSISTANT", name: "Ada" },
        metadata: { isBot: true, slackBotId: "B_ASSISTANT" },
      }),
      makeBackfilledMessage({
        id: "1700000000.000002",
        text: "real bot context",
        sender: { id: "B_ASSISTANT", name: "Ada" },
        metadata: { isBot: true, slackBotId: "B_ASSISTANT" },
      }),
      makeBackfilledMessage({
        id: "1700000000.000003",
        text: "New Assistant Thread",
        sender: { id: "B_OTHER", name: "Build Bot" },
        metadata: { isBot: true, slackBotId: "B_OTHER" },
      }),
    ]);

    await handleChannelInbound(
      buildDmRequest("live new DM"),
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );

    const rows = readPersistedSlackRows();
    expect(rows.map((row) => row.rawContent).sort()).toEqual([
      "New Assistant Thread",
      "real bot context",
    ]);
    expect(
      rows.some((row) => row.slackMeta?.actorExternalUserId === "B_OTHER"),
    ).toBe(true);
  });

  test("backfill skips channelTs values already stored", async () => {
    // First DM: backfill returns three rows.
    backfillDmMock.mockImplementation(async () => [
      makeBackfilledMessage({ id: "1700000000.000001", text: "older A" }),
      makeBackfilledMessage({ id: "1700000000.000002", text: "older B" }),
    ]);
    await handleChannelInbound(
      buildDmRequest("first live DM"),
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    expect(readPersistedSlackRows().length).toBe(2);

    // Conversation now has 2 slackMeta rows — still under the warm
    // threshold, so a second cold-path probe should fire. This time
    // backfill returns an overlapping set; only the new ts is written.
    backfillDmMock.mockImplementation(async () => [
      makeBackfilledMessage({ id: "1700000000.000001", text: "older A again" }),
      makeBackfilledMessage({ id: "1700000000.000004", text: "older D" }),
    ]);
    await handleChannelInbound(
      buildDmRequest("second live DM"),
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );
    expect(backfillDmMock).toHaveBeenCalledTimes(2);

    const rows = readPersistedSlackRows();
    expect(rows.length).toBe(3);
    const texts = rows.map((r) => r.content).sort();
    expect(texts).toEqual(["older A", "older B", "older D"]);
  });

  test("backfilled rows carry the original send time as sentAt", async () => {
    // History serialization prefers `sentAt` for the display timestamp, so a
    // row without it reads as having arrived when the import ran.
    const sentAt = Date.UTC(2026, 6, 8, 9, 15);
    backfillDmMock.mockImplementation(async () => [
      makeBackfilledMessage({
        id: String(sentAt / 1000),
        text: "six weeks old",
        timestamp: sentAt,
      }),
    ]);

    await handleChannelInbound(
      buildDmRequest("live new DM"),
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );

    const [row] = readPersistedSlackRows();
    expect(row).toBeDefined();
    expect(row.sentAt).toBe(sentAt);
    // The row is still written now; only the reported send time is historical.
    // Asserting the gap is what proves `sentAt` is not just echoing createdAt.
    expect(row.createdAt).toBeGreaterThan(sentAt);
  });

  test("backfill refuses history rows carrying a secret, keeping the rest", async () => {
    const leakedKey = "AKIA3H7QWERTY9MNBVC2";
    backfillDmMock.mockImplementation(async () => [
      makeBackfilledMessage({
        id: "1700000000.000001",
        text: "ordinary older chatter",
      }),
      makeBackfilledMessage({
        id: "1700000000.000002",
        text: `here is the access key ${leakedKey} for the deploy`,
      }),
    ]);

    await handleChannelInbound(
      buildDmRequest("live new DM"),
      noopProcessMessage,
      TEST_BEARER_TOKEN,
    );

    const rows = readPersistedSlackRows();
    expect(rows.map((r) => r.content)).toEqual(["ordinary older chatter"]);
    // `rawContent`, not `content`: the latter is unwrapped by the test
    // helper, so only the raw column proves what reached storage.
    for (const row of rows) {
      expect(row.rawContent).not.toContain(leakedKey);
    }
    expect(
      rows.some((r) => r.slackMeta?.channelTs === "1700000000.000002"),
    ).toBe(false);
  });
});
