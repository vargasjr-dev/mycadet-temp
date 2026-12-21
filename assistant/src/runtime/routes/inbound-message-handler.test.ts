import type { SQLQueryBindings } from "bun:sqlite";
import {
  afterAll,
  afterEach,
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
import { v4 as uuid } from "uuid";
import { z } from "zod";

import {
  handleChannelInbound,
  setAdapterProcessMessage,
} from "../../__tests__/helpers/channel-test-adapter.js";
import { createGuardianBinding } from "../../__tests__/helpers/create-guardian-binding.js";
import {
  gatewayAclByChannelId,
  resetGatewayAclStore,
} from "../../__tests__/helpers/gateway-acl-store.js";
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
  validateAndConsumeVerification,
} from "../../__tests__/helpers/verification-sessions-ipc-sim.js";
import {
  loadRawConfig,
  saveRawConfig,
  setNestedValue,
} from "../../config/loader.js";
import { findContactChannel } from "../../contacts/contact-store.js";
import type { ChannelCapabilities } from "../../daemon/conversation-assembly-types.js";
import {
  clearConversations,
  setConversation,
} from "../../daemon/conversation-registry.js";
import { loadSlackChronologicalContext } from "../../daemon/conversation-runtime-assembly.js";
import type { TrustContext } from "../../daemon/trust-context-types.js";
import type {
  Message,
  Message as MessagingMessage,
} from "../../messaging/provider-types.js";
import {
  buildSlackTimezoneMetadata,
  readSlackMetadata,
  readSlackMetadataFromMessageMetadata,
  type SlackMessageMetadata,
  writeSlackMetadata,
} from "../../messaging/providers/slack/message-metadata.js";
import { readProviderMetadata } from "../../messaging/read-provider-metadata.js";
import type { MessageRow } from "../../persistence/conversation-crud.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { linkMessage, recordInbound } from "../../persistence/delivery-crud.js";
import { resolveMessageContentBlocks } from "../../persistence/message-content-file.js";
import { messages } from "../../persistence/schema/conversations.js";
import { contentBlockArraySchema } from "../../providers/content-block-schema.js";
import { base64Source } from "../../providers/media-resolve.js";
import type { Message as ProviderMessage } from "../../providers/types.js";
import type { RuntimeMessageConversationOptions } from "../http-types.js";
import {
  _backfillTriggerCache,
  _setDeleteLookupConfigForTests,
  triggerSlackThreadBackfillIfNeeded,
} from "./inbound-message-handler.js";
import * as backgroundDispatch from "./inbound-stages/background-dispatch.js";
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
    expect(resolveMessageContentBlocks(row!.content)).toMatchObject([
      {
        type: "deleted",
        originalContent: [
          { type: "text", text: "A message someone later deleted" },
        ],
      },
    ]);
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
    expect(resolveMessageContentBlocks(row!.content)).toMatchObject([
      {
        type: "deleted",
        originalContent: [
          { type: "text", text: "The reply a moderator later removed" },
        ],
      },
    ]);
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

  test("marks slackMeta.deletedAt and preserves the original blocks", async () => {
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
    expect(resolveMessageContentBlocks(row!.content)).toMatchObject([
      {
        type: "deleted",
        originalContent: [{ type: "text", text: "Original audited text" }],
      },
    ]);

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
    expect(resolveMessageContentBlocks(row!.content)).toMatchObject([
      {
        type: "deleted",
        originalContent: [
          {
            type: "text",
            text: "The reply that was later deleted from the thread",
          },
        ],
      },
    ]);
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
    expect(resolveMessageContentBlocks(row!.content)).toMatchObject([
      {
        type: "deleted",
        originalContent: [
          {
            type: "text",
            text: "The reply that was later deleted from the thread",
          },
        ],
      },
    ]);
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

    expect(resolveMessageContentBlocks(row!.content)).toMatchObject([
      {
        type: "deleted",
        originalContent: [{ type: "text", text: "Legacy pre-upgrade text" }],
      },
    ]);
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

describe("Slack thread backfill", () => {
  beforeAll(() => {
    mock.module("../../messaging/providers/slack/download.js", () => ({
      downloadSlackFile: downloadSlackFileMock,
    }));
    mock.module("../../messaging/providers/slack/adapter.js", () => ({
      slackProvider: {
        resolveConnection: async () => ({}),
        getThreadRepliesPage: async () => ({ messages: [], hasMore: false }),
        getHistory: async () => [],
      },
      withSlackBotToken: async (
        _account: string | undefined,
        fn: (token: string) => Promise<unknown>,
      ) => fn("test-slack-token"),
      resolveSlackBotUserId: async (
        _account: string | undefined,
        botId: string,
      ) => {
        if (botId === "B_ASSISTANT") {
          return "U_BOT";
        }
        if (botId === "B_OTHER") {
          return "U_OTHER_BOT";
        }
        return null;
      },
    }));
  });
  type DownloadedSlackFile = {
    filename: string;
    mimeType: string;
    data: string;
  };

  const downloadSlackFileMock = mock(
    async (
      _file: unknown,
      _token: string,
    ): Promise<DownloadedSlackFile | null> => null,
  );

  // Spy on backfillThreadWindowPage so the stub is scoped to this test file
  // only. Existing tests drive the message array through `backfillThreadMock`;
  // page metadata defaults to "complete" unless a test overrides the page spy.
  const backfillThreadMock = mock<typeof slackBackfill.backfillThreadWindow>(
    async () => [],
  );
  const backfillThreadPageMock = spyOn(
    slackBackfill,
    "backfillThreadWindowPage",
  );
  function installDefaultThreadPageMock(): void {
    backfillThreadPageMock.mockImplementation(async (...args) => ({
      messages: await backfillThreadMock(...args),
      hasMore: false,
    }));
  }
  installDefaultThreadPageMock();
  backfillThreadMock.mockResolvedValue([]);

  backfillDmMock.mockResolvedValue([]);
  afterAll(() => {
    backfillThreadPageMock.mockRestore();
  });

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  //
  // These helpers go directly against the SQLite layer rather than calling into
  // `conversation-crud.js`. The reason is test isolation: several other test
  // files in the suite mock `conversation-crud.js` partially (only the exports
  // they need), and Bun does not always reset such mocks between files. When
  // our test runs in the same process after one of those, calls like
  // `getMessages` come back as `undefined`. Going around the module entirely
  // keeps this test resilient to any future module-level mocks elsewhere.

  const SLACK_CHANNEL_ID = "C0THREAD";

  function resetState(): void {
    const db = getDb();
    db.$client.exec("DELETE FROM message_attachments");
    db.$client.exec("DELETE FROM attachments");
    db.$client.exec("DELETE FROM messages");
    db.$client.exec("DELETE FROM conversations");
    _backfillTriggerCache.clear();
    backfillThreadMock.mockReset();
    backfillThreadMock.mockImplementation(async () => []);
    backfillDmMock.mockReset();
    backfillDmMock.mockImplementation(async () => []);
    downloadSlackFileMock.mockReset();
    downloadSlackFileMock.mockResolvedValue(null);
    setConfiguredSlackBotUserId("U_BOT");
    setConfiguredUserTimezone(undefined);
  }

  function setConfiguredSlackBotUserId(botUserId: string): void {
    const raw = loadRawConfig();
    setNestedValue(raw, "slack.botUserId", botUserId);
    saveRawConfig(raw);
  }

  function setConfiguredUserTimezone(userTimezone: string | undefined): void {
    const raw = loadRawConfig();
    setNestedValue(raw, "ui.userTimezone", userTimezone);
    saveRawConfig(raw);
  }

  let convCounter = 0;

  function makeConversationId(): string {
    convCounter++;
    return `conv-test-${convCounter}-${uuid()}`;
  }

  function createTestConversation(): { id: string } {
    const db = getDb();
    const id = makeConversationId();
    const now = Date.now();
    db.$client
      .prepare(
        `INSERT INTO conversations (
        id, title, created_at, updated_at, total_input_tokens, total_output_tokens,
        total_estimated_cost, context_compacted_message_count, conversation_type,
        source, memory_scope_id, host_access, is_auto_title
      ) VALUES (?, NULL, ?, ?, 0, 0, 0, 0, 'standard', 'user', 'default', 0, 1)`,
      )
      .run(id, now, now);
    return { id };
  }

  let messageCounter = 0;

  function insertMessage(
    conversationId: string,
    role: string,
    content: string,
    metadata?: Record<string, unknown>,
  ): string {
    const db = getDb();
    const id = uuid();
    // Use a strictly increasing timestamp so the ORDER BY in
    // readMessagesByConversation is deterministic — Date.now() ties when
    // multiple inserts happen inside the same millisecond.
    messageCounter++;
    const now = Date.now() + messageCounter;
    const metadataStr = metadata ? JSON.stringify(metadata) : null;
    db.$client
      .prepare(
        `INSERT INTO messages (id, conversation_id, role, content, created_at, metadata)
       VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, conversationId, role, content, now, metadataStr);
    return id;
  }

  interface RawMessageRow {
    role: string;
    content: string;
    metadata: string | null;
  }

  function readMessagesByConversation(conversationId: string): RawMessageRow[] {
    const db = getDb();
    return db.$client
      .prepare<
        RawMessageRow,
        SQLQueryBindings[]
      >("SELECT role, content, metadata FROM messages WHERE conversation_id = ? ORDER BY created_at ASC")
      .all(conversationId);
  }

  function readMessageRowsByConversation(conversationId: string): MessageRow[] {
    const db = getDb();
    return db.$client
      .prepare<MessageRow, SQLQueryBindings[]>(
        `SELECT id, conversation_id AS conversationId, role, content,
              created_at AS createdAt, metadata
         FROM messages
        WHERE conversation_id = ?
        ORDER BY created_at ASC`,
      )
      .all(conversationId);
  }

  function makeBackfillMessage(
    overrides: Partial<MessagingMessage> = {},
  ): MessagingMessage {
    return {
      id: "1234.0",
      conversationId: SLACK_CHANNEL_ID,
      sender: { id: "U_USER", name: "Alice" },
      text: "thread parent",
      timestamp: 1700000000_000,
      threadId: undefined,
      platform: "slack",
      ...overrides,
    };
  }

  interface PersistedRow {
    role: string;
    /**
     * Inner content with any `<external_content …>` wrapper stripped. Most
     * assertions want to match against the raw text the backfill source
     * produced; the wrapping is verified separately via {@link rawContent}.
     */
    content: string;
    /** Raw persisted content, including any wrapping the daemon applied. */
    rawContent: string;
    channelTs: string | undefined;
    threadTs: string | undefined;
    displayName: string | undefined;
    actorExternalUserId: string | undefined;
    actorTimezone: string | undefined;
    actorTimezoneLabel: string | undefined;
    actorTimezoneOffsetSeconds: number | undefined;
    timestampTimezone: string | undefined;
    timestampTimezoneLabel: string | undefined;
    speakerTimezoneLabel: string | undefined;
    slackFiles: Array<{ name: string; mimetype?: string }> | undefined;
    provenanceTrustClass: string | undefined;
    provenanceSourceChannel: string | undefined;
    provenanceGuardianExternalUserId: string | undefined;
    provenanceRequesterIdentifier: string | undefined;
    provenanceContactId: string | undefined;
  }

  const EXTERNAL_CONTENT_WRAPPER =
    /^<external_content[^>]*>\n([\s\S]*?)\n<\/external_content>$/;

  function unwrapExternalContent(content: string): string {
    const match = content.match(EXTERNAL_CONTENT_WRAPPER);
    return match ? match[1] : content;
  }

  function readPersistedSlackRows(conversationId: string): PersistedRow[] {
    const rows = readMessagesByConversation(conversationId);
    const out: PersistedRow[] = [];
    for (const row of rows) {
      const blank: PersistedRow = {
        role: row.role,
        content: unwrapExternalContent(row.content),
        rawContent: row.content,
        channelTs: undefined,
        threadTs: undefined,
        displayName: undefined,
        actorExternalUserId: undefined,
        actorTimezone: undefined,
        actorTimezoneLabel: undefined,
        actorTimezoneOffsetSeconds: undefined,
        timestampTimezone: undefined,
        timestampTimezoneLabel: undefined,
        speakerTimezoneLabel: undefined,
        slackFiles: undefined,
        provenanceTrustClass: undefined,
        provenanceSourceChannel: undefined,
        provenanceGuardianExternalUserId: undefined,
        provenanceRequesterIdentifier: undefined,
        provenanceContactId: undefined,
      };
      if (!row.metadata) {
        out.push(blank);
        continue;
      }
      let envelope: Record<string, unknown>;
      try {
        envelope = jsonObjectSchema.parse(JSON.parse(row.metadata));
      } catch {
        out.push(blank);
        continue;
      }
      // Either envelope: a person's row still writes `slackMeta`, a
      // bot-authored row the neutral envelope with Slack's fields riding it.
      const slackMeta = readSlackMetadataFromMessageMetadata(row.metadata);
      if (slackMeta === null) {
        out.push(blank);
        continue;
      }
      out.push({
        role: row.role,
        content: unwrapExternalContent(row.content),
        rawContent: row.content,
        channelTs: slackMeta?.channelTs,
        threadTs: slackMeta?.threadTs,
        displayName: slackMeta?.displayName,
        actorExternalUserId: slackMeta?.actorExternalUserId,
        actorTimezone: slackMeta?.actorTimezone,
        actorTimezoneLabel: slackMeta?.actorTimezoneLabel,
        actorTimezoneOffsetSeconds: slackMeta?.actorTimezoneOffsetSeconds,
        timestampTimezone: slackMeta?.timestampTimezone,
        timestampTimezoneLabel: slackMeta?.timestampTimezoneLabel,
        speakerTimezoneLabel: slackMeta?.speakerTimezoneLabel,
        slackFiles: slackMeta?.slackFiles?.map((file) => ({
          name: file.name,
          ...(file.mimetype ? { mimetype: file.mimetype } : {}),
        })),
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
      });
    }
    return out;
  }

  function seedSlackRow(
    conversationId: string,
    channelTs: string,
    threadTs: string | undefined,
    text: string,
  ): void {
    insertMessage(conversationId, "user", text, {
      slackMeta: writeSlackMetadata({
        source: "slack",
        channelId: SLACK_CHANNEL_ID,
        channelTs,
        eventKind: "message",
        ...(threadTs ? { threadTs } : {}),
      }),
    });
  }

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  describe("triggerSlackThreadBackfillIfNeeded — gap detection and persistence", () => {
    beforeEach(() => {
      resetState();
    });

    afterEach(() => {
      backfillThreadMock.mockReset();
      installDefaultThreadPageMock();
      _backfillTriggerCache.clear();
    });

    test("inbound thread reply with unseen parent triggers backfill and persists ancestors with slackMeta", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.0",
          text: "parent",
          threadId: undefined,
          sender: { id: "U_PARENT", name: "Parent User" },
        }),
        makeBackfillMessage({
          id: "1234.1",
          text: "first reply",
          threadId: "1234.0",
          sender: { id: "U_REPLY1", name: "Reply One" },
        }),
        makeBackfillMessage({
          id: "1234.2",
          text: "second reply",
          threadId: "1234.0",
          sender: { id: "U_REPLY2", name: "Reply Two" },
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      expect(backfillThreadMock).toHaveBeenCalledTimes(1);
      const [calledChannel, calledThread] = backfillThreadMock.mock.calls[0];
      expect(calledChannel).toBe(SLACK_CHANNEL_ID);
      expect(calledThread).toBe("1234.0");

      const persisted = readPersistedSlackRows(conv.id);
      expect(persisted.length).toBe(3);

      const byChannelTs = new Map(
        persisted.map((p) => [p.channelTs ?? "<no-ts>", p]),
      );
      expect(byChannelTs.get("1234.0")?.content).toBe("parent");
      expect(byChannelTs.get("1234.0")?.displayName).toBe("Parent User");
      expect(byChannelTs.get("1234.0")?.threadTs).toBeUndefined();

      expect(byChannelTs.get("1234.1")?.content).toBe("first reply");
      expect(byChannelTs.get("1234.1")?.threadTs).toBe("1234.0");
      expect(byChannelTs.get("1234.1")?.displayName).toBe("Reply One");

      expect(byChannelTs.get("1234.2")?.content).toBe("second reply");
      expect(byChannelTs.get("1234.2")?.threadTs).toBe("1234.0");
      expect(byChannelTs.get("1234.2")?.displayName).toBe("Reply Two");
    });

    test("initial late-join backfill keeps the newest bounded page before the inbound mention", async () => {
      const conv = createTestConversation();
      const ts = (n: number) => `1700000000.${String(n).padStart(6, "0")}`;
      const inboundTs = ts(500000);

      backfillThreadPageMock.mockImplementation(async (...args) => {
        const messages = await backfillThreadMock(...args);
        const opts = args[2];
        if (opts?.limit === 25) {
          return { messages, hasMore: true, nextCursor: "early-page-2" };
        }
        return { messages, hasMore: false };
      });
      backfillThreadMock.mockImplementation(async (_channel, _thread, opts) => {
        if (opts?.limit === 25) {
          return Array.from({ length: 25 }, (_, i) =>
            makeBackfillMessage({
              id: ts(i),
              text: i === 0 ? "root context" : `early ${i}`,
              threadId: i === 0 ? undefined : ts(0),
            }),
          );
        }
        if (opts?.before === inboundTs && opts.after !== undefined) {
          return [
            ...Array.from({ length: 50 }, (_, i) => {
              const n = 499950 + i;
              return makeBackfillMessage({
                id: ts(n),
                text: n === 499999 ? "newest file share" : `recent ${n}`,
                threadId: ts(0),
                ...(n === 499999
                  ? {
                      metadata: {
                        slackFiles: [
                          {
                            id: "F123",
                            name: "requirements.txt",
                            mimetype: "text/plain",
                          },
                        ],
                      },
                    }
                  : {}),
              });
            }),
            makeBackfillMessage({
              id: ts(499960),
              text: "duplicate recent row",
              threadId: ts(0),
            }),
          ];
        }
        return [];
      });

      const result = await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: ts(0),
        excludeChannelTs: inboundTs,
      });

      expect(backfillThreadMock).toHaveBeenCalledTimes(2);
      expect(backfillThreadMock.mock.calls[0][2]?.limit).toBe(25);
      expect(backfillThreadMock.mock.calls[0][2]?.before).toBeUndefined();
      expect(backfillThreadMock.mock.calls[1][2]?.limit).toBe(50);
      expect(backfillThreadMock.mock.calls[1][2]?.before).toBe(inboundTs);
      expect(backfillThreadMock.mock.calls[1][2]?.after).toBeDefined();

      expect(result.reason).toBe("thread_late_join");
      expect(result.omittedMiddle).toBe(true);

      const persisted = readPersistedSlackRows(conv.id);
      expect(persisted.length).toBe(75);
      expect(persisted.find((p) => p.channelTs === ts(0))?.content).toBe(
        "root context",
      );
      expect(persisted.find((p) => p.channelTs === ts(250000))).toBeUndefined();
      expect(persisted.find((p) => p.channelTs === ts(499999))?.content).toBe(
        "newest file share",
      );
      expect(
        persisted
          .filter((p) => p.channelTs === ts(499960))
          .map((p) => p.content),
      ).toEqual(["recent 499960"]);
      expect(
        persisted.find((p) => p.channelTs === ts(499999))?.slackFiles,
      ).toEqual([{ name: "requirements.txt", mimetype: "text/plain" }]);
    });

    test("high-throughput initial backfill keeps shrinking after a truncated probe and persists newest pre-mention rows", async () => {
      const conv = createTestConversation();
      const ts = (seconds: number, micros = 0) =>
        `${seconds}.${String(micros).padStart(6, "0")}`;
      const threadTs = ts(1700000000);
      const inboundTs = ts(1700001000);
      const fiveMinuteAfter = ts(1700000700);
      const sixtySecondAfter = ts(1700000940);
      const tenSecondAfter = ts(1700000990);
      const newestPreMention = [
        makeBackfillMessage({
          id: ts(1700000997, 100000),
          text: "newest context 1",
          threadId: threadTs,
        }),
        makeBackfillMessage({
          id: ts(1700000998, 200000),
          text: "newest context 2",
          threadId: threadTs,
        }),
        makeBackfillMessage({
          id: ts(1700000999, 300000),
          text: "newest context 3",
          threadId: threadTs,
        }),
      ];

      backfillThreadPageMock.mockImplementation(
        async (_channel, _thread, opts) => {
          if (opts?.limit === 25 && opts.before === undefined) {
            return {
              messages: [
                makeBackfillMessage({
                  id: threadTs,
                  text: "thread parent",
                  threadId: undefined,
                }),
              ],
              hasMore: true,
            };
          }

          if (opts?.limit === 50 && opts.before === inboundTs) {
            if (
              opts.after === fiveMinuteAfter ||
              opts.after === sixtySecondAfter
            ) {
              return {
                messages: Array.from({ length: 50 }, (_, i) =>
                  makeBackfillMessage({
                    id: ts(1700000940 + i, i),
                    text: `truncated high-throughput ${i}`,
                    threadId: threadTs,
                  }),
                ),
                hasMore: true,
                nextCursor: "still-truncated",
              };
            }

            if (opts.after === tenSecondAfter) {
              return { messages: newestPreMention, hasMore: false };
            }
          }

          return { messages: [], hasMore: false };
        },
      );

      const pageCallOffset = backfillThreadPageMock.mock.calls.length;

      const result = await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs,
        excludeChannelTs: inboundTs,
      });

      const afterAttempts = backfillThreadPageMock.mock.calls
        .slice(pageCallOffset)
        .map((call) => call[2]?.after)
        .filter((after): after is string => after !== undefined);
      expect(afterAttempts).toContain(sixtySecondAfter);
      expect(afterAttempts).toContain(tenSecondAfter);
      expect(afterAttempts.indexOf(tenSecondAfter)).toBeGreaterThan(
        afterAttempts.indexOf(sixtySecondAfter),
      );

      expect(result.reason).toBe("thread_late_join");
      expect(result.omittedMiddle).toBe(true);

      const persisted = readPersistedSlackRows(conv.id);
      expect(
        persisted.filter((p) => p.threadTs === threadTs).map((p) => p.content),
      ).toEqual(["newest context 1", "newest context 2", "newest context 3"]);
      expect(
        persisted.some((p) =>
          p.content.startsWith("truncated high-throughput"),
        ),
      ).toBe(false);
      expect(persisted.find((p) => p.channelTs === inboundTs)).toBeUndefined();
    });

    test("high-throughput initial backfill still runs near-upper fallback after shrinking attempts are exhausted", async () => {
      const conv = createTestConversation();
      const ts = (seconds: number, micros = 0) =>
        `${seconds}.${String(micros).padStart(6, "0")}`;
      const threadTs = ts(1700000000);
      const inboundTs = ts(1700001000);
      const fiveMinuteAfter = ts(1700000700);
      const sixtySecondAfter = ts(1700000940);
      const tenSecondAfter = ts(1700000990);
      const oneSecondAfter = ts(1700000999);
      const hundredMillisecondAfter = ts(1700000999, 900000);
      const nearUpperFallbackAfter = ts(1700000999, 999998);

      backfillThreadPageMock.mockImplementation(
        async (_channel, _thread, opts) => {
          if (opts?.limit === 25 && opts.before === undefined) {
            return {
              messages: [
                makeBackfillMessage({
                  id: threadTs,
                  text: "thread parent",
                  threadId: undefined,
                }),
              ],
              hasMore: true,
            };
          }

          if (opts?.limit === 50 && opts.before === inboundTs) {
            if (opts.after === nearUpperFallbackAfter) {
              return {
                messages: [
                  makeBackfillMessage({
                    id: ts(1700000999, 999999),
                    text: "newest context after exhausted probes",
                    threadId: threadTs,
                  }),
                ],
                hasMore: false,
              };
            }

            return {
              messages: Array.from({ length: 50 }, (_, i) =>
                makeBackfillMessage({
                  id: ts(1700000999, 900000 + i),
                  text: `truncated exhausted probe ${i}`,
                  threadId: threadTs,
                }),
              ),
              hasMore: true,
              nextCursor: "still-truncated",
            };
          }

          return { messages: [], hasMore: false };
        },
      );

      const exhaustedPageCallOffset = backfillThreadPageMock.mock.calls.length;

      const result = await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs,
        excludeChannelTs: inboundTs,
      });

      const afterAttempts = backfillThreadPageMock.mock.calls
        .slice(exhaustedPageCallOffset)
        .map((call) => call[2]?.after)
        .filter((after): after is string => after !== undefined);
      expect(afterAttempts).toEqual([
        fiveMinuteAfter,
        sixtySecondAfter,
        tenSecondAfter,
        oneSecondAfter,
        hundredMillisecondAfter,
        nearUpperFallbackAfter,
      ]);

      expect(result.reason).toBe("thread_late_join");
      expect(result.omittedMiddle).toBe(true);

      const persisted = readPersistedSlackRows(conv.id);
      expect(
        persisted.find((p) => p.channelTs === ts(1700000999, 999999))?.content,
      ).toBe("newest context after exhausted probes");
      expect(
        persisted.some((p) =>
          p.content.startsWith("truncated exhausted probe"),
        ),
      ).toBe(false);
      expect(persisted.find((p) => p.channelTs === inboundTs)).toBeUndefined();
    });

    test("backfill is NOT triggered when the parent is already persisted and no upper-bound gap is known", async () => {
      const conv = createTestConversation();

      // Seed the parent message before the trigger runs — simulates a
      // conversation where the daemon has already seen the thread parent but
      // the caller did not provide the inbound Slack ts needed to bound a gap.
      seedSlackRow(conv.id, "1234.0", undefined, "already here");

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      expect(backfillThreadMock).not.toHaveBeenCalled();

      const persisted = readPersistedSlackRows(conv.id);
      expect(persisted.length).toBe(1);
      expect(persisted[0].channelTs).toBe("1234.0");
    });

    test("parent already persisted but later replies are missing triggers a bounded delta backfill", async () => {
      const conv = createTestConversation();

      seedSlackRow(conv.id, "1234.0", undefined, "parent already here");

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.0",
          text: "duplicate parent",
          threadId: undefined,
        }),
        makeBackfillMessage({
          id: "1234.1",
          text: "unseen earlier reply",
          threadId: "1234.0",
        }),
        makeBackfillMessage({
          id: "1234.5",
          text: "live inbound reply",
          threadId: "1234.0",
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        excludeChannelTs: "1234.5",
      });

      expect(backfillThreadMock).toHaveBeenCalledTimes(1);
      const [, , opts] = backfillThreadMock.mock.calls[0];
      expect(opts?.after).toBe("1234.0");
      expect(opts?.before).toBe("1234.5");

      const persisted = readPersistedSlackRows(conv.id);
      expect(persisted.length).toBe(2);
      expect(persisted.find((p) => p.channelTs === "1234.0")?.content).toBe(
        "parent already here",
      );
      expect(persisted.find((p) => p.channelTs === "1234.1")?.content).toBe(
        "unseen earlier reply",
      );
      expect(persisted.find((p) => p.channelTs === "1234.5")).toBeUndefined();
    });

    test("multi-page delta backfill keeps the newest rows before the inbound mention", async () => {
      const conv = createTestConversation();
      const parentTs = "1699990000.000000";
      const inboundTs = "1700000000.500000";
      const ts = (n: number) => `1700000000.${String(n).padStart(6, "0")}`;

      seedSlackRow(conv.id, parentTs, undefined, "parent already here");

      backfillThreadPageMock.mockImplementation(async (...args) => {
        const messages = await backfillThreadMock(...args);
        const opts = args[2];
        if (opts?.limit === 1) {
          return { messages, hasMore: messages.length > 0 };
        }
        return { messages, hasMore: false };
      });
      backfillThreadMock.mockImplementation(async (_channel, _thread, opts) => {
        if (opts?.limit === 1) {
          return [
            makeBackfillMessage({
              id: ts(100000),
              text: "omitted earlier delta",
              threadId: parentTs,
            }),
          ];
        }
        if (opts?.before === inboundTs && opts.after !== parentTs) {
          return Array.from({ length: 50 }, (_, i) => {
            const n = 499950 + i;
            return makeBackfillMessage({
              id: ts(n),
              text: `newest delta ${n}`,
              threadId: parentTs,
            });
          });
        }
        return [];
      });

      const result = await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: parentTs,
        excludeChannelTs: inboundTs,
      });

      expect(result.reason).toBe("thread_delta");
      expect(result.omittedMiddle).toBe(true);
      expect(backfillThreadMock.mock.calls[0][2]?.before).toBe(inboundTs);
      expect(backfillThreadMock.mock.calls[0][2]?.after).not.toBe(parentTs);

      const persisted = readPersistedSlackRows(conv.id);
      expect(persisted.find((p) => p.channelTs === parentTs)?.content).toBe(
        "parent already here",
      );
      expect(persisted.find((p) => p.channelTs === ts(100000))).toBeUndefined();
      expect(persisted.find((p) => p.channelTs === ts(499999))?.content).toBe(
        "newest delta 499999",
      );
      expect(persisted.find((p) => p.channelTs === inboundTs)).toBeUndefined();
    });

    test("file-bearing backfill renders a Slack file marker without binary hydration", async () => {
      const conv = createTestConversation();

      seedSlackRow(conv.id, "1234.0", undefined, "parent already here");

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.1",
          text: "uploaded the draft",
          threadId: "1234.0",
          sender: { id: "U_FILE", name: "File Sharer" },
          metadata: {
            slackFiles: [
              {
                id: "F-DRAFT",
                name: "project-plan.pdf",
                mimetype: "application/pdf",
              },
            ],
          },
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        excludeChannelTs: "1234.2",
      });

      const context = loadSlackChronologicalContext(
        conv.id,
        SLACK_CHANNEL_CAPS,
        {
          loader: readMessageRowsByConversation,
          trustClass: "guardian",
        },
      );

      expect(context).not.toBeNull();
      const rendered = flattenText(context!.messages);
      expect(rendered).toContain("uploaded the draft");
      expect(rendered).toContain(
        "[attached file: project-plan.pdf, application/pdf]",
      );
      expect(rendered).not.toContain("F-DRAFT");
    });

    test("backfilled Slack image files are persisted as image content blocks", async () => {
      const conv = createTestConversation();

      seedSlackRow(conv.id, "1234.0", undefined, "parent already here");

      const imageBase64 = Buffer.from("fake image bytes").toString("base64");
      downloadSlackFileMock.mockResolvedValue({
        filename: "diagram.png",
        mimeType: "image/png",
        data: imageBase64,
      });
      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.1",
          text: "uploaded the diagram",
          threadId: "1234.0",
          sender: { id: "U_IMAGE", name: "Image Sharer" },
          metadata: {
            slackFiles: [
              {
                id: "F-DIAGRAM",
                name: "diagram.png",
                mimetype: "image/png",
                urlPrivateDownload:
                  "https://files.slack.com/files-pri/T/F/download",
              },
            ],
          },
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        excludeChannelTs: "1234.2",
      });

      expect(downloadSlackFileMock).toHaveBeenCalledTimes(1);
      expect(downloadSlackFileMock.mock.calls[0]?.[1]).toBe("test-slack-token");

      const imageRow = readMessagesByConversation(conv.id).find((row) =>
        row.content.includes("uploaded the diagram"),
      );
      expect(imageRow).toBeDefined();
      const blocks = contentBlockArraySchema.parse(
        JSON.parse(imageRow!.content),
      );
      const textBlock = blocks.find(
        (
          block,
        ): block is Extract<
          ProviderMessage["content"][number],
          { type: "text" }
        > => block.type === "text",
      );
      const imageBlock = blocks.find(
        (
          block,
        ): block is Extract<
          ProviderMessage["content"][number],
          { type: "image" }
        > => block.type === "image",
      );
      expect(textBlock?.text).toBe("uploaded the diagram");
      expect(textBlock?.text).not.toContain("<external_content");
      expect(imageBlock?.source.media_type).toBe("image/png");
      expect(base64Source(imageBlock!.source).data).toBe(imageBase64);

      const context = loadSlackChronologicalContext(
        conv.id,
        SLACK_CHANNEL_CAPS,
        {
          loader: readMessageRowsByConversation,
          trustClass: "guardian",
        },
      );

      expect(context).not.toBeNull();
      const contextImage = context!.messages
        .flatMap((message) => message.content)
        .find((block) => block.type === "image");
      expect(contextImage).toBeDefined();
    });

    test("backfilled assistant Slack image files are persisted as assistant image history", async () => {
      const conv = createTestConversation();

      seedSlackRow(conv.id, "1234.0", undefined, "parent already here");
      downloadSlackFileMock.mockResolvedValue({
        filename: "bot-diagram.png",
        mimeType: "image/png",
        data: Buffer.from("bot image bytes").toString("base64"),
      });
      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.1",
          text: "bot posted a diagram",
          threadId: "1234.0",
          sender: { id: "U_BOT", name: "Douglas" },
          metadata: {
            isBot: true,
            slackFiles: [
              {
                id: "F-BOT-DIAGRAM",
                name: "bot-diagram.png",
                mimetype: "image/png",
                urlPrivateDownload:
                  "https://files.slack.com/files-pri/T/F/download",
              },
            ],
          },
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        excludeChannelTs: "1234.2",
      });

      expect(downloadSlackFileMock).toHaveBeenCalledTimes(1);
      const botRow = readMessagesByConversation(conv.id).find((row) =>
        row.content.includes("bot posted a diagram"),
      );
      expect(botRow).toBeDefined();
      expect(botRow?.role).toBe("assistant");
      const blocks = contentBlockArraySchema.parse(JSON.parse(botRow!.content));
      const textBlock = blocks.find(
        (
          block,
        ): block is Extract<
          ProviderMessage["content"][number],
          { type: "text" }
        > => block.type === "text",
      );
      const imageBlock = blocks.find(
        (
          block,
        ): block is Extract<
          ProviderMessage["content"][number],
          { type: "image" }
        > => block.type === "image",
      );
      expect(textBlock?.text).toBe("bot posted a diagram");
      expect(textBlock?.text).not.toContain("<external_content");
      expect(imageBlock?.source.media_type).toBe("image/png");

      const context = loadSlackChronologicalContext(
        conv.id,
        SLACK_CHANNEL_CAPS,
        {
          loader: readMessageRowsByConversation,
          trustClass: "guardian",
        },
      );

      expect(context).not.toBeNull();
      const contextBotMessage = context!.messages.find(
        (message) =>
          message.role === "assistant" &&
          message.content.some(
            (block) =>
              block.type === "text" &&
              block.text.includes("bot posted a diagram"),
          ),
      );
      expect(contextBotMessage).toBeDefined();
      expect(
        contextBotMessage!.content
          .filter(
            (
              block,
            ): block is Extract<
              ProviderMessage["content"][number],
              { type: "text" }
            > => block.type === "text",
          )
          .map((block) => block.text)
          .join("\n"),
      ).not.toContain("<external_content");
      const contextImage = context!.messages
        .flatMap((message) => message.content)
        .find((block) => block.type === "image");
      expect(contextImage).toBeDefined();
    });

    test("backfilled non-guardian text is persisted raw with actor provenance", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.0",
          text: "i can't find the credential field",
          threadId: undefined,
          sender: { id: "U_ANITA", name: "Anita" },
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        guardianExternalUserId: "U_GUARDIAN",
      });

      const [persisted] = readPersistedSlackRows(conv.id).filter(
        (p) => p.channelTs === "1234.0",
      );
      expect(persisted).toBeDefined();
      expect(persisted.role).toBe("user");
      expect(persisted.rawContent).toBe("i can't find the credential field");
      expect(persisted.rawContent).not.toContain("<external_content");
      expect(persisted.content).toBe("i can't find the credential field");
      expect(persisted.actorExternalUserId).toBe("U_ANITA");
      expect(persisted.provenanceTrustClass).toBe("unknown");
      expect(persisted.provenanceSourceChannel).toBe("slack");
      expect(persisted.provenanceGuardianExternalUserId).toBe("U_GUARDIAN");
      expect(persisted.provenanceRequesterIdentifier).toBe("U_ANITA");
    });

    test("backfilled thread rows record the sender's gateway trust class and contact id", async () => {
      const conv = createTestConversation();
      readInboundTrustMock.mockImplementationOnce(async () => ({
        ok: true,
        verdict: {
          trustClass: "trusted_contact",
          canonicalSenderId: "U_ANITA",
          contactId: "contact-anita",
          channelId: "channel-anita",
          status: "active",
          policy: "allow",
        },
        admissionPolicy: null,
      }));
      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.0",
          text: "the export endpoint needs a scoped token",
          threadId: undefined,
          sender: { id: "U_ANITA", name: "Anita" },
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        guardianExternalUserId: "U_GUARDIAN",
      });

      const [persisted] = readPersistedSlackRows(conv.id).filter(
        (p) => p.channelTs === "1234.0",
      );
      expect(persisted?.provenanceTrustClass).toBe("trusted_contact");
      expect(persisted?.provenanceContactId).toBe("contact-anita");
      expect(readInboundTrustMock).toHaveBeenLastCalledWith({
        channelType: "slack",
        actorExternalId: "U_ANITA",
      });
    });

    test("backfilled Slack timezone metadata derives timestamp and speaker fields", async () => {
      const conv = createTestConversation();
      setConfiguredUserTimezone("America/Denver");

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.0",
          text: "non-guardian context",
          threadId: undefined,
          sender: { id: "U_ANITA", name: "Anita" },
          metadata: {
            actorTimezone: "America/New_York",
            actorTimezoneLabel: "ET",
            actorTimezoneOffsetSeconds: -18000,
          },
        }),
        makeBackfillMessage({
          id: "1234.1",
          text: "trusted context",
          threadId: "1234.0",
          sender: { id: "U_GUARDIAN", name: "Guardian User" },
          metadata: {
            actorTimezone: "America/Denver",
            actorTimezoneLabel: "MT",
            actorTimezoneOffsetSeconds: -25200,
          },
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        guardianExternalUserId: "U_GUARDIAN",
      });

      const persisted = readPersistedSlackRows(conv.id);
      const nonGuardian = persisted.find((p) => p.channelTs === "1234.0");
      expect(nonGuardian).toBeDefined();
      expect(nonGuardian?.actorTimezone).toBe("America/New_York");
      expect(nonGuardian?.actorTimezoneLabel).toBe("ET");
      expect(nonGuardian?.actorTimezoneOffsetSeconds).toBe(-18000);
      expect(nonGuardian?.timestampTimezone).toBe("America/Denver");
      expect(nonGuardian?.timestampTimezoneLabel).toBe("MT");
      expect(nonGuardian?.speakerTimezoneLabel).toBe("ET");

      const guardian = persisted.find((p) => p.channelTs === "1234.1");
      expect(guardian).toBeDefined();
      expect(guardian?.actorTimezone).toBe("America/Denver");
      expect(guardian?.actorTimezoneLabel).toBe("MT");
      expect(guardian?.actorTimezoneOffsetSeconds).toBe(-25200);
      expect(guardian?.timestampTimezone).toBe("America/Denver");
      expect(guardian?.timestampTimezoneLabel).toBe("MT");
      expect(guardian?.speakerTimezoneLabel).toBeUndefined();
    });

    test("backfilled guardian-authored text is persisted raw with guardian provenance", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.0",
          text: "here is the trusted context",
          threadId: undefined,
          sender: { id: "U_GUARDIAN", name: "Guardian User" },
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        guardianExternalUserId: "U_GUARDIAN",
      });

      const [persisted] = readPersistedSlackRows(conv.id).filter(
        (p) => p.channelTs === "1234.0",
      );
      expect(persisted).toBeDefined();
      expect(persisted.role).toBe("user");
      expect(persisted.rawContent).toBe("here is the trusted context");
      expect(persisted.rawContent).not.toContain("<external_content");
      expect(persisted.actorExternalUserId).toBe("U_GUARDIAN");
      expect(persisted.provenanceTrustClass).toBe("guardian");
      expect(persisted.provenanceSourceChannel).toBe("slack");
      expect(persisted.provenanceGuardianExternalUserId).toBe("U_GUARDIAN");
      expect(persisted.provenanceRequesterIdentifier).toBe("U_GUARDIAN");
    });

    test("backfilled assistant-authored text is persisted raw as assistant history", async () => {
      const conv = createTestConversation();
      setConfiguredUserTimezone("America/Denver");

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1772681880.000000",
          text: "earlier assistant reply",
          threadId: undefined,
          sender: { id: "U_BOT", name: "Douglas" },
          metadata: { isBot: true },
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1772681880.000000",
      });

      const [persisted] = readPersistedSlackRows(conv.id).filter(
        (p) => p.channelTs === "1772681880.000000",
      );
      expect(persisted).toBeDefined();
      expect(persisted.role).toBe("assistant");
      expect(persisted.rawContent).toBe("earlier assistant reply");
      expect(persisted.rawContent).not.toContain("<external_content");
      expect(persisted.actorExternalUserId).toBe("U_BOT");
      expect(persisted.timestampTimezone).toBe("America/Denver");
      expect(persisted.timestampTimezoneLabel).toBe("MT");
      expect(persisted.speakerTimezoneLabel).toBeUndefined();
      expect(persisted.provenanceTrustClass).toBe("unknown");
      expect(persisted.provenanceSourceChannel).toBe("slack");
      expect(persisted.provenanceRequesterIdentifier).toBe("U_BOT");

      const context = loadSlackChronologicalContext(
        conv.id,
        SLACK_CHANNEL_CAPS,
        {
          loader: readMessageRowsByConversation,
          trustClass: "guardian",
        },
      );
      expect(context).not.toBeNull();
      expect(context!.messages).toEqual([
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "earlier assistant reply",
            },
          ],
        },
      ]);
    });

    test("backfilled bot-id-only assistant text resolves to assistant history", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.0",
          text: "earlier assistant reply from bot id",
          threadId: undefined,
          sender: { id: "B_ASSISTANT", name: "Douglas" },
          metadata: { isBot: true, slackBotId: "B_ASSISTANT" },
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      const [persisted] = readPersistedSlackRows(conv.id).filter(
        (p) => p.channelTs === "1234.0",
      );
      expect(persisted).toBeDefined();
      expect(persisted.role).toBe("assistant");
      expect(persisted.rawContent).toBe("earlier assistant reply from bot id");
      expect(persisted.actorExternalUserId).toBe("B_ASSISTANT");
      expect(persisted.provenanceRequesterIdentifier).toBe("B_ASSISTANT");
    });

    test("backfilled third-party bot-authored text stays user history", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.0",
          text: "deployment bot status update",
          threadId: undefined,
          sender: { id: "U_OTHER_BOT", name: "Deploy Bot" },
          metadata: { isBot: true, slackBotId: "B_OTHER" },
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      const [persisted] = readPersistedSlackRows(conv.id).filter(
        (p) => p.channelTs === "1234.0",
      );
      expect(persisted).toBeDefined();
      expect(persisted.role).toBe("user");
      expect(persisted.rawContent).toBe("deployment bot status update");
      expect(persisted.actorExternalUserId).toBe("U_OTHER_BOT");
      expect(persisted.provenanceTrustClass).toBe("unknown");
      expect(persisted.provenanceSourceChannel).toBe("slack");
      expect(persisted.provenanceRequesterIdentifier).toBe("U_OTHER_BOT");
    });

    test("skips Slack assistant new-thread placeholder during backfill", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.0",
          text: "New Assistant Thread",
          threadId: undefined,
          sender: { id: "B_ASSISTANT", name: "Ada" },
          metadata: { isBot: true, slackBotId: "B_ASSISTANT" },
        }),
        makeBackfillMessage({
          id: "1234.1",
          text: "real bot context",
          threadId: "1234.0",
          sender: { id: "B_ASSISTANT", name: "Ada" },
          metadata: { isBot: true, slackBotId: "B_ASSISTANT" },
        }),
        makeBackfillMessage({
          id: "1234.2",
          text: "New Assistant Thread",
          threadId: undefined,
          sender: { id: "B_OTHER", name: "Build Bot" },
          metadata: { isBot: true, slackBotId: "B_OTHER" },
        }),
      ]);

      const result = await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      expect(result.fetched).toBe(3);
      expect(result.persisted).toBe(2);
      const rows = readPersistedSlackRows(conv.id);
      expect(rows.map((row) => row.rawContent).sort()).toEqual([
        "New Assistant Thread",
        "real bot context",
      ]);
      const assistantRow = rows.find(
        (row) => row.rawContent === "real bot context",
      );
      expect(assistantRow?.role).toBe("assistant");
      expect(assistantRow?.actorExternalUserId).toBe("B_ASSISTANT");
      expect(rows.some((row) => row.actorExternalUserId === "B_OTHER")).toBe(
        true,
      );
    });

    test("backfilled non-bot message with empty text is persisted unwrapped", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.0",
          text: "",
          threadId: undefined,
          sender: { id: "U_QUIET", name: "Quiet User" },
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      const [persisted] = readPersistedSlackRows(conv.id).filter(
        (p) => p.channelTs === "1234.0",
      );
      expect(persisted).toBeDefined();
      expect(persisted.rawContent).toBe("");
      expect(persisted.rawContent).not.toContain("<external_content");
    });

    test("latest stored thread message at or after inbound ts skips backfill using parsed Slack timestamps", async () => {
      const conv = createTestConversation();

      seedSlackRow(conv.id, "1234.0", undefined, "parent");
      seedSlackRow(conv.id, "1234.10", "1234.0", "newer stored reply");

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        excludeChannelTs: "1234.2",
      });

      expect(backfillThreadMock).not.toHaveBeenCalled();
      expect(readPersistedSlackRows(conv.id).length).toBe(2);
    });

    test("idempotency cache: a second call inside the TTL window does not re-fetch", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({ id: "1234.0", text: "parent" }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      // Second call for the same unbounded window — must short-circuit on the
      // in-memory cache without hitting backfillThreadWindow again.
      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      expect(backfillThreadMock).toHaveBeenCalledTimes(1);

      const persisted = readPersistedSlackRows(conv.id);
      // Only one parent row (no duplicate from the second trigger).
      expect(persisted.filter((p) => p.channelTs === "1234.0").length).toBe(1);
    });

    test("backfill error: turn proceeds, no crash, no rows written", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async () => {
        throw new Error("Slack API error: thread_not_found");
      });

      // Must not throw — error handling is internal.
      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      expect(backfillThreadMock).toHaveBeenCalledTimes(1);
      expect(readPersistedSlackRows(conv.id).length).toBe(0);
    });

    test("backfill returns duplicates that are already stored — only new rows are inserted", async () => {
      const conv = createTestConversation();

      // Pre-seed parent and sibling 1234.1 so the bounded delta response
      // includes one row that already exists (and must not be re-inserted)
      // plus one genuinely new sibling.
      seedSlackRow(conv.id, "1234.0", undefined, "parent");
      seedSlackRow(conv.id, "1234.1", "1234.0", "already here");

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.1",
          text: "duplicate sibling — must be skipped",
          threadId: "1234.0",
        }),
        makeBackfillMessage({
          id: "1234.2",
          text: "new sibling",
          threadId: "1234.0",
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        excludeChannelTs: "1234.3",
      });

      expect(backfillThreadMock).toHaveBeenCalledTimes(1);
      expect(backfillThreadMock.mock.calls[0][2]?.after).toBe("1234.1");
      expect(backfillThreadMock.mock.calls[0][2]?.before).toBe("1234.3");

      const persisted = readPersistedSlackRows(conv.id);
      expect(persisted.length).toBe(3);

      const oneRow = persisted.find((p) => p.channelTs === "1234.1");
      // The pre-seeded row's content remains; the duplicate from backfill was
      // skipped (otherwise the count would be 4 or the content would change).
      expect(oneRow?.content).toBe("already here");

      expect(persisted.find((p) => p.channelTs === "1234.0")?.content).toBe(
        "parent",
      );
      expect(persisted.find((p) => p.channelTs === "1234.2")?.content).toBe(
        "new sibling",
      );
    });

    test("empty backfill response leaves the conversation untouched but still seeds the cache", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async () => []);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      expect(backfillThreadMock).toHaveBeenCalledTimes(1);
      expect(readPersistedSlackRows(conv.id).length).toBe(0);

      // Cache should now be populated for this exact unbounded window, so an
      // immediate retry must not re-run the API call.
      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });
      expect(backfillThreadMock).toHaveBeenCalledTimes(1);
    });

    test("TTL cache suppresses the same bounded window but not a newer upper-bound window", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async () => []);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        excludeChannelTs: "1234.5",
      });
      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        excludeChannelTs: "1234.5",
      });
      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        excludeChannelTs: "1234.6",
      });

      expect(
        backfillThreadMock.mock.calls.some(
          (call) => call[2]?.before === "1234.5",
        ),
      ).toBe(true);
      expect(
        backfillThreadMock.mock.calls.some(
          (call) => call[2]?.before === "1234.6",
        ),
      ).toBe(true);
    });

    test("rapid consecutive replies can fetch a newer gap even when the prior inbound reply was only excluded", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async (_channel, _thread, opts) => {
        if (opts?.limit === 25) {
          return [
            makeBackfillMessage({
              id: "1234.0",
              text: "parent",
              threadId: undefined,
            }),
          ];
        }
        if (opts?.before === "1234.5") {
          return [
            makeBackfillMessage({
              id: "1234.0",
              text: "parent",
              threadId: undefined,
            }),
            makeBackfillMessage({
              id: "1234.4",
              text: "reply before first live inbound",
              threadId: "1234.0",
            }),
            makeBackfillMessage({
              id: "1234.5",
              text: "first live inbound",
              threadId: "1234.0",
            }),
          ];
        }
        return [
          makeBackfillMessage({
            id: "1234.5",
            text: "first live inbound recovered by newer window",
            threadId: "1234.0",
          }),
          makeBackfillMessage({
            id: "1234.6",
            text: "second live inbound",
            threadId: "1234.0",
          }),
        ];
      });

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        excludeChannelTs: "1234.5",
      });
      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        excludeChannelTs: "1234.6",
      });

      expect(backfillThreadMock.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(backfillThreadMock.mock.calls[0][2]?.after).toBeUndefined();
      expect(backfillThreadMock.mock.calls[0][2]?.before).toBeUndefined();
      expect(
        backfillThreadMock.mock.calls.some(
          (call) => call[2]?.before === "1234.5",
        ),
      ).toBe(true);
      expect(
        backfillThreadMock.mock.calls.some(
          (call) => call[2]?.before === "1234.6",
        ),
      ).toBe(true);

      const persisted = readPersistedSlackRows(conv.id);
      expect(persisted.map((p) => p.channelTs).sort()).toEqual([
        "1234.0",
        "1234.4",
        "1234.5",
      ]);
      expect(persisted.find((p) => p.channelTs === "1234.6")).toBeUndefined();
    });

    test("two distinct threads in the same conversation each trigger their own backfill", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async (_channel, threadTs) => [
        makeBackfillMessage({
          id: threadTs,
          text: `parent of ${threadTs}`,
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });
      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "5678.0",
      });

      expect(backfillThreadMock).toHaveBeenCalledTimes(2);

      const persisted = readPersistedSlackRows(conv.id);
      expect(persisted.length).toBe(2);
      expect(persisted.map((p) => p.channelTs).sort()).toEqual([
        "1234.0",
        "5678.0",
      ]);
    });

    test("backfilled message without text is persisted with empty content", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.0",
          text: "",
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      const persisted = readPersistedSlackRows(conv.id);
      expect(persisted.length).toBe(1);
      expect(persisted[0].content).toBe("");
      expect(persisted[0].channelTs).toBe("1234.0");
    });

    test("backfill skips messages with no id rather than crashing", async () => {
      const conv = createTestConversation();

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({ id: "", text: "no id" }),
        makeBackfillMessage({ id: "1234.0", text: "valid parent" }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      const persisted = readPersistedSlackRows(conv.id);
      expect(persisted.length).toBe(1);
      expect(persisted[0].channelTs).toBe("1234.0");
    });

    test("reaction row targeting the thread parent does not short-circuit ancestor backfill", async () => {
      const conv = createTestConversation();

      // A reaction on the thread parent stores the parent's ts as `channelTs`
      // (the reaction *targets* that message). If the dedup scan includes
      // reaction rows, ancestor backfill wrongly believes the parent is
      // already persisted and skips the network fetch.
      const db = getDb();
      messageCounter++;
      const now = Date.now() + messageCounter;
      db.$client
        .prepare(
          `INSERT INTO messages (id, conversation_id, role, content, created_at, metadata)
         VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          uuid(),
          conv.id,
          "user",
          "+1",
          now,
          JSON.stringify({
            slackMeta: writeSlackMetadata({
              source: "slack",
              channelId: SLACK_CHANNEL_ID,
              channelTs: "1234.0",
              eventKind: "reaction",
              reaction: {
                emoji: "+1",
                targetChannelTs: "1234.0",
                op: "added",
              },
            }),
          }),
        );

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({ id: "1234.0", text: "parent" }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      expect(backfillThreadMock).toHaveBeenCalledTimes(1);
      const persisted = readPersistedSlackRows(conv.id);
      // Reaction row + newly backfilled parent message row.
      expect(persisted.length).toBe(2);
      expect(
        persisted.find(
          (p) => p.channelTs === "1234.0" && p.content === "parent",
        ),
      ).toBeDefined();
    });

    test("excludeChannelTs pre-seeds the dedup set so the inbound message is not re-persisted", async () => {
      const conv = createTestConversation();

      // Simulate Slack's conversations.replies returning the just-received
      // inbound message alongside the thread parent — this is the normal
      // response shape. Without excludeChannelTs, the inbound row (persisted
      // concurrently in the background) would race the backfill and produce
      // a duplicate.
      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.0",
          text: "parent",
          threadId: undefined,
        }),
        makeBackfillMessage({
          id: "1234.5",
          text: "inbound reply — must be skipped",
          threadId: "1234.0",
        }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
        excludeChannelTs: "1234.5",
      });

      const persisted = readPersistedSlackRows(conv.id);
      // Only the parent should be persisted by backfill; the inbound (1234.5)
      // is owned by the concurrent inbound-processing path.
      expect(persisted.length).toBe(1);
      expect(persisted[0].channelTs).toBe("1234.0");
      expect(persisted.find((p) => p.channelTs === "1234.5")).toBeUndefined();
    });

    test("messages with malformed metadata in the conversation are tolerated when scanning", async () => {
      const conv = createTestConversation();

      // Insert a message with malformed (non-JSON) metadata directly. The
      // scan must not throw on parse errors.
      insertMessage(conv.id, "user", "malformed", { foo: "bar" });
      const db = getDb();
      db.$client
        .prepare(
          "UPDATE messages SET metadata = 'not-json' WHERE conversation_id = ?",
        )
        .run(conv.id);

      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({ id: "1234.0", text: "parent" }),
      ]);

      await triggerSlackThreadBackfillIfNeeded({
        conversationId: conv.id,
        channelId: SLACK_CHANNEL_ID,
        threadTs: "1234.0",
      });

      expect(backfillThreadMock).toHaveBeenCalledTimes(1);
      const persisted = readPersistedSlackRows(conv.id);
      // Two rows: the malformed row + the newly backfilled parent.
      expect(persisted.length).toBe(2);
      expect(persisted.find((p) => p.channelTs === "1234.0")?.content).toBe(
        "parent",
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Integration through handleChannelInbound — the wiring contract
  // ---------------------------------------------------------------------------

  const TEST_BEARER_TOKEN = "test-token";
  const HTTP_SLACK_CHANNEL_ID = "C0HTTPTHREAD";
  const HTTP_SLACK_USER_ID = "U_HTTP_USER";
  const HTTP_SLACK_DISPLAY_NAME = "Charlie Threader";

  function resetHttpState(): void {
    const db = getDb();
    db.run("DELETE FROM messages");
    db.run("DELETE FROM channel_inbound_events");
    db.run("DELETE FROM conversations");
    db.run("DELETE FROM contact_channels");
    db.run("DELETE FROM contacts");
    _backfillTriggerCache.clear();
    backfillThreadMock.mockReset();
    backfillThreadMock.mockImplementation(async () => []);
    backfillDmMock.mockReset();
    backfillDmMock.mockImplementation(async () => []);
    setAdapterProcessMessage(undefined);
  }

  function seedHttpActiveMember(chatId = HTTP_SLACK_CHANNEL_ID): void {
    seedContactChannel({
      sourceChannel: "slack",
      externalUserId: HTTP_SLACK_USER_ID,
      externalChatId: chatId,
      status: "active",
      policy: "allow",
      displayName: HTTP_SLACK_DISPLAY_NAME,
    });
  }

  function seedHttpGuardianMember(chatId = HTTP_SLACK_CHANNEL_ID): void {
    seedContactChannel({
      sourceChannel: "slack",
      externalUserId: HTTP_SLACK_USER_ID,
      externalChatId: chatId,
      status: "active",
      policy: "allow",
      displayName: HTTP_SLACK_DISPLAY_NAME,
      role: "guardian",
      verifiedAt: Date.now(),
      verifiedVia: "test",
    });
  }

  let httpMsgCounter = 0;

  function buildSlackChannelRequest(
    messageId: string,
    overrides: Record<string, unknown> = {},
  ): Request {
    httpMsgCounter++;
    const body: Record<string, unknown> = {
      sourceChannel: "slack",
      interface: "slack",
      conversationExternalId: HTTP_SLACK_CHANNEL_ID,
      externalMessageId: `${HTTP_SLACK_CHANNEL_ID}:${messageId}:${httpMsgCounter}`,
      content: "channel text",
      actorExternalId: HTTP_SLACK_USER_ID,
      actorDisplayName: HTTP_SLACK_DISPLAY_NAME,
      actorUsername: "charlie",
      replyCallbackUrl: "http://localhost:7830/deliver/slack",
      sourceMetadata: {
        messageId,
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

  function buildThreadReplyRequest(
    threadId: string,
    messageId: string,
    overrides: Record<string, unknown> = {},
  ): Request {
    httpMsgCounter++;
    const body: Record<string, unknown> = {
      sourceChannel: "slack",
      interface: "slack",
      conversationExternalId: HTTP_SLACK_CHANNEL_ID,
      externalMessageId: `${HTTP_SLACK_CHANNEL_ID}:${messageId}:${httpMsgCounter}`,
      content: "thread reply text",
      actorExternalId: HTTP_SLACK_USER_ID,
      actorDisplayName: HTTP_SLACK_DISPLAY_NAME,
      actorUsername: "charlie",
      replyCallbackUrl: "http://localhost:7830/deliver/slack",
      sourceMetadata: {
        messageId,
        threadId,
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

  function buildSlackDmRequest(
    channelId: string,
    messageId: string,
    overrides: Record<string, unknown> = {},
  ): Request {
    httpMsgCounter++;
    const body: Record<string, unknown> = {
      sourceChannel: "slack",
      interface: "slack",
      conversationExternalId: channelId,
      externalMessageId: `${channelId}:${messageId}:${httpMsgCounter}`,
      content: "DM text",
      actorExternalId: HTTP_SLACK_USER_ID,
      actorDisplayName: HTTP_SLACK_DISPLAY_NAME,
      actorUsername: "charlie",
      replyCallbackUrl: "http://localhost:7830/deliver/slack",
      sourceMetadata: {
        messageId,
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

  interface SlackInboundProcessOptions {
    attachmentIds?: string[];
    displayContent?: string;
    transport?: {
      channelId?: string;
      hints?: string[];
      uxBrief?: string;
      chatType?: string;
      clientTimezone?: string;
    };
    slackInbound?: {
      channelId: string;
      channelTs: string;
      threadTs?: string;
      displayName?: string;
      actorExternalUserId?: string;
      actorTimezone?: string;
      actorTimezoneLabel?: string;
      actorTimezoneOffsetSeconds?: number;
      timestampTimezone?: string;
      timestampTimezoneLabel?: string;
      speakerTimezoneLabel?: string;
    };
  }

  function persistSlackInboundFromProcessMessage(
    conversationId: string,
    content: string,
    options?: SlackInboundProcessOptions,
  ): string {
    const contentToPersist = options?.displayContent ?? content;
    const slackInbound = options?.slackInbound;
    return insertMessage(conversationId, "user", contentToPersist, {
      ...(slackInbound
        ? {
            slackMeta: writeSlackMetadata({
              source: "slack",
              channelId: slackInbound.channelId,
              channelTs: slackInbound.channelTs,
              ...(slackInbound.threadTs
                ? { threadTs: slackInbound.threadTs }
                : {}),
              ...(slackInbound.displayName
                ? { displayName: slackInbound.displayName }
                : {}),
              ...(slackInbound.actorExternalUserId
                ? { actorExternalUserId: slackInbound.actorExternalUserId }
                : {}),
              ...buildSlackTimezoneMetadata({
                actorTimezone: slackInbound.actorTimezone,
                actorTimezoneLabel: slackInbound.actorTimezoneLabel,
                actorTimezoneOffsetSeconds:
                  slackInbound.actorTimezoneOffsetSeconds,
                timestampTimezone: slackInbound.timestampTimezone,
                timestampTimezoneLabel: slackInbound.timestampTimezoneLabel,
                speakerTimezoneLabel: slackInbound.speakerTimezoneLabel,
              }),
              eventKind: "message",
            }),
          }
        : {}),
    });
  }

  const SLACK_CHANNEL_CAPS: ChannelCapabilities = {
    channel: "slack",
    dashboardCapable: false,
    supportsDynamicUi: false,
    supportsVoiceInput: false,
    chatType: "channel",
  };

  function flattenText(messages: ProviderMessage[]): string {
    return messages
      .flatMap((message) => message.content)
      .filter((block): block is { type: "text"; text: string } => {
        return block.type === "text";
      })
      .map((block) => block.text)
      .join("\n");
  }

  interface CapturedSlackProcessMessage {
    conversationId: string;
    content: string;
    options?: SlackInboundProcessOptions;
  }

  function seedAttachment(id: string): void {
    getDb()
      .$client.prepare(
        `INSERT INTO attachments (
          id, original_filename, mime_type, size_bytes, kind, data_base64, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        "attachment.pdf",
        "application/pdf",
        Buffer.byteLength("pdf bytes"),
        "upload",
        Buffer.from("pdf bytes").toString("base64"),
        Date.now(),
      );
  }

  async function handleAndCaptureLiveSlackProcessMessage(
    request: Request,
  ): Promise<CapturedSlackProcessMessage> {
    let captured: CapturedSlackProcessMessage | undefined;
    let resolveProcessed: (() => void) | undefined;
    const processed = new Promise<void>((resolve) => {
      resolveProcessed = resolve;
    });

    const processMessage = async (
      conversationId: string,
      content: string,
      options?: SlackInboundProcessOptions,
    ): Promise<{ messageId: string }> => {
      captured = { conversationId, content, options };
      const messageId = persistSlackInboundFromProcessMessage(
        conversationId,
        content,
        options,
      );
      resolveProcessed?.();
      return { messageId };
    };
    setAdapterProcessMessage(processMessage);

    const resp = await handleChannelInbound(
      request,
      processMessage,
      TEST_BEARER_TOKEN,
    );
    expect(resp.status).toBe(200);
    await Promise.race([
      processed,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("processMessage not called")), 250),
      ),
    ]);

    if (!captured) {
      throw new Error("processMessage not called");
    }
    return captured;
  }

  describe("handleChannelInbound — Slack thread backfill wiring", () => {
    beforeEach(() => {
      resetHttpState();
      seedHttpActiveMember();
      httpMsgCounter = 0;
    });

    afterEach(() => {
      backfillThreadMock.mockReset();
      installDefaultThreadPageMock();
      _backfillTriggerCache.clear();
    });

    test("inbound thread reply with no stored parent triggers backfill from the HTTP path", async () => {
      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.0",
          text: "parent",
          threadId: undefined,
          sender: { id: "U_PARENT", name: "Original Poster" },
        }),
        makeBackfillMessage({
          id: "1234.1",
          text: "earlier sibling",
          threadId: "1234.0",
          sender: { id: "U_SIB", name: "Earlier Sibling" },
        }),
      ]);

      let capturedHints: string[] | undefined;
      const processMessage = async (
        _conversationId: string,
        _content: string,
        options?: {
          transport?: { hints?: string[] };
        },
      ): Promise<{ messageId: string }> => {
        capturedHints = options?.transport?.hints;
        return { messageId: "agent-result-id" };
      };
      setAdapterProcessMessage(processMessage);

      const req = buildThreadReplyRequest("1234.0", "1234.3");
      const resp = await handleChannelInbound(
        req,
        processMessage,
        TEST_BEARER_TOKEN,
      );
      const json = jsonObjectSchema.parse(await resp.json());

      expect(json.accepted).toBe(true);
      expect(json.duplicate).toBe(false);

      // The backfill is fire-and-forget; settle the microtask queue so the
      // void-promise has time to write to the DB before we assert.
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(backfillThreadMock.mock.calls.length).toBeGreaterThanOrEqual(2);
      const [calledChannel, calledThread] = backfillThreadMock.mock.calls[0];
      expect(calledChannel).toBe(HTTP_SLACK_CHANNEL_ID);
      expect(calledThread).toBe("1234.0");

      const db = getDb();
      const rows = db.$client
        .prepare<
          { metadata: string | null },
          []
        >("SELECT metadata FROM messages")
        .all();

      const channelTimestamps = new Set<string>();
      for (const row of rows) {
        if (!row.metadata) {
          continue;
        }
        try {
          const envelope = jsonObjectSchema.parse(JSON.parse(row.metadata));
          if (typeof envelope.slackMeta === "string") {
            const slackMeta = readSlackMetadata(envelope.slackMeta);
            if (slackMeta) {
              channelTimestamps.add(slackMeta.channelTs);
            }
          }
        } catch {
          // ignore
        }
      }

      expect(channelTimestamps.has("1234.0")).toBe(true);
      expect(channelTimestamps.has("1234.1")).toBe(true);

      expect(capturedHints ?? []).toEqual([]);
    });

    test("live Slack non-guardian passes raw displayContent while wrapping model content", async () => {
      const rawContent = "live Slack raw text";
      const captured = await handleAndCaptureLiveSlackProcessMessage(
        buildSlackChannelRequest("1700000000.000300", {
          content: rawContent,
          clientTimezone: "America/Los_Angeles",
          sourceMetadata: {
            messageId: "1700000000.000300",
            chatType: "channel",
            timezone: "America/New_York",
            timezoneLabel: "Eastern Time",
            timezoneOffsetSeconds: -18000,
          },
        }),
      );

      expect(captured.content.match(/<external_content/g)?.length).toBe(1);
      expect(captured.content).toContain('<external_content source="slack"');
      expect(captured.content).not.toContain('source="webhook"');
      expect(captured.content).toContain(
        `\n${rawContent}\n</external_content>`,
      );
      expect(captured.options?.displayContent).toBe(rawContent);
      expect(captured.options?.slackInbound?.actorExternalUserId).toBe(
        HTTP_SLACK_USER_ID,
      );
      expect(captured.options?.transport?.clientTimezone).toBe(
        "America/Los_Angeles",
      );
      expect(captured.options?.slackInbound?.actorTimezone).toBe(
        "America/New_York",
      );
      expect(captured.options?.slackInbound?.timestampTimezone).toBe(
        "America/Los_Angeles",
      );
      expect(captured.options?.slackInbound?.timestampTimezoneLabel).toBe("PT");
      expect(captured.options?.slackInbound?.speakerTimezoneLabel).toBe(
        "Eastern Time",
      );

      const persisted = readMessagesByConversation(captured.conversationId);
      expect(persisted).toHaveLength(1);
      expect(persisted[0].content).toBe(rawContent);
      const [persistedSlackRow] = readPersistedSlackRows(
        captured.conversationId,
      );
      expect(persistedSlackRow?.timestampTimezone).toBe("America/Los_Angeles");
      expect(persistedSlackRow?.timestampTimezoneLabel).toBe("PT");
      expect(persistedSlackRow?.speakerTimezoneLabel).toBe("Eastern Time");
    });

    test("live Slack attachment-only passes empty raw displayContent for persistence", async () => {
      seedAttachment("att-slack-file");

      const captured = await handleAndCaptureLiveSlackProcessMessage(
        buildSlackChannelRequest("1700000000.000350", {
          content: "",
          attachmentIds: ["att-slack-file"],
        }),
      );

      expect(captured.content.match(/<external_content/g)?.length).toBe(1);
      expect(captured.content).toContain('<external_content source="slack"');
      expect(captured.content).toContain("\n\n</external_content>");
      expect(captured.options?.attachmentIds).toEqual(["att-slack-file"]);
      expect(captured.options?.displayContent).toBe("");

      const persisted = readMessagesByConversation(captured.conversationId);
      expect(persisted).toHaveLength(1);
      expect(persisted[0].content).toBe("");
      expect(persisted[0].content).not.toContain("<external_content");
    });

    test("live Slack guardian keeps raw content without displayContent", async () => {
      seedHttpGuardianMember();
      const rawContent = "guardian live Slack text";
      const captured = await handleAndCaptureLiveSlackProcessMessage(
        buildSlackChannelRequest("1700000000.000400", {
          content: rawContent,
        }),
      );

      expect(captured.content).toBe(rawContent);
      expect(captured.content).not.toContain("<external_content");
      expect(
        Object.prototype.hasOwnProperty.call(
          captured.options ?? {},
          "displayContent",
        ),
      ).toBe(false);

      const persisted = readMessagesByConversation(captured.conversationId);
      expect(persisted).toHaveLength(1);
      expect(persisted[0].content).toBe(rawContent);
    });

    test("late app mention sees unseen backfilled replies before the mention", async () => {
      let capturedTranscript = "";
      let secondTurnSeen = false;
      let resolveSecondTurn: (() => void) | undefined;
      const secondTurnProcessed = new Promise<void>((resolve) => {
        resolveSecondTurn = resolve;
      });

      const processMessage = async (
        conversationId: string,
        content: string,
        options?: SlackInboundProcessOptions,
      ): Promise<{ messageId: string }> => {
        const messageId = persistSlackInboundFromProcessMessage(
          conversationId,
          content,
          options,
        );
        if (options?.slackInbound?.channelTs === "1234.5") {
          const context = loadSlackChronologicalContext(
            conversationId,
            SLACK_CHANNEL_CAPS,
            {
              loader: readMessageRowsByConversation,
              trustClass: "guardian",
            },
          );
          capturedTranscript = context ? flattenText(context.messages) : "";
          secondTurnSeen = true;
          resolveSecondTurn?.();
        }
        return { messageId };
      };
      setAdapterProcessMessage(processMessage);

      const parentInbound = recordInbound(
        "slack",
        HTTP_SLACK_CHANNEL_ID,
        `${HTTP_SLACK_CHANNEL_ID}:1234.0:seed`,
        {
          sourceMessageId: "1234.0",
          sourceThreadId: "1234.0",
        },
      );
      persistSlackInboundFromProcessMessage(
        parentInbound.conversationId,
        "parent already stored",
        {
          slackInbound: {
            channelId: HTTP_SLACK_CHANNEL_ID,
            channelTs: "1234.0",
            threadTs: "1234.0",
            displayName: HTTP_SLACK_DISPLAY_NAME,
          },
        },
      );

      backfillThreadMock.mockReset();
      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1234.1",
          text: "unseen first reply",
          threadId: "1234.0",
          sender: { id: "U_ONE", name: "Reply One" },
        }),
        makeBackfillMessage({
          id: "1234.2",
          text: "unseen second reply",
          threadId: "1234.0",
          sender: { id: "U_TWO", name: "Reply Two" },
        }),
        makeBackfillMessage({
          id: "1234.5",
          text: "live app mention should not be duplicated by backfill",
          threadId: "1234.0",
          sender: { id: HTTP_SLACK_USER_ID, name: HTTP_SLACK_DISPLAY_NAME },
        }),
      ]);

      const mentionResp = await handleChannelInbound(
        buildThreadReplyRequest("1234.0", "1234.5", {
          content: "<@U_ASSISTANT> please answer with the missing context",
          sourceMetadata: {
            messageId: "1234.5",
            threadId: "1234.0",
            chatType: "channel",
            eventType: "app_mention",
          },
        }),
        processMessage,
        TEST_BEARER_TOKEN,
      );
      expect(mentionResp.status).toBe(200);

      await Promise.race([
        secondTurnProcessed,
        new Promise((resolve) => setTimeout(resolve, 250)),
      ]);

      expect(secondTurnSeen).toBe(true);
      expect(backfillThreadMock).toHaveBeenCalledTimes(1);
      expect(backfillThreadMock.mock.calls[0][2]?.after).toBe("1234.0");
      expect(backfillThreadMock.mock.calls[0][2]?.before).toBe("1234.5");

      const parentIndex = capturedTranscript.indexOf("parent already stored");
      const firstReplyIndex = capturedTranscript.indexOf("unseen first reply");
      const secondReplyIndex = capturedTranscript.indexOf(
        "unseen second reply",
      );
      const mentionIndex = capturedTranscript.indexOf(
        "please answer with the missing context",
      );

      expect(parentIndex).toBeGreaterThanOrEqual(0);
      expect(firstReplyIndex).toBeGreaterThan(parentIndex);
      expect(secondReplyIndex).toBeGreaterThan(firstReplyIndex);
      expect(mentionIndex).toBeGreaterThan(secondReplyIndex);
      expect(
        capturedTranscript.match(/live app mention should not be duplicated/g),
      ).toBeNull();
    });

    test("cold-start Slack DMs still use backfillDm without thread backfill", async () => {
      const dmChannelId = "D0HTTPDM";
      seedHttpActiveMember(dmChannelId);
      backfillDmMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: "1700000000.000100",
          conversationId: dmChannelId,
          text: "earlier DM context",
          sender: { id: HTTP_SLACK_USER_ID, name: HTTP_SLACK_DISPLAY_NAME },
        }),
      ]);

      const processMessage = async (
        conversationId: string,
        content: string,
        options?: SlackInboundProcessOptions,
      ): Promise<{ messageId: string }> => ({
        messageId: persistSlackInboundFromProcessMessage(
          conversationId,
          content,
          options,
        ),
      });
      setAdapterProcessMessage(processMessage);

      const resp = await handleChannelInbound(
        buildSlackDmRequest(dmChannelId, "1700000000.000200"),
        processMessage,
        TEST_BEARER_TOKEN,
      );

      expect(resp.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(backfillDmMock).toHaveBeenCalledTimes(1);
      expect(backfillDmMock.mock.calls[0][0]).toBe(dmChannelId);
      expect(backfillDmMock.mock.calls[0][1]).toMatchObject({
        limit: 50,
        before: "1700000000.000200",
      });
      expect(backfillThreadMock).not.toHaveBeenCalled();
    });

    test("threaded Slack DMs use thread backfill instead of whole-DM backfill", async () => {
      const dmChannelId = "D0HTTPAPPTHREAD";
      const threadTs = "1700000000.000100";
      const inboundTs = "1700000000.000300";
      seedHttpActiveMember(dmChannelId);
      backfillDmMock.mockImplementation(async () => {
        throw new Error("whole-DM backfill should not run for threaded DMs");
      });
      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({
          id: threadTs,
          conversationId: dmChannelId,
          text: "app DM thread root",
          sender: { id: HTTP_SLACK_USER_ID, name: HTTP_SLACK_DISPLAY_NAME },
        }),
        makeBackfillMessage({
          id: "1700000000.000200",
          conversationId: dmChannelId,
          text: "app DM thread context",
          threadId: threadTs,
          sender: { id: HTTP_SLACK_USER_ID, name: HTTP_SLACK_DISPLAY_NAME },
        }),
      ]);

      const processMessage = async (
        conversationId: string,
        content: string,
        options?: SlackInboundProcessOptions,
      ): Promise<{ messageId: string }> => ({
        messageId: persistSlackInboundFromProcessMessage(
          conversationId,
          content,
          options,
        ),
      });
      setAdapterProcessMessage(processMessage);

      const resp = await handleChannelInbound(
        buildSlackDmRequest(dmChannelId, inboundTs, {
          sourceMetadata: {
            messageId: inboundTs,
            threadId: threadTs,
            chatType: "im",
          },
        }),
        processMessage,
        TEST_BEARER_TOKEN,
      );

      expect(resp.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(backfillDmMock).not.toHaveBeenCalled();
      expect(backfillThreadMock.mock.calls.length).toBeGreaterThanOrEqual(1);
      const [calledChannel, calledThread] = backfillThreadMock.mock.calls[0];
      expect(calledChannel).toBe(dmChannelId);
      expect(calledThread).toBe(threadTs);
    });

    test("second thread reply within the TTL window can fetch a newer bounded gap", async () => {
      backfillThreadMock.mockImplementation(async () => [
        makeBackfillMessage({ id: "5678.0", text: "parent" }),
      ]);

      const processMessage = async (): Promise<{ messageId: string }> => ({
        messageId: "agent-result-id",
      });

      const r1 = await handleChannelInbound(
        buildThreadReplyRequest("5678.0", "5678.1"),
        processMessage,
        TEST_BEARER_TOKEN,
      );
      expect(r1.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 100));

      const r2 = await handleChannelInbound(
        buildThreadReplyRequest("5678.0", "5678.2"),
        processMessage,
        TEST_BEARER_TOKEN,
      );
      expect(r2.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(backfillThreadMock.mock.calls[0][2]?.before).toBeUndefined();
      expect(
        backfillThreadMock.mock.calls.some(
          (call) => call[2]?.before === "5678.1",
        ),
      ).toBe(true);
      expect(
        backfillThreadMock.mock.calls.some(
          (call) => call[2]?.before === "5678.2",
        ),
      ).toBe(true);
    });

    test("backfill error from the HTTP path does not crash the request", async () => {
      backfillThreadMock.mockImplementation(async () => {
        throw new Error("Slack API offline");
      });

      const processMessage = async (): Promise<{ messageId: string }> => ({
        messageId: "agent-result-id",
      });

      const resp = await handleChannelInbound(
        buildThreadReplyRequest("9999.0", "9999.1"),
        processMessage,
        TEST_BEARER_TOKEN,
      );

      expect(resp.status).toBe(200);
      const json = jsonObjectSchema.parse(await resp.json());
      expect(json.accepted).toBe(true);
    });

    test("backfill is awaited: parent is stored before handleChannelInbound returns", async () => {
      // Replace the resolved promise with a manually-controlled deferred so we
      // can prove that the inbound handler awaits the backfill rather than
      // racing it against the agent-loop dispatch. If `await` were missing,
      // `handleChannelInbound` would resolve before the parent row hit the
      // database and the immediate post-response read below would miss it.
      let resolveBackfill: (() => void) | null = null;
      const backfillCompleted = new Promise<void>((resolve) => {
        resolveBackfill = resolve;
      });

      backfillThreadMock.mockImplementation(async () => {
        await backfillCompleted;
        return [
          makeBackfillMessage({
            id: "8888.0",
            text: "thread parent",
            threadId: undefined,
            sender: { id: "U_PARENT_AWAIT", name: "Parent Author" },
          }),
        ];
      });

      let agentLoopFired = false;
      const processMessage = async (): Promise<{ messageId: string }> => {
        // The agent loop runs *after* backfill. Confirm the parent row is
        // already visible at this point — that proves the backfill landed
        // before dispatch.
        agentLoopFired = true;
        return { messageId: "agent-result-id" };
      };

      const inboundPromise = handleChannelInbound(
        buildThreadReplyRequest("8888.0", "8888.1"),
        processMessage,
        TEST_BEARER_TOKEN,
      );

      // Give the handler enough microtasks to reach the awaited backfill.
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Backfill is suspended at the awaited deferred — the parent row should
      // not yet be persisted, and the agent loop must not have fired.
      const db = getDb();
      const rowsBeforeResolve = db.$client
        .prepare<
          { metadata: string | null },
          []
        >("SELECT metadata FROM messages")
        .all();
      const tsBefore = rowsBeforeResolve
        .map((row) => {
          if (!row.metadata) {
            return undefined;
          }
          try {
            const env = jsonObjectSchema.parse(JSON.parse(row.metadata));
            if (typeof env.slackMeta !== "string") {
              return undefined;
            }
            const meta = readSlackMetadata(env.slackMeta);
            return meta?.channelTs;
          } catch {
            return undefined;
          }
        })
        .filter((ts): ts is string => ts !== undefined);
      expect(tsBefore.includes("8888.0")).toBe(false);
      expect(agentLoopFired).toBe(false);

      // Release the backfill mock; the awaited handler should now finish.
      resolveBackfill!();
      const resp = await inboundPromise;
      expect(resp.status).toBe(200);

      const rowsAfter = db.$client
        .prepare<
          { metadata: string | null },
          []
        >("SELECT metadata FROM messages")
        .all();
      const tsAfter = rowsAfter
        .map((row) => {
          if (!row.metadata) {
            return undefined;
          }
          try {
            const env = jsonObjectSchema.parse(JSON.parse(row.metadata));
            if (typeof env.slackMeta !== "string") {
              return undefined;
            }
            const meta = readSlackMetadata(env.slackMeta);
            return meta?.channelTs;
          } catch {
            return undefined;
          }
        })
        .filter((ts): ts is string => ts !== undefined);

      // The parent row is present before the response is delivered, so the
      // agent loop dispatched after this point sees it.
      expect(tsAfter.includes("8888.0")).toBe(true);
    });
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
  let restoreDispatch: () => void;
  afterAll(() => restoreDispatch());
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
    const dispatch = spyOn(
      backgroundDispatch,
      "processChannelMessageInBackground",
    ).mockImplementation((params) => {
      dispatchedWakes.push({ ...params });
    });
    restoreDispatch = () => dispatch.mockRestore();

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
        (r) => resolveMessageContentBlocks(r.content)[0]?.type === "reaction",
      );
      expect(rows.length).toBe(1);

      const row = rows[0];
      expect(row.role).toBe("user");
      expect(resolveMessageContentBlocks(row.content)).toMatchObject([
        { type: "reaction", reaction: { op: "added", emoji: "thumbsup" } },
      ]);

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
        (r) => resolveMessageContentBlocks(r.content)[0]?.type === "reaction",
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
        (r) => resolveMessageContentBlocks(r.content)[0]?.type === "reaction",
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
        (r) => resolveMessageContentBlocks(r.content)[0]?.type === "reaction",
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
        (r) => resolveMessageContentBlocks(r.content)[0]?.type === "reaction",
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
        >("SELECT conversation_id AS conversationId FROM messages WHERE json_valid(content) AND json_extract(content, '$[0].type') = 'reaction'")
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
        >("SELECT conversation_id AS conversationId FROM messages WHERE json_valid(content) AND json_extract(content, '$[0].type') = 'reaction'")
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
        .filter(
          (row) =>
            resolveMessageContentBlocks(row.content)[0]?.type === "reaction",
        );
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
        (r) => resolveMessageContentBlocks(r.content)[0]?.type === "reaction",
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

describe("Trusted contacts across channels", () => {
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
    mock.module("../access-request-helper.js", () => ({
      notifyGuardianOfAccessRequest: (params: Record<string, unknown>) => {
        notifyGuardianCalls.push(params);
        return {
          notified: true,
          created: true,
          requestId: `mock-req-${Date.now()}`,
        };
      },
    }));
    mock.module("../gateway-client.js", () => ({
      deliverChannelReply: async (
        url: string,
        payload: Record<string, unknown>,
      ) => {
        deliverReplyCalls.push({ url, payload });
      },
    }));
    mock.module("../approval-message-composer.js", () => ({
      composeApprovalMessage: () => "mock approval message",
      composeApprovalMessageGenerative: async () => "mock generative message",
    }));
    mock.module("../../channels/gateway-verification-sessions.js", () => ({
      createOutboundSession: async (
        params: Parameters<typeof createOutboundSession>[0],
      ) => createOutboundSession(params),
      createOutboundSessionConditional: async (
        params: Parameters<typeof createOutboundSessionGuarded>[0],
      ) => createOutboundSessionGuarded(params),
      getPendingSession: async (channel: string) => getPendingSession(channel),
      findActiveSession: async (
        channel: string,
        filter?: Parameters<typeof findActiveSession>[1],
      ) => findActiveSession(channel, filter),
    }));
  });

  const emitSignalCalls: Array<Record<string, unknown>> = [];

  // Mock access-request-helper directly to capture notification calls.
  // Bun's mock.module does not intercept transitive imports reliably, so
  // mocking emit-signal.js alone is not sufficient — access-request-helper
  // imports emit-signal before the mock takes effect.
  const notifyGuardianCalls: Array<Record<string, unknown>> = [];

  const deliverReplyCalls: Array<{
    url: string;
    payload: Record<string, unknown>;
  }> = [];

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  const TEST_BEARER_TOKEN = "test-token";

  function resetState(): void {
    resetVerificationSessionsSim();
    const db = getDb();
    db.run("DELETE FROM channel_inbound_events");
    db.run("DELETE FROM conversations");
    db.run("DELETE FROM notification_events");
    db.run("DELETE FROM contact_channels");
    db.run("DELETE FROM contacts");
    resetGatewayAclStore();
    emitSignalCalls.length = 0;
    notifyGuardianCalls.length = 0;
    deliverReplyCalls.length = 0;
  }

  interface ChannelTestConfig {
    channel: "telegram" | "slack";
    deliverEndpoint: string;
    senderExternalUserId: string;
    externalChatId: string;
    guardianExternalUserId: string;
    guardianChatId: string;
  }

  const CHANNEL_CONFIGS: ChannelTestConfig[] = [
    {
      channel: "telegram",
      deliverEndpoint: "/deliver/telegram",
      senderExternalUserId: "tg-user-456",
      externalChatId: "tg-chat-456",
      guardianExternalUserId: "tg-guardian-789",
      guardianChatId: "tg-guardian-chat-789",
    },
    {
      channel: "slack",
      deliverEndpoint: "/deliver/slack",
      senderExternalUserId: "U0123ABCDEF",
      externalChatId: "C0123ABCDEF",
      guardianExternalUserId: "U9876ZYXWVU",
      guardianChatId: "C9876ZYXWVU",
    },
  ];

  function buildInboundRequest(
    config: ChannelTestConfig,
    overrides: Record<string, unknown> = {},
  ): Request {
    const body: Record<string, unknown> = {
      sourceChannel: config.channel,
      interface: config.channel,
      conversationExternalId: config.externalChatId,
      externalMessageId: `msg-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 8)}`,
      content: "Hello, can I use this assistant?",
      actorExternalId: config.senderExternalUserId,
      actorDisplayName: "Test Requester",
      actorUsername: "test_requester",
      replyCallbackUrl: `http://localhost:7830${config.deliverEndpoint}`,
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
  // Parameterized tests for each channel
  // ---------------------------------------------------------------------------

  for (const config of CHANNEL_CONFIGS) {
    describe(`trusted contact flow on ${config.channel} channel`, () => {
      beforeEach(() => {
        resetState();
      });

      test("non-member message is denied with rejection reply", async () => {
        const req = buildInboundRequest(config);
        const resp = await handleChannelInbound(
          req,
          undefined,
          TEST_BEARER_TOKEN,
        );
        const json = jsonObjectSchema.parse(await resp.json());

        expect(json.denied).toBe(true);
        // Slack sends a verification challenge instead of a flat rejection
        if (config.channel === "slack") {
          expect(json.reason).toBe("verification_challenge_sent");
        } else {
          expect(json.reason).toBe("not_a_member");
        }
        expect(deliverReplyCalls.length).toBe(1);
        const replyText = z
          .string()
          .parse(jsonObjectSchema.parse(deliverReplyCalls[0].payload).text);
        if (config.channel === "slack") {
          expect(replyText).toContain("verification code");
        } else {
          expect(
            replyText.includes("you haven't been approved") ||
              replyText.includes("you don't have access"),
          ).toBe(true);
        }
      });

      test("guardian is notified when a non-member messages", async () => {
        createGuardianBinding({
          channel: config.channel,
          guardianExternalUserId: config.guardianExternalUserId,
          guardianDeliveryChatId: config.guardianChatId,
          guardianPrincipalId: config.guardianExternalUserId,
          verifiedVia: "test",
        });

        const req = buildInboundRequest(config);
        const resp = await handleChannelInbound(
          req,
          undefined,
          TEST_BEARER_TOKEN,
        );
        const json = jsonObjectSchema.parse(await resp.json());

        expect(json.denied).toBe(true);

        // Guardian notification helper was called for the correct channel
        expect(notifyGuardianCalls.length).toBe(1);
        expect(notifyGuardianCalls[0].sourceChannel).toBe(config.channel);
        expect(notifyGuardianCalls[0].actorExternalId).toBe(
          config.senderExternalUserId,
        );
      });

      test("verification creates active member for channel", () => {
        const session = createOutboundSession({
          channel: config.channel,
          expectedExternalUserId: config.senderExternalUserId,
          expectedChatId: config.externalChatId,
          identityBindingStatus: "bound",
          destinationAddress: config.externalChatId,
          verificationPurpose: "trusted_contact",
        });

        const challengeResult = validateAndConsumeVerification(
          config.channel,
          session.secret,
          config.senderExternalUserId,
          config.externalChatId,
        );

        expect(challengeResult.success).toBe(true);
        if (challengeResult.success) {
          expect(challengeResult.verificationType).toBe("trusted_contact");
        }

        seedContactChannel({
          sourceChannel: config.channel,
          externalUserId: config.senderExternalUserId,
          externalChatId: config.externalChatId,
          status: "active",
          policy: "allow",
          displayName: "Test Requester",
          username: "test_requester",
        });

        const contactResult = findContactChannel({
          channelType: config.channel,
          address: config.senderExternalUserId,
        });

        expect(contactResult).not.toBeNull();
        // Assert the gateway-resolved ACL landed in the gateway ACL store.
        const acl = gatewayAclByChannelId(contactResult!.channel.id);
        expect(acl!.status).toBe("active");
        expect(acl!.policy).toBe("allow");
        expect(contactResult!.channel.type).toBe(config.channel);
      });

      test("no cross-channel leakage between member records", () => {
        // Create a member for this channel
        seedContactChannel({
          sourceChannel: config.channel,
          externalUserId: config.senderExternalUserId,
          externalChatId: config.externalChatId,
          status: "active",
          policy: "allow",
        });

        // Should be found on this channel
        const sameChanResult = findContactChannel({
          channelType: config.channel,
          address: config.senderExternalUserId,
        });
        expect(sameChanResult).not.toBeNull();

        // Should NOT be found on a different channel
        const otherChannel =
          config.channel === "telegram" ? "slack" : "telegram";
        const crossChanResult = findContactChannel({
          channelType: otherChannel,
          address: config.senderExternalUserId,
        });
        expect(crossChanResult).toBeNull();
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Voice-specific: phone E.164 identity binding
  // ---------------------------------------------------------------------------

  describe("voice identity binding with E.164 phone numbers", () => {
    beforeEach(() => {
      resetState();
    });

    test("voice verification session binds to phone E.164", () => {
      const phone = "+15551234567";
      const session = createOutboundSession({
        channel: "phone",
        expectedExternalUserId: phone,
        expectedPhoneE164: phone,
        expectedChatId: phone,
        identityBindingStatus: "bound",
        destinationAddress: phone,
        verificationPurpose: "trusted_contact",
      });

      // Verify with matching phone identity
      const result = validateAndConsumeVerification(
        "phone",
        session.secret,
        phone,
        phone,
      );
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.verificationType).toBe("trusted_contact");
      }
    });

    test("voice verification rejects mismatched phone identity", () => {
      const expectedPhone = "+15551234567";
      const wrongPhone = "+15559999999";

      const session = createOutboundSession({
        channel: "phone",
        expectedExternalUserId: expectedPhone,
        expectedPhoneE164: expectedPhone,
        expectedChatId: expectedPhone,
        identityBindingStatus: "bound",
        destinationAddress: expectedPhone,
      });

      // Try to verify with a different phone (anti-oracle: same error message)
      const result = validateAndConsumeVerification(
        "phone",
        session.secret,
        wrongPhone,
        wrongPhone,
      );
      expect(result.success).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // Cross-channel: same user on different channels gets separate sessions
  // ---------------------------------------------------------------------------

  describe("cross-channel isolation", () => {
    beforeEach(() => {
      resetState();
    });

    test("verification sessions are scoped per channel", () => {
      // Create sessions on both channels
      const telegramSession = createOutboundSession({
        channel: "telegram",
        expectedExternalUserId: "user-123",
        expectedChatId: "chat-123",
        identityBindingStatus: "bound",
        destinationAddress: "chat-123",
      });

      const slackSession = createOutboundSession({
        channel: "slack",
        expectedExternalUserId: "U0123ABCDEF",
        expectedChatId: "C0123ABCDEF",
        identityBindingStatus: "bound",
        destinationAddress: "C0123ABCDEF",
      });

      // Telegram code should not work on Slack channel
      const wrongChannelResult = validateAndConsumeVerification(
        "slack",
        telegramSession.secret,
        "U0123ABCDEF",
        "C0123ABCDEF",
      );
      expect(wrongChannelResult.success).toBe(false);

      // Slack code should work on Slack channel
      const correctChannelResult = validateAndConsumeVerification(
        "slack",
        slackSession.secret,
        "U0123ABCDEF",
        "C0123ABCDEF",
      );
      expect(correctChannelResult.success).toBe(true);
    });
  });
});
