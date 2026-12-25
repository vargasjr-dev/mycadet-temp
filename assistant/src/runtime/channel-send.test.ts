import { afterEach } from "bun:test";
import { beforeEach, describe, expect, test } from "bun:test";

import type { ChannelDeliveryResult } from "@mycadet/gateway-client";

import { captureSyncEvents } from "../__tests__/helpers/capture-broadcasts.js";
import { useChannelDeliveries } from "../__tests__/helpers/channel-deliveries.js";
import { SYNC_TAGS } from "../daemon/message-types/sync.js";
import { ensureConversationExists } from "../persistence/conversation-crud.js";
import {
  deleteConversationKey,
  getConversationByKey,
} from "../persistence/conversation-key-store.js";
import { getDb, getSqliteFrom } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { upsertOutboundBinding } from "../persistence/external-conversation-store.js";
import { externalConversationBindings } from "../persistence/schema/calls.js";
import {
  channelOutboundPosts,
  messages,
} from "../persistence/schema/conversations.js";

afterEach(() => {
  getSqliteFrom(getDb()).exec(
    "DROP TRIGGER IF EXISTS fail_binding; DROP TRIGGER IF EXISTS fail_post",
  );
});

await initializeDb();

const deliverCalls: unknown[] = [];
let deliverResult: ChannelDeliveryResult;
useChannelDeliveries(async (url, payload) => {
  deliverCalls.push({ url, payload });
  return deliverResult;
});
function bindings() {
  return getDb().select().from(externalConversationBindings).all();
}
function posts() {
  return getDb().select().from(channelOutboundPosts).all();
}
function recorded() {
  return getDb().select().from(messages).all();
}
let listChanges = 0;
captureSyncEvents((tags) => {
  if (tags.includes(SYNC_TAGS.conversationsList)) {
    listChanges++;
  }
});

const {
  ChannelNotAddressableError,
  ChannelSendFailedError,
  isProactivelyAddressable,
  sendChannelText,
} = await import("./channel-send.js");

beforeEach(() => {
  deliverCalls.length = 0;
  getDb().delete(externalConversationBindings).run();
  getDb().delete(messages).run();
  for (const key of [
    "asst:self:telegram:123456789",
    "asst:self:telegram:123456789:thread:42",
  ]) {
    deleteConversationKey(key);
  }
  listChanges = 0;
  deliverResult = {
    ok: true,
    ts: "1700000000.000100",
    messageIds: ["1700000000.000100"],
  };
});

const sender = {
  conversationId: "conv-A",
  executionChannel: "slack",
  requesterChatId: "C123",
  sourceThreadId: "1690000000.000001",
};

describe("addressability", () => {
  test("a channel is addressable exactly when its transport declares it", () => {
    expect(isProactivelyAddressable("slack")).toBe(true);
    expect(isProactivelyAddressable("a2a")).toBe(false);
    expect(isProactivelyAddressable("email")).toBe(false);
    expect(isProactivelyAddressable("not-a-channel")).toBe(false);
  });

  test("refuses before delivery when the channel has no addressing", async () => {
    await expect(
      sendChannelText({
        channel: "email",
        target: { kind: "chat", chatId: "x" },
        text: "hi",
      }),
    ).rejects.toBeInstanceOf(ChannelNotAddressableError);

    expect(deliverCalls).toEqual([]);
  });
});

describe("delivery through the transport", () => {
  test("delivers to the address the transport resolves, with the rich render asked for", async () => {
    const result = await sendChannelText({
      channel: "slack",
      target: { kind: "chat", chatId: "C123", threadId: "1690000000.000001" },
      text: "hello",
      renderRichly: true,
      assistantId: "self",
    });

    expect(deliverCalls).toEqual([
      {
        url: expect.stringContaining("slack?threadTs=1690000000.000001"),
        payload: {
          chatId: "C123",
          text: "hello",
          renderRichly: true,
          assistantId: "self",
        },
      },
    ]);
    expect(result).toMatchObject({
      channel: "slack",
      chatId: "C123",
      threadId: "1690000000.000001",
      messageIds: ["1700000000.000100"],
      lastMessageId: "1700000000.000100",
    });
  });

  test("a send the channel does not acknowledge fails and records nothing", async () => {
    deliverResult = { ok: false };
    await expect(
      sendChannelText({
        channel: "slack",
        target: { kind: "chat", chatId: "C123" },
        text: "hello",
      }),
    ).rejects.toBeInstanceOf(ChannelSendFailedError);
    expect(recorded()).toHaveLength(0);
  });

  test("binds the chat's inbound conversation after acknowledgement, only where the transport declares it", async () => {
    await sendChannelText({
      channel: "telegram",
      target: { kind: "chat", chatId: "123456789" },
      text: "hello",
    });
    const binding = getConversationByKey("asst:self:telegram:123456789");
    expect(binding).not.toBeNull();
    expect(bindings()).toMatchObject([
      {
        conversationId: binding?.conversationId,
        sourceChannel: "telegram",
        externalChatId: "123456789",
        externalThreadId: null,
      },
    ]);

    getDb().delete(externalConversationBindings).run();
    await sendChannelText({
      channel: "slack",
      sender: {
        conversationId: "conv-A",
        executionChannel: "slack",
        requesterChatId: "C123",
      },
      target: { kind: "chat", chatId: "C123" },
      text: "hello",
    });
    expect(bindings()).toHaveLength(0);
  });

  test("a topic send binds the topic's own conversation, the one its replies resolve to", async () => {
    await sendChannelText({
      channel: "telegram",
      target: { kind: "chat", chatId: "123456789", threadId: "42" },
      text: "hello",
    });
    const binding = getConversationByKey(
      "asst:self:telegram:123456789:thread:42",
    );
    expect(binding).not.toBeNull();
    expect(bindings()).toMatchObject([
      {
        conversationId: binding?.conversationId,
        sourceChannel: "telegram",
        externalChatId: "123456789",
        externalThreadId: "42",
      },
    ]);
  });

  test("a conversation the binding mints reaches the list; one it finds does not", async () => {
    await sendChannelText({
      channel: "telegram",
      target: { kind: "chat", chatId: "123456789", threadId: "42" },
      text: "hello",
    });

    expect(listChanges).toBe(1);

    listChanges = 0;

    await sendChannelText({
      channel: "telegram",
      target: { kind: "chat", chatId: "123456789", threadId: "42" },
      text: "again",
    });
    expect(listChanges).toBe(0);
  });

  test("a binding that throws still leaves its minted conversation in the list", async () => {
    getSqliteFrom(getDb()).exec(
      "CREATE TEMP TRIGGER fail_binding BEFORE INSERT ON external_conversation_bindings BEGIN SELECT RAISE(ABORT,'binding unavailable'); END",
    );
    const result = await sendChannelText({
      channel: "telegram",
      target: { kind: "chat", chatId: "123456789", threadId: "42" },
      text: "hello",
    });
    expect(bindings()).toHaveLength(0);
    expect(listChanges).toBe(1);
    expect(result.messageIds).toEqual(["1700000000.000100"]);
  });

  test("a failed send binds nothing, so it does not move where the next inbound lands", async () => {
    deliverResult = { ok: false };
    await expect(
      sendChannelText({
        channel: "telegram",
        target: { kind: "chat", chatId: "123456789" },
        text: "hello",
      }),
    ).rejects.toBeInstanceOf(ChannelSendFailedError);
    expect(getConversationByKey("asst:self:telegram:123456789")).toBeNull();
    expect(bindings()).toHaveLength(0);
  });

  test("does not bind a chat when acting for another assistant", async () => {
    await sendChannelText({
      channel: "telegram",
      target: { kind: "chat", chatId: "123456789" },
      text: "hello",
      assistantId: "asst-other",
    });
    expect(getConversationByKey("asst:self:telegram:123456789")).toBeNull();
  });
});

describe("recording after acknowledgement", () => {
  test("records every acknowledged id in the chat's home, cross-posted from the sender", async () => {
    deliverResult = { ok: true, messageIds: ["10", "11", "12"] };
    const result = await sendChannelText({
      channel: "telegram",
      target: { kind: "chat", chatId: "123456789" },
      text: "a long message",
      sender: { conversationId: "conv-A" },
    });

    const [message] = recorded();
    expect(JSON.parse(message.metadata ?? "{}")).toMatchObject({
      crossPostedFrom: "conv-A",
    });
    expect(message.content).toContain("a long message");
    expect(
      posts()
        .map((p) => p.providerMessageId)
        .sort(),
    ).toEqual(["10", "11", "12"]);
    expect(
      posts().every(
        (p) => p.messageId === message.id && p.externalChatId === "123456789",
      ),
    ).toBe(true);
    expect(result).toMatchObject({
      messageIds: ["10", "11", "12"],
      lastMessageId: "12",
      recordedIn: message.conversationId,
    });
  });

  test("a success that names no message id is not an acknowledgement", async () => {
    deliverResult = { ok: true, messageIds: [] };
    await expect(
      sendChannelText({
        channel: "slack",
        target: { kind: "chat", chatId: "C123" },
        text: "hello",
      }),
    ).rejects.toThrow("acknowledged no message id");
    expect(recorded()).toHaveLength(0);
  });

  test("records nothing when the post landed in the turn's own chat and thread", async () => {
    await sendChannelText({
      channel: "slack",
      target: { kind: "chat", chatId: "C123", threadId: "1690000000.000001" },
      text: "hello",
      sender,
    });

    expect(recorded()).toHaveLength(0);
  });

  test("a send into the turn's chat but a different thread is a cross-post, recorded in that thread", async () => {
    await sendChannelText({
      channel: "slack",
      target: { kind: "chat", chatId: "C123", threadId: "1690000000.000009" },
      text: "hello",
      sender,
    });
    expect(recorded()).toHaveLength(1);
    expect(recorded()[0].metadata).toContain("1690000000.000009");
  });

  test("a thread-less delivery never matches a turn that arrived in a thread", async () => {
    await sendChannelText({
      channel: "slack",
      target: { kind: "chat", chatId: "C123" },
      text: "hello",
      sender,
    });
    expect(recorded()).toHaveLength(1);
  });

  test("a sender that arrived through no channel falls back to the home comparison", async () => {
    ensureConversationExists("conv-A", undefined);
    upsertOutboundBinding({
      sourceChannel: "slack",
      externalChatId: "C123",
      conversationId: "conv-A",
    });
    await sendChannelText({
      channel: "slack",
      target: { kind: "chat", chatId: "C123" },
      text: "hello",
      sender: { conversationId: "conv-A" },
    });
    expect(recorded()).toHaveLength(0);
  });

  test("a recording failure does not fail the send", async () => {
    getSqliteFrom(getDb()).exec(
      "CREATE TEMP TRIGGER fail_post BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'db unavailable'); END",
    );
    const result = await sendChannelText({
      channel: "slack",
      target: { kind: "chat", chatId: "C123" },
      text: "hello",
    });
    expect(result.messageIds).toEqual(["1700000000.000100"]);
    expect(result.recordedIn).toBeUndefined();
  });
});
