import type { SQLQueryBindings } from "bun:sqlite";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import type { TrustVerdict } from "@mycadet/gateway-client";
import { eq } from "drizzle-orm";
import { z } from "zod";

import {
  handleChannelInbound,
  setAdapterProcessMessage,
} from "../../__tests__/helpers/channel-test-adapter.js";
import { createGuardianBinding } from "../../__tests__/helpers/create-guardian-binding.js";
import { resetGatewayAclStore } from "../../__tests__/helpers/gateway-acl-store.js";
import { bridgeState } from "../../__tests__/helpers/gateway-guardian-requests-store-bridge.js";
import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { asConversation } from "../../__tests__/helpers/mock-conversation.js";
import { requireObjectRecord } from "../../__tests__/helpers/require-object-record.js";
import { seedContactChannel } from "../../__tests__/helpers/seed-contact-channel.js";
import {
  createOutboundSession,
  createOutboundSessionGuarded,
  findActiveSession,
  getPendingSession,
  resetVerificationSessionsSim,
} from "../../__tests__/helpers/verification-sessions-ipc-sim.js";
import {
  loadRawConfig,
  saveRawConfig,
  setNestedValue,
} from "../../config/loader.js";
import { findContactChannel } from "../../contacts/contact-store.js";
import {
  clearConversations,
  setConversation,
} from "../../daemon/conversation-registry.js";
import type { TrustContext } from "../../daemon/trust-context-types.js";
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
import type { RuntimeMessageConversationOptions } from "../http-types.js";
import { _setDeleteLookupConfigForTests } from "./inbound-message-handler.js";
import { isReactionEvent } from "./inbound-stages/reaction-intercept.js";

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

describe("inbound routing and trust", () => {
  const emitSignalCalls: Array<Record<string, unknown>> = [];
  beforeAll(() => {
    mock.module("../../notifications/emit-signal.js", () => ({
      emitNotificationSignal: async (params: Record<string, unknown>) => {
        emitSignalCalls.push(params);
        return {
          signalId: "mock-signal-id",
          deduplicated: false,
          dispatched: true,
          reason: "mock",
          deliveryResults: [],
        };
      },
    }));
  });

  // Guardian resolution: serve a cadet anchor so guardian access requests can
  // bind a principal (creation requires one for decisionable kinds).
  interface GatewayGuardian {
    contactId: string;
    principalId?: string | null;
    displayName?: string | null;
    channelType: string;
    address: string;
    externalChatId?: string | null;
    status: string;
    verifiedAt?: number | null;
  }
  let gatewayGuardians: GatewayGuardian[] = [];
  beforeAll(() => {
    mock.module("../../contacts/guardian-delivery-reader.js", () => ({
      getGuardianDelivery: async () => gatewayGuardians,
      guardianForChannel: (list: GatewayGuardian[], channelType: string) =>
        list.find(
          (g) => g.channelType === channelType && g.status === "active",
        ),
    }));
  });

  const deliverReplyCalls: Array<{
    url: string;
    payload: Record<string, unknown>;
  }> = [];
  beforeAll(() => {
    mock.module("../gateway-client.js", () => ({
      deliverChannelReply: async (
        url: string,
        payload: Record<string, unknown>,
      ) => {
        deliverReplyCalls.push({ url, payload });
      },
    }));
  });

  describe("introduction nudge on first admit", () => {
    function resetState(): void {
      bridgeState.reset();
      const db = getDb();
      db.run("DELETE FROM channel_inbound_events");
      db.run("DELETE FROM notification_events");
      db.run("DELETE FROM conversation_keys");
      db.run("DELETE FROM messages");
      db.run("DELETE FROM conversations");
      db.run("DELETE FROM external_conversation_bindings");
      db.run("DELETE FROM contact_channels");
      db.run("DELETE FROM contacts");
      emitSignalCalls.length = 0;
      gatewayGuardians = [];

      const principalId = `cadet-principal-${crypto.randomUUID()}`;
      gatewayGuardians.push({
        contactId: "c-cadet",
        channelType: "cadet",
        address: principalId,
        principalId,
        displayName: principalId,
        status: "active",
      });
      createGuardianBinding({
        channel: "cadet",
        guardianExternalUserId: principalId,
        guardianDeliveryChatId: "local",
        guardianPrincipalId: principalId,
        verifiedVia: "bootstrap",
      });
    }

    /** Minimal processor so admitted turns dispatch cleanly. */
    function installNoopProcessor(): void {
      setAdapterProcessMessage(async (conversationId: string) => {
        const messageId = `msg-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 8)}`;
        getDb()
          .insert(messages)
          .values({
            id: messageId,
            conversationId,
            role: "user",
            content: JSON.stringify([{ type: "text", text: "hello" }]),
            createdAt: Date.now(),
          })
          .run();
        return { messageId };
      });
    }

    function makeInboundRequest(
      sourceMetadata: Record<string, unknown>,
      overrides: Record<string, unknown> = {},
    ): Request {
      return new Request("http://localhost/channels/inbound", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gateway-Origin": "test-token",
        },
        body: JSON.stringify({
          sourceChannel: "telegram",
          interface: "telegram",
          conversationExternalId: "chat-123",
          externalMessageId: `msg-${Date.now()}-${Math.random()
            .toString(36)
            .slice(2, 8)}`,
          content: "hello there",
          actorExternalId: "user-1",
          actorDisplayName: "User One",
          replyCallbackUrl: "https://gateway.test/deliver/telegram",
          sourceMetadata,
          ...overrides,
        }),
      });
    }

    function memberVerdict(
      trustClass: TrustVerdict["trustClass"],
      overrides: Partial<TrustVerdict> = {},
    ): TrustVerdict {
      return {
        trustClass,
        canonicalSenderId: "user-1",
        contactId: "contact-1",
        channelId: "channel-1",
        type: "telegram",
        address: "user-1",
        externalChatId: "chat-123",
        status: "active",
        policy: "allow",
        memberDisplayName: "User One",
        ...overrides,
      } satisfies TrustVerdict;
    }

    function unverifiedVerdict(): TrustVerdict {
      return memberVerdict("unverified_contact", { status: "unverified" });
    }

    async function settle(): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    function accessRequests() {
      return [...bridgeState.requests.values()].filter(
        (row) => row.kind === "access_request",
      );
    }

    beforeEach(() => {
      resetState();
      installNoopProcessor();
    });

    test("unverified_contact admitted under any_contact fires one admitted-mode card", async () => {
      const res = await handleChannelInbound(
        makeInboundRequest({
          trustVerdict: unverifiedVerdict(),
          admissionPolicy: "any_contact",
        }),
      );
      const body = jsonObjectSchema.parse(await res.json());
      expect(body.accepted).toBe(true);
      expect(body.denied).toBeUndefined();

      await settle();
      const requests = accessRequests();
      expect(requests).toHaveLength(1);
      expect(requests[0].questionText).toContain("was admitted");
      expect(requests[0].status).toBe("pending");

      const signal = emitSignalCalls.find(
        (call) => call.sourceEventName === "ingress.access_request",
      );
      expect(signal).toBeDefined();
      expect(signal!.contextPayload).toHaveProperty("trigger", "admitted");
      expect(signal!.attentionHints).toHaveProperty("urgency", "medium");
    });

    test("repeat message in the same conversation does not re-nudge", async () => {
      await handleChannelInbound(
        makeInboundRequest({
          trustVerdict: unverifiedVerdict(),
          admissionPolicy: "any_contact",
        }),
      );
      await settle();
      expect(accessRequests()).toHaveLength(1);

      await handleChannelInbound(
        makeInboundRequest({
          trustVerdict: unverifiedVerdict(),
          admissionPolicy: "any_contact",
        }),
      );
      await settle();
      expect(accessRequests()).toHaveLength(1);
    });

    test("trusted_contact admitted under any_contact does not nudge", async () => {
      const res = await handleChannelInbound(
        makeInboundRequest({
          trustVerdict: memberVerdict("trusted_contact"),
          admissionPolicy: "any_contact",
        }),
      );
      const body = jsonObjectSchema.parse(await res.json());
      expect(body.denied).toBeUndefined();

      await settle();
      expect(accessRequests()).toHaveLength(0);
    });

    test("unknown sender admitted under strangers fires the nudge", async () => {
      const res = await handleChannelInbound(
        makeInboundRequest({
          trustVerdict: {
            trustClass: "unknown",
            canonicalSenderId: "user-1",
          } satisfies TrustVerdict,
          admissionPolicy: "strangers",
        }),
      );
      const body = jsonObjectSchema.parse(await res.json());
      expect(body.denied).toBeUndefined();

      await settle();
      const requests = accessRequests();
      expect(requests).toHaveLength(1);
      expect(requests[0].questionText).toContain("was admitted");
    });

    test("floor-denied senders get the deny-path card, not the admitted variant", async () => {
      const res = await handleChannelInbound(
        makeInboundRequest({
          trustVerdict: unverifiedVerdict(),
          admissionPolicy: "trusted_contacts",
        }),
      );
      const body = jsonObjectSchema.parse(await res.json());
      expect(body.denied).toBe(true);

      await settle();
      const requests = accessRequests();
      expect(requests).toHaveLength(1);
      expect(requests[0].questionText).toContain("requesting access");

      const signal = emitSignalCalls.find(
        (call) => call.sourceEventName === "ingress.access_request",
      );
      expect(signal).toBeDefined();
      expect(signal!.contextPayload).toBeObject();
      expect(signal!.contextPayload).not.toHaveProperty("trigger");
      expect(signal!.attentionHints).toHaveProperty("urgency", "high");
    });
  });

  describe("inbound invite messages — no daemon-side interception", () => {
    // ---------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------

    let msgCounter = 0;

    function resetState(): void {
      const db = getDb();
      db.run("DELETE FROM channel_inbound_events");
      db.run("DELETE FROM conversations");
      db.run("DELETE FROM notification_events");
      db.run("DELETE FROM contact_channels");
      db.run("DELETE FROM contacts");
      resetGatewayAclStore();
      deliverReplyCalls.length = 0;
      msgCounter = 0;
    }

    function buildInboundRequest(
      overrides: Record<string, unknown> = {},
    ): Request {
      msgCounter++;
      const body: Record<string, unknown> = {
        sourceChannel: "telegram",
        interface: "telegram",
        conversationExternalId: "chat-invite-test",
        externalMessageId: `msg-invite-${Date.now()}-${msgCounter}`,
        content: "hello there",
        actorExternalId: "user-invite-123",
        actorDisplayName: "Invite User",
        actorUsername: "invite_user",
        replyCallbackUrl: "http://localhost:7830/deliver/telegram",
        sourceMetadata: {},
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

    /**
     * Build a request carrying an invite token deep link, using the structured
     * commandIntent that the gateway produces for `/start <payload>`.
     */
    function buildInviteRequest(
      rawToken: string,
      overrides: Record<string, unknown> = {},
    ): Request {
      return buildInboundRequest({
        content: `/start iv_${rawToken}`,
        sourceMetadata: {
          commandIntent: { type: "start", payload: `iv_${rawToken}` },
        },
        ...overrides,
      });
    }

    // ---------------------------------------------------------------------------
    // Tests
    // ---------------------------------------------------------------------------

    beforeEach(resetState);

    test("non-member /start iv_<valid token> is denied as a normal non-member, no redemption", async () => {
      const req = buildInviteRequest("some-live-gateway-token");
      const resp = await handleChannelInbound(
        req,
        undefined,
        TEST_BEARER_TOKEN,
      );
      const json = jsonObjectSchema.parse(await resp.json());

      // Standard non-member deny — no invite redemption surface in the response.
      expect(json.accepted).toBe(true);
      expect(json.denied).toBe(true);
      expect(json.reason).toBe("not_a_member");
      expect(json.inviteRedemption).toBeUndefined();
      expect(json.memberId).toBeUndefined();

      // The sender was NOT made a member.
      expect(
        findContactChannel({
          channelType: "telegram",
          address: "user-invite-123",
        }),
      ).toBeNull();

      // The standard ACL rejection reply was delivered.
      expect(deliverReplyCalls.length).toBe(1);
      const replyText = String(
        jsonObjectSchema.parse(deliverReplyCalls[0].payload).text,
      );
      expect(replyText).toMatch(/approved|tried talking to me/);
    });

    test("non-member bare 6-digit message is denied as a normal message", async () => {
      const req = buildInboundRequest({ content: "123456" });
      const resp = await handleChannelInbound(
        req,
        undefined,
        TEST_BEARER_TOKEN,
      );
      const json = jsonObjectSchema.parse(await resp.json());

      // The gateway already judged this message a non-invite; the daemon
      // treats it as any other non-member message.
      expect(json.accepted).toBe(true);
      expect(json.denied).toBe(true);
      expect(json.reason).toBe("not_a_member");
      expect(json.inviteRedemption).toBeUndefined();

      // No membership granted.
      expect(
        findContactChannel({
          channelType: "telegram",
          address: "user-invite-123",
        }),
      ).toBeNull();
    });

    test("existing /start gv_<token> guardian bootstrap flow is unaffected", async () => {
      // Send a /start gv_ command — without a valid bootstrap session it is
      // denied at the ACL gate like any other non-member message.
      const req = buildInboundRequest({
        content: "/start gv_some_bootstrap_token",
        sourceMetadata: {
          commandIntent: { type: "start", payload: "gv_some_bootstrap_token" },
        },
      });
      const resp = await handleChannelInbound(
        req,
        undefined,
        TEST_BEARER_TOKEN,
      );
      const json = jsonObjectSchema.parse(await resp.json());

      expect(json.denied).toBe(true);
      expect(json.reason).toBe("not_a_member");
    });

    test("existing active member sending a normal message is unaffected", async () => {
      seedContactChannel({
        sourceChannel: "telegram",
        externalUserId: "user-active-member",
        externalChatId: "chat-active",
        status: "active",
        policy: "allow",
      });

      const req = buildInboundRequest({
        content: "Hello, just a normal message!",
        actorExternalId: "user-active-member",
        conversationExternalId: "chat-active",
      });
      const resp = await handleChannelInbound(
        req,
        undefined,
        TEST_BEARER_TOKEN,
      );
      const json = jsonObjectSchema.parse(await resp.json());

      expect(json.accepted).toBe(true);
      expect(json.denied).toBeUndefined();
    });

    test("active member sending a bare 6-digit message is processed as a normal message", async () => {
      seedContactChannel({
        sourceChannel: "telegram",
        externalUserId: "user-active-member",
        externalChatId: "chat-active",
        status: "active",
        policy: "allow",
      });
      // Even when a live gateway invite's code would match, the daemon does not
      // intercept — the message flows to normal processing.
      const req = buildInboundRequest({
        content: "654321",
        actorExternalId: "user-active-member",
        conversationExternalId: "chat-active",
      });
      const resp = await handleChannelInbound(
        req,
        undefined,
        TEST_BEARER_TOKEN,
      );
      const json = jsonObjectSchema.parse(await resp.json());

      expect(json.accepted).toBe(true);
      expect(json.denied).toBeUndefined();
      expect(json.inviteRedemption).toBeUndefined();
    });
  });

  describe("inbound trust verdict → TrustContext", () => {
    function resetTables(): void {
      bridgeState.reset();
      const db = getDb();
      db.run("DELETE FROM channel_inbound_events");
      db.run("DELETE FROM conversation_keys");
      db.run("DELETE FROM messages");
      db.run("DELETE FROM conversations");
      db.run("DELETE FROM external_conversation_bindings");
      db.run("DELETE FROM contact_channels");
      db.run("DELETE FROM contacts");
    }

    /** Capture the `trustContext` the handler dispatches to the agent loop. */
    function captureTrustContextProcessor(captured: { ctx?: TrustContext }) {
      return async (
        conversationId: string,
        _content: string,
        options?: RuntimeMessageConversationOptions,
      ) => {
        captured.ctx = options?.trustContext;
        const messageId = `msg-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 8)}`;
        getDb()
          .insert(messages)
          .values({
            id: messageId,
            conversationId,
            role: "user",
            content: JSON.stringify([{ type: "text", text: "hello" }]),
            createdAt: Date.now(),
          })
          .run();
        return { messageId };
      };
    }

    function makeInboundRequest(
      sourceMetadata: Record<string, unknown>,
      overrides: Record<string, unknown> = {},
    ): Request {
      return new Request("http://localhost/channels/inbound", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gateway-Origin": "test-token",
        },
        body: JSON.stringify({
          sourceChannel: "telegram",
          interface: "telegram",
          conversationExternalId: "chat-123",
          externalMessageId: `msg-${Date.now()}-${Math.random()
            .toString(36)
            .slice(2, 8)}`,
          content: "hello",
          actorExternalId: "user-1",
          replyCallbackUrl: "https://gateway.test/deliver/telegram",
          sourceMetadata,
          ...overrides,
        }),
      });
    }

    /** A full member verdict (ACL passes) for the given trust class. */
    function memberVerdict(
      trustClass: TrustVerdict["trustClass"],
      overrides: Partial<TrustVerdict> = {},
    ): TrustVerdict {
      return {
        trustClass,
        canonicalSenderId: "user-1",
        contactId: "contact-1",
        channelId: "channel-1",
        type: "telegram",
        address: "user-1",
        externalChatId: "chat-123",
        status: "active",
        policy: "allow",
        memberDisplayName: "Member One",
        ...overrides,
      } satisfies TrustVerdict;
    }

    beforeEach(() => {
      resetTables();
      setAdapterProcessMessage(undefined);
    });

    test("guardian verdict admits with guardian-class trustCtx and guardian fields", async () => {
      const verdict = memberVerdict("guardian", {
        guardianExternalUserId: "user-1",
        guardianDeliveryChatId: "guardian-chat-1",
        guardianPrincipalId: "cadet-principal-1",
      });

      const captured: { ctx?: TrustContext } = {};
      setAdapterProcessMessage(captureTrustContextProcessor(captured));
      const res = await handleChannelInbound(
        makeInboundRequest({
          trustVerdict: verdict,
          admissionPolicy: "trusted_contacts",
        }),
      );
      const body = jsonObjectSchema.parse(await res.json());
      expect(body.accepted).toBe(true);
      expect(body.denied).toBeUndefined();

      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(captured.ctx?.trustClass).toBe("guardian");
      expect(captured.ctx?.guardianExternalUserId).toBe("user-1");
      expect(captured.ctx?.guardianChatId).toBe("guardian-chat-1");
      expect(captured.ctx?.guardianPrincipalId).toBe("cadet-principal-1");
    });

    test("trusted_contact admitted under a trusted_contacts floor", async () => {
      const captured: { ctx?: TrustContext } = {};
      setAdapterProcessMessage(captureTrustContextProcessor(captured));
      const res = await handleChannelInbound(
        makeInboundRequest({
          trustVerdict: memberVerdict("trusted_contact"),
          admissionPolicy: "trusted_contacts",
        }),
      );
      const body = jsonObjectSchema.parse(await res.json());
      expect(body.accepted).toBe(true);
      expect(body.denied).toBeUndefined();

      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(captured.ctx?.trustClass).toBe("trusted_contact");
    });

    test("trusted_contact denied under a guardian_only floor", async () => {
      const res = await handleChannelInbound(
        makeInboundRequest({
          trustVerdict: memberVerdict("trusted_contact"),
          admissionPolicy: "guardian_only",
        }),
      );
      const body = jsonObjectSchema.parse(await res.json());
      expect(body.accepted).toBe(true);
      expect(body.denied).toBe(true);
      expect(body.reason).toBe("admission_policy_guardian_only");
    });

    test("present unknown (stranger) verdict admitted under a strangers floor", async () => {
      const captured: { ctx?: TrustContext } = {};
      setAdapterProcessMessage(captureTrustContextProcessor(captured));
      const res = await handleChannelInbound(
        makeInboundRequest({
          trustVerdict: {
            trustClass: "unknown",
            canonicalSenderId: "user-1",
          } satisfies TrustVerdict,
          admissionPolicy: "strangers",
        }),
      );
      const body = jsonObjectSchema.parse(await res.json());
      expect(body.accepted).toBe(true);
      expect(body.denied).toBeUndefined();

      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(captured.ctx?.trustClass).toBe("unknown");
    });

    test("present unknown (stranger) verdict denied under a trusted_contacts floor", async () => {
      const res = await handleChannelInbound(
        makeInboundRequest({
          trustVerdict: {
            trustClass: "unknown",
            canonicalSenderId: "user-1",
          } satisfies TrustVerdict,
          admissionPolicy: "trusted_contacts",
        }),
      );
      const body = jsonObjectSchema.parse(await res.json());
      expect(body.accepted).toBe(true);
      expect(body.denied).toBe(true);
      expect(body.reason).toBe("not_a_member");
    });

    test("slack requester timezone is attached to the verdict-sourced trustCtx", async () => {
      const captured: { ctx?: TrustContext } = {};
      setAdapterProcessMessage(captureTrustContextProcessor(captured));
      const res = await handleChannelInbound(
        makeInboundRequest(
          {
            trustVerdict: memberVerdict("trusted_contact", {
              type: "slack",
              externalChatId: "slack-chan-1",
            }),
            admissionPolicy: "trusted_contacts",
            timezone: "America/New_York",
            timezoneLabel: "ET",
            timezoneOffsetSeconds: -18000,
          },
          {
            sourceChannel: "slack",
            interface: "slack",
            conversationExternalId: "slack-chan-1",
            replyCallbackUrl: "https://gateway.test/deliver/slack",
          },
        ),
      );
      const body = jsonObjectSchema.parse(await res.json());
      expect(body.accepted).toBe(true);

      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(captured.ctx?.trustClass).toBe("trusted_contact");
      expect(captured.ctx?.requesterTimezone).toBe("America/New_York");
      expect(captured.ctx?.requesterTimezoneLabel).toBe("ET");
      expect(captured.ctx?.requesterTimezoneOffsetSeconds).toBe(-18000);
    });
  });

  describe("Slack verification sessions", () => {
    beforeAll(() => {
      mock.module("../../channels/gateway-verification-sessions.js", () => ({
        createOutboundSession: async (
          params: Parameters<typeof createOutboundSession>[0],
        ) => createOutboundSession(params),
        createOutboundSessionConditional: async (
          params: Parameters<typeof createOutboundSessionGuarded>[0],
        ) => createOutboundSessionGuarded(params),
        getPendingSession: async (channel: string) =>
          getPendingSession(channel),
        findActiveSession: async (
          channel: string,
          filter?: Parameters<typeof findActiveSession>[1],
        ) => findActiveSession(channel, filter),
      }));
    });

    function seedGatewayGuardian(
      g: Partial<GatewayGuardian> & { channelType: string; address: string },
    ): void {
      gatewayGuardians.push({
        contactId: `c-${g.channelType}`,
        status: "active",
        ...g,
      });
    }

    function resetState(): void {
      resetVerificationSessionsSim();
      bridgeState.reset();
      const db = getDb();
      db.run("DELETE FROM channel_inbound_events");
      db.run("DELETE FROM conversations");
      db.run("DELETE FROM notification_events");
      db.run("DELETE FROM contact_channels");
      db.run("DELETE FROM contacts");
      gatewayGuardians = [];
      // Seed the cadet guardian binding (gateway does this at startup in
      // production). The gateway list is the source of truth for guardian
      // resolution; the DB write mirrors it for any local INFO reads.
      seedGatewayGuardian({
        channelType: "cadet",
        address: "guardian-principal",
        principalId: "guardian-principal",
        displayName: "guardian-principal",
      });
      createGuardianBinding({
        channel: "cadet",
        guardianExternalUserId: "guardian-principal",
        guardianDeliveryChatId: "local",
        guardianPrincipalId: "guardian-principal",
        verifiedVia: "bootstrap",
      });
      emitSignalCalls.length = 0;
      deliverReplyCalls.length = 0;
    }

    function buildSlackInboundRequest(
      overrides: Record<string, unknown> = {},
    ): Request {
      const body: Record<string, unknown> = {
        sourceChannel: "slack",
        interface: "slack",
        conversationExternalId: "C0123CHANNEL",
        externalMessageId: `msg-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 8)}`,
        content: "Hello, can I use this assistant?",
        actorExternalId: "U0123UNKNOWN",
        actorDisplayName: "Alice Unknown",
        actorUsername: "alice_unknown",
        replyCallbackUrl: "http://localhost:7830/deliver/slack",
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

    // ---------------------------------------------------------------------------
    // Tests
    // ---------------------------------------------------------------------------

    describe("Slack inbound trusted contact verification", () => {
      beforeEach(() => {
        resetState();
      });

      test("unknown Slack user receives verification challenge via DM", async () => {
        const req = buildSlackInboundRequest();
        const resp = await handleChannelInbound(
          req,
          undefined,
          TEST_BEARER_TOKEN,
        );
        const json = jsonObjectSchema.parse(await resp.json());

        expect(json.denied).toBe(true);
        expect(json.reason).toBe("verification_challenge_sent");
        expect(json.verificationSessionId).toBeDefined();

        // Verification code is NOT sent to the requester — only the guardian
        // receives it via the access request notification flow

        // Channel reply tells user they're not recognized yet
        expect(deliverReplyCalls.length).toBe(1);
        expect(
          requireObjectRecord(deliverReplyCalls[0].payload).text,
        ).toContain("I don't recognize you yet");
      });

      test("a blocked (revoked) Slack contact gets no challenge and no guardian re-prompt", async () => {
        // "Block" persists a `revoked` contact — a durable keep-out. On re-contact
        // the sender must NOT get a fresh (unusable) self-verify challenge, and the
        // guardian must NOT be re-notified: they already decided to keep this
        // contact out, and blocking is how the prompts are stopped.
        seedContactChannel({
          sourceChannel: "slack",
          externalUserId: "U0123UNKNOWN",
          displayName: "Alice Unknown",
          status: "revoked",
        });

        const resp = await handleChannelInbound(
          buildSlackInboundRequest(),
          undefined,
          TEST_BEARER_TOKEN,
        );
        const json = jsonObjectSchema.parse(await resp.json());

        // Kept out at the door, with no re-engagement side effects.
        expect(json.denied).toBe(true);
        expect(json.reason).toBe("member_revoked");
        expect(json.verificationSessionId).toBeUndefined();
        expect(findActiveSession("slack")).toBeNull();
        expect(emitSignalCalls.length).toBe(0);
      });

      test("a left-unverified Slack contact is re-challenged when it messages on a trust-gated channel", async () => {
        // "Leave unverified" parks the sender as an `unverified` contact — a
        // neutral park, NOT a keep-out. A later message on a channel that needs
        // trust (the default `trusted_contacts` floor) re-fires the flow: a fresh
        // self-verify challenge for the sender and a fresh card for the guardian.
        // This is the D1 behavior — a parked contact is never silently dead-ended.
        seedContactChannel({
          sourceChannel: "slack",
          externalUserId: "U0123UNKNOWN",
          displayName: "Alice Unknown",
          status: "unverified",
        });

        const resp = await handleChannelInbound(
          buildSlackInboundRequest({
            sourceMetadata: { admissionPolicy: "trusted_contacts" },
          }),
          undefined,
          TEST_BEARER_TOKEN,
        );
        const json = jsonObjectSchema.parse(await resp.json());

        // Re-fired: fresh challenge minted + guardian re-notified.
        expect(json.denied).toBe(true);
        expect(json.reason).toBe("verification_challenge_sent");
        expect(json.verificationSessionId).toBeDefined();
        expect(findActiveSession("slack")).not.toBeNull();
        expect(emitSignalCalls.length).toBe(1);
      });

      test("verification session is identity-bound to the Slack user", async () => {
        const req = buildSlackInboundRequest();
        await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);

        // An active outbound session should exist for the slack channel
        const session = findActiveSession("slack");
        expect(session).not.toBeNull();
        expect(session!.expectedExternalUserId).toBe("U0123UNKNOWN");
        expect(session!.expectedChatId).toBe("U0123UNKNOWN");
        expect(session!.identityBindingStatus).toBe("bound");
        expect(session!.verificationPurpose).toBe("trusted_contact");
      });

      test("guardian is notified of the access attempt alongside verification", async () => {
        // Set up a guardian binding so the notification can target it. The gateway
        // list resolves guardian identity; the DB write mirrors it.
        seedGatewayGuardian({
          channelType: "slack",
          address: "U_GUARDIAN",
          externalChatId: "D_GUARDIAN_DM",
          principalId: "guardian-principal",
        });
        createGuardianBinding({
          channel: "slack",
          guardianExternalUserId: "U_GUARDIAN",
          guardianDeliveryChatId: "D_GUARDIAN_DM",
          guardianPrincipalId: "guardian-principal",
          verifiedVia: "test",
        });

        const req = buildSlackInboundRequest();
        await handleChannelInbound(req, undefined, TEST_BEARER_TOKEN);

        // Guardian should have been notified
        expect(emitSignalCalls.length).toBe(1);
        expect(emitSignalCalls[0].sourceEventName).toBe(
          "ingress.access_request",
        );
        expect(emitSignalCalls[0].sourceChannel).toBe("slack");
      });

      test("duplicate challenge is not sent when session already exists", async () => {
        // First message creates the session
        const req1 = buildSlackInboundRequest();
        const resp1 = await handleChannelInbound(
          req1,
          undefined,
          TEST_BEARER_TOKEN,
        );
        const json1 = jsonObjectSchema.parse(await resp1.json());
        expect(json1.reason).toBe("verification_challenge_sent");

        // Second message from the same user — session already exists, so
        // falls through to standard deny path
        const req2 = buildSlackInboundRequest({
          externalMessageId: `msg-${Date.now()}-second`,
        });
        const resp2 = await handleChannelInbound(
          req2,
          undefined,
          TEST_BEARER_TOKEN,
        );
        const json2 = jsonObjectSchema.parse(await resp2.json());
        expect(json2.denied).toBe(true);
        expect(json2.reason).toBe("not_a_member");

        // No DM was sent at all
      });

      test("different Slack user is not suppressed by existing session for another user", async () => {
        // First message from user A creates a session
        const req1 = buildSlackInboundRequest({
          actorExternalId: "U_USER_A",
          actorDisplayName: "User A",
        });
        const resp1 = await handleChannelInbound(
          req1,
          undefined,
          TEST_BEARER_TOKEN,
        );
        const json1 = jsonObjectSchema.parse(await resp1.json());
        expect(json1.reason).toBe("verification_challenge_sent");

        // Second message from user B — should get their own challenge
        const req2 = buildSlackInboundRequest({
          actorExternalId: "U_USER_B",
          actorDisplayName: "User B",
          externalMessageId: `msg-${Date.now()}-user-b`,
        });
        const resp2 = await handleChannelInbound(
          req2,
          undefined,
          TEST_BEARER_TOKEN,
        );
        const json2 = jsonObjectSchema.parse(await resp2.json());
        expect(json2.reason).toBe("verification_challenge_sent");
        expect(json2.verificationSessionId).toBeDefined();

        // No DMs sent to requesters — guardian gets code via notification flow
      });

      test("non-Slack channels still use standard access request flow", async () => {
        const req = buildSlackInboundRequest({
          sourceChannel: "telegram",
          interface: "telegram",
          replyCallbackUrl: "http://localhost:7830/deliver/telegram",
        });
        const resp = await handleChannelInbound(
          req,
          undefined,
          TEST_BEARER_TOKEN,
        );
        const json = jsonObjectSchema.parse(await resp.json());

        // Standard deny path — no verification challenge
        expect(json.denied).toBe(true);
        expect(json.reason).toBe("not_a_member");

        // No Slack DM was sent
      });
    });
  });
});

/**
 * Tests for Slack reaction event persistence.
 *
 * When the gateway forwards a Slack `reaction_added` or `reaction_removed`
 * event (encoded with `callbackData` prefix `reaction:` or
 * `reaction_removed:`), the daemon must persist it as a `messages` row
 * with `slackMeta.eventKind === "reaction"` so the chronological renderer
 * can surface it inline. Reactions must NOT dispatch to the agent loop —
 * they don't trigger a response.
 */

describe("Slack reactions", () => {
  afterAll(clearConversations);
  // Wake dispatches are captured, not run: this suite pins persistence, and
  // the real background machinery would race the assertions.
  const dispatchedWakes: Array<Record<string, unknown>> = [];

  // Guardian identity resolves via the gateway delivery cache, not the local
  // contacts DB. Seed it per-test via seedGatewayGuardian so the guardian
  // reactor classifies as `trustClass === "guardian"`.
  interface GatewayGuardian {
    channelType: string;
    address: string;
    principalId?: string | null;
    externalChatId?: string | null;
    status: string;
  }
  let gatewayGuardians: GatewayGuardian[] = [];

  beforeAll(() => {
    mock.module("./inbound-stages/background-dispatch.js", () => ({
      processChannelMessageInBackground: (params: Record<string, unknown>) => {
        dispatchedWakes.push(params);
      },
    }));

    mock.module("../../contacts/guardian-delivery-reader.js", () => ({
      getGuardianDelivery: async () => gatewayGuardians,
      peekCachedGuardianDelivery: (input?: { channelTypes?: string[] }) => {
        if (!input?.channelTypes) {
          return gatewayGuardians;
        }
        return gatewayGuardians.filter((g) =>
          input.channelTypes!.includes(g.channelType),
        );
      },
      guardianForChannel: (list: GatewayGuardian[], channelType: string) =>
        list.find(
          (g) => g.channelType === channelType && g.status === "active",
        ),
      anyGuardian: (list: GatewayGuardian[]) => list[0],
    }));
  });

  function seedGatewayGuardian(
    g: Partial<GatewayGuardian> & {
      channelType: string;
      address: string;
    },
  ): void {
    gatewayGuardians.push({ status: "active", ...g });
  }

  const SLACK_CHANNEL_ID = "C0REACTION";
  const SLACK_USER_ID = "U_REACTOR";
  const SLACK_DISPLAY_NAME = "Bob Reactor";

  function resetState(): void {
    const db = getDb();
    db.run("DELETE FROM messages");
    db.run("DELETE FROM channel_inbound_events");
    db.run("DELETE FROM conversations");
    db.run("DELETE FROM contact_channels");
    db.run("DELETE FROM contacts");
    gatewayGuardians = [];
    clearConversations();
    dispatchedWakes.length = 0;
  }

  const REACTOR_CONTACT_ID = "contact-reactor";

  function seedActiveMember(): void {
    seedContactChannel({
      sourceChannel: "slack",
      contactId: REACTOR_CONTACT_ID,
      externalUserId: SLACK_USER_ID,
      externalChatId: SLACK_CHANNEL_ID,
      status: "active",
      policy: "allow",
      displayName: SLACK_DISPLAY_NAME,
    });
  }

  let msgCounter = 0;

  function buildReactionRequest(
    callbackData: string,
    overrides: Record<string, unknown> = {},
  ): Request {
    msgCounter++;
    const reactedTs = "1700000000.111111";
    const body: Record<string, unknown> = {
      sourceChannel: "slack",
      interface: "slack",
      conversationExternalId: SLACK_CHANNEL_ID,
      externalMessageId: `${SLACK_CHANNEL_ID}:${reactedTs}:${msgCounter}`,
      content: callbackData,
      callbackData,
      actorExternalId: SLACK_USER_ID,
      actorDisplayName: SLACK_DISPLAY_NAME,
      actorUsername: "bob_reactor",
      replyCallbackUrl: "http://localhost:7830/deliver/slack",
      sourceMetadata: {
        messageId: reactedTs,
        threadId: reactedTs,
        chatType: "channel",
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

  /**
   * Store the message a reaction will be attached to. A reaction resolves its
   * conversation through this row, so without one there is nothing to annotate.
   */
  function seedStoredMessage(reactedTs: string): string {
    const event = recordInbound(
      "slack",
      SLACK_CHANNEL_ID,
      `${SLACK_CHANNEL_ID}:${reactedTs}:seed`,
      { sourceMessageId: reactedTs },
    );
    const db = getDb();
    const messageId = `msg-${reactedTs}`;
    db.$client
      .prepare(
        `INSERT INTO messages (id, conversation_id, role, content, created_at)
       VALUES (?, ?, 'user', '"hello"', ?)`,
      )
      .run(messageId, event.conversationId, Date.now());
    linkMessage(event.eventId, messageId);
    return event.conversationId;
  }

  function readPersistedMessages(): Array<{
    role: string;
    content: string;
    metadata: string | null;
  }> {
    const db = getDb();
    return db
      .select({
        role: messages.role,
        content: messages.content,
        metadata: messages.metadata,
      })
      .from(messages)
      .all();
  }

  // ---------------------------------------------------------------------------
  // Helper unit tests
  // ---------------------------------------------------------------------------

  describe("isReactionEvent", () => {
    test("returns true for a stamped reaction kind", () => {
      expect(isReactionEvent({ eventKind: "reaction" })).toBe(true);
    });

    test("returns true for replayed reaction sentinels, added and removed", () => {
      expect(isReactionEvent({ callbackData: "reaction:thumbsup" })).toBe(true);
      expect(isReactionEvent({ callbackData: "reaction_removed:eyes" })).toBe(
        true,
      );
    });

    test("returns false for non-reaction callback data", () => {
      expect(isReactionEvent({ callbackData: "apr:req-1:approve_once" })).toBe(
        false,
      );
    });

    test("returns false for a plain message", () => {
      expect(isReactionEvent({})).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // End-to-end persistence tests
  // ---------------------------------------------------------------------------

  describe("Slack reaction event persistence", () => {
    beforeEach(() => {
      resetState();
      seedActiveMember();
      msgCounter = 0;
    });

    test("reaction:thumbsup is persisted with slackMeta.eventKind=reaction", async () => {
      seedStoredMessage("1700000000.111111");
      let agentDispatched = false;
      const processMessage = async (): Promise<{ messageId: string }> => {
        agentDispatched = true;
        return { messageId: "should-not-be-called" };
      };

      const req = buildReactionRequest("reaction:thumbsup");
      const resp = await handleChannelInbound(
        req,
        processMessage,
        TEST_BEARER_TOKEN,
      );
      const json = jsonObjectSchema.parse(await resp.json());

      expect(json.accepted).toBe(true);
      expect(json.duplicate).toBe(false);

      expect(agentDispatched).toBe(false);

      const rows = readPersistedMessages().filter(
        (r) => r.content === "[reaction]",
      );
      expect(rows.length).toBe(1);

      const row = rows[0];
      expect(row.role).toBe("user");
      expect(row.content).toBe("[reaction]");

      const envelope = jsonObjectSchema.parse(JSON.parse(row.metadata!));
      // Provenance keeps the row visible to actor-scoped history loads:
      // filterMessagesForUntrustedActor drops rows with no trust class.
      expect(envelope.provenanceTrustClass).toBe("trusted_contact");
      expect(envelope.provenanceSourceChannel).toBe("slack");
      // The reactor wrote this row, so it names them as its author.
      expect(envelope.provenanceContactId).toBe(REACTOR_CONTACT_ID);
      const slackMetaRaw = envelope.slackMeta;
      expect(typeof slackMetaRaw).toBe("string");

      const slackMeta = readSlackMetadata(
        capturedStringSchema.parse(slackMetaRaw),
      );
      expect(slackMeta).not.toBeNull();
      expect(slackMeta!.source).toBe("slack");
      expect(slackMeta!.eventKind).toBe("reaction");
      expect(slackMeta!.channelId).toBe(SLACK_CHANNEL_ID);
      expect(slackMeta!.channelTs).toBe("1700000000.111111");
      // Slack sends no thread on a reaction, so the row claims none.
      expect(slackMeta!.threadTs).toBeUndefined();
      expect(slackMeta!.displayName).toBe(SLACK_DISPLAY_NAME);
      // Stable identity, not the sender-controlled label: the history
      // renderer attributes the fenced line's origin by this id.
      expect(slackMeta!.actorExternalUserId).toBe(SLACK_USER_ID);
      expect(slackMeta!.reaction).toEqual({
        emoji: "thumbsup",
        emojiKind: "shortcode",
        emojiName: "thumbsup",
        actorDisplayName: SLACK_DISPLAY_NAME,
        targetChannelTs: "1700000000.111111",
        op: "added",
      });
    });

    test("reaction_removed:eyes records op === removed", async () => {
      seedStoredMessage("1700000000.111111");
      const req = buildReactionRequest("reaction_removed:eyes");
      const resp = await handleChannelInbound(
        req,
        undefined,
        TEST_BEARER_TOKEN,
      );
      expect(resp.status).toBe(200);

      const rows = readPersistedMessages().filter(
        (r) => r.content === "[reaction]",
      );
      expect(rows.length).toBe(1);

      const envelope = jsonObjectSchema.parse(JSON.parse(rows[0].metadata!));
      const slackMeta = readSlackMetadata(
        capturedStringSchema.parse(envelope.slackMeta),
      );
      expect(slackMeta).not.toBeNull();
      expect(slackMeta!.eventKind).toBe("reaction");
      expect(slackMeta!.reaction?.op).toBe("removed");
      expect(slackMeta!.reaction?.emoji).toBe("eyes");
    });

    test("reaction without sourceMetadata.messageId is not persisted", async () => {
      const req = buildReactionRequest("reaction:thumbsup", {
        sourceMetadata: { chatType: "channel" },
      });
      const resp = await handleChannelInbound(
        req,
        undefined,
        TEST_BEARER_TOKEN,
      );
      expect(resp.status).toBe(200);
      // The payload resolver requires a target message id, so the dispatch
      // drops the event before the intercept and it never reads as a message.
      expect(jsonObjectSchema.parse(await resp.json()).reaction).toBe(
        "dropped_unresolvable_payload",
      );

      const rows = readPersistedMessages();
      expect(rows.length).toBe(0);
    });

    test("a reaction never claims a thread, so it is not thread evidence", async () => {
      // Storing the gateway's fabricated thread id here made the row look like
      // proof that a thread belongs to this conversation.
      seedStoredMessage("1700000000.111111");
      await handleChannelInbound(
        buildReactionRequest("reaction:thumbsup"),
        undefined,
        TEST_BEARER_TOKEN,
      );
      const rows = readPersistedMessages().filter(
        (r) => r.content === "[reaction]",
      );
      const meta = readSlackMetadata(
        capturedStringSchema.parse(
          jsonObjectSchema.parse(JSON.parse(rows[0].metadata!)).slackMeta,
        ),
      );
      expect(meta?.threadTs).toBeUndefined();
    });

    test("reaction without threadId omits threadTs in metadata", async () => {
      seedStoredMessage("1700000000.222222");
      const req = buildReactionRequest("reaction:wave", {
        sourceMetadata: {
          messageId: "1700000000.222222",
          chatType: "channel",
        },
      });
      const resp = await handleChannelInbound(
        req,
        undefined,
        TEST_BEARER_TOKEN,
      );
      expect(resp.status).toBe(200);

      const rows = readPersistedMessages().filter(
        (r) => r.content === "[reaction]",
      );
      expect(rows.length).toBe(1);

      const envelope = jsonObjectSchema.parse(JSON.parse(rows[0].metadata!));
      const slackMeta = readSlackMetadata(
        capturedStringSchema.parse(envelope.slackMeta),
      );
      expect(slackMeta).not.toBeNull();
      expect(slackMeta!.threadTs).toBeUndefined();
      expect(slackMeta!.channelTs).toBe("1700000000.222222");
      expect(slackMeta!.reaction?.targetChannelTs).toBe("1700000000.222222");
    });

    test("agent loop is never dispatched for reaction events", async () => {
      seedStoredMessage("1700000000.111111");
      let dispatchCount = 0;
      const processMessage = async (): Promise<{ messageId: string }> => {
        dispatchCount++;
        return { messageId: "agent-msg" };
      };

      await handleChannelInbound(
        buildReactionRequest("reaction:thumbsup"),
        processMessage,
        TEST_BEARER_TOKEN,
      );
      await handleChannelInbound(
        buildReactionRequest("reaction_removed:thumbsup"),
        processMessage,
        TEST_BEARER_TOKEN,
      );

      expect(dispatchCount).toBe(0);
    });

    test("duplicate reaction events do not double-persist", async () => {
      seedStoredMessage("1700000000.111111");
      const sharedExternalMessageId = `${SLACK_CHANNEL_ID}:1700000000.555555:alice`;
      const makeReq = () =>
        buildReactionRequest("reaction:tada", {
          externalMessageId: sharedExternalMessageId,
        });

      const r1 = await handleChannelInbound(
        makeReq(),
        undefined,
        TEST_BEARER_TOKEN,
      );
      const j1 = jsonObjectSchema.parse(await r1.json());
      expect(j1.duplicate).toBe(false);

      const r2 = await handleChannelInbound(
        makeReq(),
        undefined,
        TEST_BEARER_TOKEN,
      );
      const j2 = jsonObjectSchema.parse(await r2.json());
      expect(j2.duplicate).toBe(true);

      const rows = readPersistedMessages().filter(
        (r) => r.content === "[reaction]",
      );
      expect(rows.length).toBe(1);
    });

    test("a persisted reaction stale-marks the resident conversation", async () => {
      const conversationId = seedStoredMessage("1700000000.111111");
      const markHistoryStale = mock(() => {});
      setConversation(
        conversationId,
        asConversation({
          markHistoryStale,
        }),
      );

      const resp = await handleChannelInbound(
        buildReactionRequest("reaction:thumbsup"),
        undefined,
        TEST_BEARER_TOKEN,
      );
      expect(resp.status).toBe(200);
      expect(markHistoryStale).toHaveBeenCalledTimes(1);
    });

    test("a duplicate reaction does not stale-mark again", async () => {
      const conversationId = seedStoredMessage("1700000000.111111");
      const markHistoryStale = mock(() => {});
      setConversation(
        conversationId,
        asConversation({
          markHistoryStale,
        }),
      );
      const sharedExternalMessageId = `${SLACK_CHANNEL_ID}:1700000000.777777:bob`;
      const makeReq = () =>
        buildReactionRequest("reaction:tada", {
          externalMessageId: sharedExternalMessageId,
        });

      await handleChannelInbound(makeReq(), undefined, TEST_BEARER_TOKEN);
      await handleChannelInbound(makeReq(), undefined, TEST_BEARER_TOKEN);
      expect(markHistoryStale).toHaveBeenCalledTimes(1);
    });

    test("reaction on the assistant's own post lands in that conversation", async () => {
      // An outbound post opens no inbound event, so the only record of its ts
      // is the `slackMeta` on the assistant row. Seeded here the way the
      // outbound reconciler writes it.
      const botTs = "1700000000.999999";
      const conversationId = seedStoredMessage("1700000000.111111");
      const db = getDb();
      db.$client
        .prepare(
          `INSERT INTO messages (id, conversation_id, role, content, created_at, metadata)
         VALUES (?, ?, 'assistant', '"posted"', ?, ?)`,
        )
        .run(
          "msg-bot-post",
          conversationId,
          Date.now(),
          JSON.stringify({
            slackMeta: JSON.stringify({
              source: "slack",
              channelId: SLACK_CHANNEL_ID,
              channelTs: botTs,
              eventKind: "message",
            }),
          }),
        );

      const resp = await handleChannelInbound(
        buildReactionRequest("reaction:tada", {
          externalMessageId: `${SLACK_CHANNEL_ID}:${botTs}:reactor`,
          sourceMetadata: { messageId: botTs, chatType: "channel" },
        }),
        undefined,
        TEST_BEARER_TOKEN,
      );
      expect(resp.status).toBe(200);
      const body = jsonObjectSchema.parse(await resp.json());

      // An admitted actor adding a reaction to the assistant's own post wakes
      // a discretion turn instead of writing the passive row here: the turn's
      // own persisted user row is the reaction row.
      expect(body.reaction).toBe("wake_dispatched");
      expect(dispatchedWakes).toHaveLength(1);
      expect(dispatchedWakes[0].conversationId).toBe(conversationId);
      expect(typeof dispatchedWakes[0].slackReactionRowMeta).toBe("string");
      const reactionRow = db.$client
        .prepare<
          { conversationId: string },
          []
        >("SELECT conversation_id AS conversationId FROM messages WHERE content = '[reaction]'")
        .get();
      expect(reactionRow).toBeNull();
    });

    test("a reaction leaves the reacted message resolvable by its own id", async () => {
      // Two linked rows on one provider id would let a later edit or delete of
      // the message resolve to the reaction instead.
      const reactedTs = "1700000000.111111";
      seedStoredMessage(reactedTs);
      await handleChannelInbound(
        buildReactionRequest("reaction:thumbsup"),
        undefined,
        TEST_BEARER_TOKEN,
      );

      const db = getDb();
      const claimants = db.$client
        .prepare<{ n: number }, SQLQueryBindings[]>(
          `SELECT COUNT(*) AS n FROM channel_inbound_events
           WHERE source_message_id = ? AND message_id IS NOT NULL`,
        )
        .get(reactedTs)!.n;
      expect(claimants).toBe(1);
    });

    test("reaction on a message the assistant never stored creates no conversation", async () => {
      // The reported bug: Slack sends no `thread_ts` on a reaction, so keying a
      // conversation off the reaction's own address minted one per reacted
      // message, each holding a single "[reaction]" row and a permanent
      // "Generating title..." placeholder.
      const db = getDb();
      const countRows = (table: string): number =>
        db.$client
          .prepare<
            {
              n: number;
            },
            []
          >(`SELECT COUNT(*) AS n FROM ${table}`)
          .get()!.n;

      const resp = await handleChannelInbound(
        buildReactionRequest("reaction:thumbsup"),
        undefined,
        TEST_BEARER_TOKEN,
      );
      const json = jsonObjectSchema.parse(await resp.json());

      expect(json.accepted).toBe(true);
      expect(json.reaction).toBe("dropped_unknown_target");
      expect(countRows("conversations")).toBe(0);
      expect(countRows("channel_inbound_events")).toBe(0);
      expect(readPersistedMessages().length).toBe(0);
    });

    test("reaction lands in the conversation of the reacted message, not a new one", async () => {
      const targetConversationId = seedStoredMessage("1700000000.111111");
      const db = getDb();
      const conversationsBefore = db.$client
        .prepare<
          {
            n: number;
          },
          []
        >("SELECT COUNT(*) AS n FROM conversations")
        .get()!.n;

      const resp = await handleChannelInbound(
        buildReactionRequest("reaction:thumbsup"),
        undefined,
        TEST_BEARER_TOKEN,
      );
      expect(resp.status).toBe(200);

      const conversationsAfter = db.$client
        .prepare<
          {
            n: number;
          },
          []
        >("SELECT COUNT(*) AS n FROM conversations")
        .get()!.n;
      expect(conversationsAfter).toBe(conversationsBefore);

      const reactionRow = db.$client
        .prepare<
          { conversationId: string },
          []
        >("SELECT conversation_id AS conversationId FROM messages WHERE content = '[reaction]'")
        .get();
      expect(reactionRow?.conversationId).toBe(targetConversationId);
    });

    test("link to channel_inbound_events is created", async () => {
      seedStoredMessage("1700000000.111111");
      const req = buildReactionRequest("reaction:thumbsup");
      const resp = await handleChannelInbound(
        req,
        undefined,
        TEST_BEARER_TOKEN,
      );
      const json = jsonObjectSchema.parse(await resp.json());
      const eventId = capturedStringSchema.parse(json.eventId);

      const db = getDb();
      const messageRows = db
        .select()
        .from(messages)
        .all()
        .filter((row) => row.content === "[reaction]");
      expect(messageRows.length).toBe(1);

      const { channelInboundEvents } = (
        await import("../../persistence/schema/index.js")
      ).schema;
      const eventRow = db
        .select({ messageId: channelInboundEvents.messageId })
        .from(channelInboundEvents)
        .where(eq(channelInboundEvents.id, eventId))
        .get();
      expect(eventRow?.messageId).toBe(messageRows[0].id);
    });
  });

  // ---------------------------------------------------------------------------
  // Reaction access-control regression (LUM-2489)
  // ---------------------------------------------------------------------------
  //
  // A reaction is a passive signal, not an access attempt. Because reactions are
  // dispatched before the ingress pipeline, an unknown user's 👍 must never run
  // ACL (no trusted-contact verification handshake), create a conversation, or
  // write a binding — it is dropped as channel noise. A known contact's reaction
  // is recorded; neither triggers a verification challenge.

  describe("reaction access control (no verification handshake)", () => {
    const STRANGER_USER_ID = "U_REACTION_STRANGER";
    const CONTACT_USER_ID = "U_REACTION_CONTACT";
    const GUARDIAN_USER_ID = "U_GUARDIAN_REACT";
    // Guardian's approval channel is a DM, distinct from the public channel the
    // reaction lands in (mirroring production). Reusing the public channel id
    // would let a reactor match the guardian's channel via findContactChannel's
    // externalChatId fallback and mask the bug.
    const GUARDIAN_DM_CHAT = "D_GUARDIAN_DM";

    function tableCount(table: string): number {
      return getDb()
        .$client.prepare<
          {
            n: number;
          },
          []
        >(`SELECT COUNT(*) AS n FROM ${table}`)
        .get()!.n;
    }

    beforeEach(() => {
      resetState();
      // The assistant has a guardian (as in production); the reactors below are
      // different users.
      seedGatewayGuardian({
        channelType: "slack",
        address: GUARDIAN_USER_ID,
        principalId: GUARDIAN_USER_ID,
        externalChatId: GUARDIAN_DM_CHAT,
      });
      createGuardianBinding({
        channel: "slack",
        guardianExternalUserId: GUARDIAN_USER_ID,
        guardianDeliveryChatId: GUARDIAN_DM_CHAT,
        guardianPrincipalId: GUARDIAN_USER_ID,
      });
      msgCounter = 0;
    });

    test("stranger's reaction is dropped — no challenge, session, conversation, or row", async () => {
      let agentDispatched = false;
      const processMessage = async (): Promise<{ messageId: string }> => {
        agentDispatched = true;
        return { messageId: "should-not-be-called" };
      };

      const req = buildReactionRequest("reaction:thumbsup", {
        actorExternalId: STRANGER_USER_ID,
        actorDisplayName: "Outside Reactor",
        actorUsername: "outsider",
      });
      const resp = await handleChannelInbound(
        req,
        processMessage,
        TEST_BEARER_TOKEN,
      );
      const json = jsonObjectSchema.parse(await resp.json());

      // Accepted as a passive signal — never denied or turned into a challenge.
      expect(json.accepted).toBe(true);
      expect(json.denied).not.toBe(true);
      expect(json.reason).not.toBe("verification_challenge_sent");
      expect(json.verificationSessionId).toBeUndefined();
      expect(agentDispatched).toBe(false);

      // No verification handshake, and no side effects: a dropped reaction leaves
      // no transcript row, no conversation, and no binding. (Sessions are
      // gateway-owned; the absent challenge is asserted via the response above.)
      expect(readPersistedMessages().length).toBe(0);
      expect(tableCount("conversations")).toBe(0);
      expect(tableCount("external_conversation_bindings")).toBe(0);
    });

    test("known contact's reaction is recorded — no challenge", async () => {
      // A pending contact classifies as `unverified_contact` — a known tier, so
      // its reactions are recorded. On a real message it would be re-challenged,
      // but a reaction must not trigger that.
      seedContactChannel({
        sourceChannel: "slack",
        externalUserId: CONTACT_USER_ID,
        externalChatId: SLACK_CHANNEL_ID,
        status: "pending",
        policy: "allow",
        displayName: "Pending Contact",
      });

      seedStoredMessage("1700000000.111111");
      const req = buildReactionRequest("reaction:tada", {
        actorExternalId: CONTACT_USER_ID,
        actorDisplayName: "Pending Contact",
        actorUsername: "pending_contact",
      });
      const resp = await handleChannelInbound(
        req,
        undefined,
        TEST_BEARER_TOKEN,
      );
      const json = jsonObjectSchema.parse(await resp.json());

      expect(json.denied).not.toBe(true);
      expect(json.reason).not.toBe("verification_challenge_sent");

      const rows = readPersistedMessages().filter(
        (r) => r.content === "[reaction]",
      );
      expect(rows.length).toBe(1);
      const envelope = jsonObjectSchema.parse(JSON.parse(rows[0].metadata!));
      const slackMeta = readSlackMetadata(
        capturedStringSchema.parse(envelope.slackMeta),
      );
      expect(slackMeta?.eventKind).toBe("reaction");
      expect(slackMeta?.reaction?.emoji).toBe("tada");
    });
  });
});
