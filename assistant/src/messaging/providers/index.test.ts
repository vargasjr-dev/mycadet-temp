import { beforeEach, describe, expect, test } from "bun:test";

import type { ChannelReplyPayload } from "@mycadet/gateway-client";
import { ChannelDeliveryError } from "@mycadet/gateway-client/http-delivery";
import { z } from "zod";

import { useAttachments } from "../../__tests__/helpers/attachments.js";
import { useMemorySecureKeys } from "../../__tests__/helpers/secure-keys.js";
import { useWorkspaceDatabase } from "../../__tests__/helpers/workspace-database.js";
import {
  type HttpRequestRecord,
  mockHttp,
} from "../../__tests__/requests-mock.js";
import { credentialKey } from "../../security/credential-key.js";
useWorkspaceDatabase();
const files = useAttachments();
useMemorySecureKeys({
  [credentialKey("telegram", "bot_token")]: "test-token",
  [credentialKey("slack_channel", "bot_token")]: "xoxb-test",
  [credentialKey("discord_channel", "bot_token")]: "discord-test",
  [credentialKey("whatsapp", "phone_number_id")]: "test-id",
  [credentialKey("whatsapp", "access_token")]: "test-token",
});
const requests: HttpRequestRecord[] = [];
function sent(path: string, method?: string) {
  return requests.filter(
    (req) => req.url.includes(path) && (!method || req.method === method),
  );
}
const {
  deliverDirect,
  editChannelMessage,
  sendChannelReaction,
  sendChannelStreamOp,
  setChannelActivity,
  supportsChannelActivity,
  supportsChannelReaction,
  isDirectDelivery,
  getTransportForCallback,
} = await import("./index.js");

const BASE = "https://gateway.internal";

function payload(
  overrides: Partial<ChannelReplyPayload> = {},
): ChannelReplyPayload {
  return { chatId: "C1", ...overrides };
}

beforeEach(() => {
  requests.length = 0;
  const http = mockHttp();
  http.on("slack.com/api/", (req) => {
    requests.push(req);
    return {
      ok: true,
      ts: req.url.includes("startStream") ? "stream-ts" : "slack-ts",
    };
  });
  http.on("discord.com/", (req) => {
    requests.push(req);
    return req.method === "POST" && req.url.endsWith("/messages")
      ? { id: String(requests.length) }
      : new Response(null, { status: 204 });
  });
  http.on("api.telegram.org/", (req) => {
    requests.push(req);
    return { ok: true, result: { message_id: requests.length } };
  });
  http.on("/test-id/messages", (req) => {
    requests.push(req);
    return {
      messaging_product: "whatsapp",
      contacts: [{ input: "123", wa_id: "123" }],
      messages: [{ id: "wamid." + requests.length }],
    };
  });
});
describe("routing", () => {
  test("resolves each channel's callback path to its transport", () => {
    expect(
      getTransportForCallback(`${BASE}/deliver/slack?threadTs=1`)?.channel,
    ).toBe("slack");
    expect(getTransportForCallback(`${BASE}/deliver/telegram`)?.channel).toBe(
      "telegram",
    );
    expect(getTransportForCallback(`${BASE}/deliver/whatsapp`)?.channel).toBe(
      "whatsapp",
    );
    expect(getTransportForCallback(`${BASE}/deliver/discord`)?.channel).toBe(
      "discord",
    );
  });

  test("isDirectDelivery is true for owned paths, false otherwise", () => {
    expect(isDirectDelivery(`${BASE}/deliver/slack`)).toBe(true);
    expect(isDirectDelivery(`${BASE}/deliver/discord`)).toBe(true);
    expect(isDirectDelivery(`${BASE}/v1/messages`)).toBe(false);
    expect(
      isDirectDelivery(
        `${BASE}/v1/internal/managed-gateway/outbound-send/?route_id=r1`,
      ),
    ).toBe(false);
    // `phone` is a canonical channel with no direct-delivery transport, so it
    // stands in for the never-registered case discord used to cover.
    expect(isDirectDelivery(`${BASE}/deliver/phone`)).toBe(false);
    expect(getTransportForCallback(`${BASE}/deliver/phone`)).toBeUndefined();
  });
});

describe("Slack sub-operation selection", () => {
  test("text routes to sendSlackReply, threading the callback URL's threadTs", async () => {
    await deliverDirect(
      `${BASE}/deliver/slack?threadTs=1700.5`,
      payload({ text: "hi" }),
    );
    expect(sent("chat.postMessage")).toHaveLength(1);
    expect(requests[0].body).toMatchObject({ thread_ts: "1700.5" });
    expect(sent("reactions.")).toHaveLength(0);
  });

  test("threads a base-less callback URL's threadTs", async () => {
    await deliverDirect(
      `/deliver/slack?threadTs=1700.9`,
      payload({ text: "hi" }),
    );
    expect(sent("chat.postMessage")).toHaveLength(1);
    expect(requests[0].body).toMatchObject({ thread_ts: "1700.9" });
  });

  test("editChannelMessage updates in place instead of posting", async () => {
    await editChannelMessage(`${BASE}/deliver/slack`, {
      chatId: "C1",
      messageId: "1700.5",
      text: "revised",
    });

    expect(sent("chat.update")).toHaveLength(1);
    // The distinction the split exists for: an edit never reaches the post
    // path, so a failed edit cannot become a second visible message.
    expect(sent("chat.postMessage")).toHaveLength(0);
  });

  test("setChannelActivity reaches Slack without touching the text path", async () => {
    await setChannelActivity(`${BASE}/deliver/slack`, {
      chatId: "C1",
      phase: "thinking",
    });

    expect(sent("agents.sessions.setStatus")).toHaveLength(1);
    expect(sent("chat.postMessage")).toHaveLength(0);
  });

  test("a channel with no activity indicator resolves quietly", async () => {
    const result = await setChannelActivity(`${BASE}/deliver/whatsapp`, {
      chatId: "123",
      phase: "thinking",
    });

    expect(result).toEqual({ ok: true });
    expect(sent("chat.postMessage")).toHaveLength(0);
  });

  test("sendChannelStreamOp reaches Slack without touching the text path", async () => {
    const result = await sendChannelStreamOp(
      `${BASE}/deliver/slack?threadTs=1700.5`,
      "C1",
      {
        action: "start",
        anchorMessageId: "1700.5",
        text: "hi",
        appended: "hi",
      },
    );
    expect(sent("startStream")).toHaveLength(1);
    expect(requests[0].body).toMatchObject({
      channel: "C1",
      thread_ts: "1700.5",
    });
    expect(sent("chat.postMessage")).toHaveLength(0);
    expect(result).toEqual({ ok: true, ts: "stream-ts" });
  });
});

describe("react dispatch", () => {
  test("sendChannelReaction routes to the Slack reaction sender", async () => {
    const result = await sendChannelReaction("slack", {
      chatId: "C1",
      messageId: "123.456",
      emoji: "thumbsup",
      action: "add",
    });
    expect(result.ok).toBe(true);
    expect(sent("reactions.add")[0].body).toMatchObject({
      channel: "C1",
      name: "thumbsup",
      timestamp: "123.456",
    });
  });

  test("supportsChannelReaction follows the transport declaration", () => {
    expect(supportsChannelReaction("slack")).toBe(true);
    expect(supportsChannelReaction("telegram")).toBe(true);
    expect(supportsChannelReaction("discord")).toBe(true);
    expect(supportsChannelReaction("whatsapp")).toBe(false);
    expect(supportsChannelReaction("some-plugin-channel")).toBe(false);
    expect(supportsChannelReaction(undefined)).toBe(false);
  });

  test("sendChannelReaction routes to the Telegram reaction sender", async () => {
    const result = await sendChannelReaction("telegram", {
      chatId: "12345",
      messageId: "678",
      emoji: "👍",
      action: "add",
    });
    expect(result.ok).toBe(true);
    expect(sent("setMessageReaction")[0].body).toMatchObject({
      message_id: 678,
      reaction: [{ type: "emoji", emoji: "👍" }],
    });
  });

  test("a Discord thread reaction addresses the thread channel, not the parent", async () => {
    await sendChannelReaction("discord", {
      chatId: "PARENT",
      threadId: "THREAD",
      messageId: "M1",
      emoji: "👍",
      action: "add",
    });
    expect(sent("/channels/THREAD/messages/M1/reactions/", "PUT")).toHaveLength(
      1,
    );
  });

  test("Slack ignores the thread coordinate: chatId plus ts addresses the message", async () => {
    await sendChannelReaction("slack", {
      chatId: "C1",
      threadId: "1716000000.000001",
      messageId: "1716000000.000002",
      emoji: "thumbsup",
      action: "add",
    });
    expect(sent("reactions.add")[0].body).toMatchObject({
      channel: "C1",
      name: "thumbsup",
      timestamp: "1716000000.000002",
    });
  });

  test("sendChannelReaction routes to the Discord reaction sender", async () => {
    const result = await sendChannelReaction("discord", {
      chatId: "C9",
      messageId: "M9",
      emoji: "<:vex:12345>",
      action: "remove",
    });
    expect(result.ok).toBe(true);
    expect(sent("/channels/C9/messages/M9/reactions/", "DELETE")).toHaveLength(
      1,
    );
  });

  test("a channel without react resolves to nothing and sends nothing", async () => {
    const result = await sendChannelReaction("whatsapp", {
      chatId: "W1",
      messageId: "m1",
      emoji: "thumbsup",
      action: "add",
    });
    expect(result).toEqual({ ok: true });
    expect(sent("/test-id/messages")).toHaveLength(0);
  });
});

describe("capability gating across channels", () => {
  test("Slack renders a muted edit as its own context block", async () => {
    await editChannelMessage(`${BASE}/deliver/slack`, {
      chatId: "C1",
      messageId: "1700.5",
      text: "This approval request has been resolved.",
      emphasis: "muted",
    });

    // The producer asked for a settled message and named no markup. Slack
    // decides that means a context block.
    const options = sent("chat.update")[0].body;
    expect(
      z.looseObject({ blocks: z.array(z.unknown()).optional() }).parse(options)
        .blocks,
    ).toEqual([
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: "This approval request has been resolved.",
          },
        ],
      },
    ]);
  });

  test("an edit with no emphasis carries no channel markup", async () => {
    await editChannelMessage(`${BASE}/deliver/slack`, {
      chatId: "C1",
      messageId: "1700.5",
      text: "revised",
    });

    const options = sent("chat.update")[0].body;
    expect(
      z.looseObject({ blocks: z.array(z.unknown()).optional() }).parse(options)
        .blocks,
    ).toBeUndefined();
  });

  test("editChannelMessage now reaches Telegram, not only Slack", async () => {
    // The capability gate is what let Telegram gain this: no caller changed,
    // the transport grew the method.
    await editChannelMessage(`${BASE}/deliver/telegram`, {
      chatId: "123",
      messageId: "456",
      text: "revised",
    });

    expect(sent("editMessageText")).toHaveLength(1);
    expect(sent("sendMessage")).toHaveLength(0);
  });

  test("a channel that cannot revise a sent message resolves quietly", async () => {
    // WhatsApp has no `edit`. A channel without the method is not a failed
    // delivery: nothing is attempted, nothing throws, and no fresh message is
    // posted in place of the revision.
    expect(
      await editChannelMessage(`${BASE}/deliver/whatsapp`, {
        chatId: "C1",
        messageId: "1",
        text: "revised",
      }),
    ).toEqual({ ok: true });
    expect(sent("/test-id/messages")).toHaveLength(0);
  });

  test("Discord edits in place instead of posting", async () => {
    await editChannelMessage(`${BASE}/deliver/discord`, {
      chatId: "C1",
      messageId: "M9",
      text: "revised",
    });

    expect(sent("/messages/M9", "PATCH")).toHaveLength(1);
    // Same distinction the Slack case asserts: an edit never reaches the post
    // path, so a failed edit cannot become a second visible message.
    expect(sent("/messages", "POST")).toHaveLength(0);
  });

  test("Discord renders a muted edit as subtext", async () => {
    await editChannelMessage(`${BASE}/deliver/discord`, {
      chatId: "C1",
      messageId: "M9",
      text: "This approval request has been resolved.",
      emphasis: "muted",
    });

    // `muted` is surface-agnostic and each channel picks its own token. Slack
    // uses a context block; Discord's nearest equivalent is subtext, which it
    // renders at the size and colour of a dismiss line.
    expect(requests[0].body).toMatchObject({
      content: "-# This approval request has been resolved.",
    });
  });

  test("the activity capability is read from the transport, not the channel name", () => {
    // The gate in background-dispatch asks this rather than testing
    // `sourceChannel === "slack"`, so a channel that implements the method
    // starts showing an indicator without a caller being changed. All three
    // answer the same question now, which is the point of the single method:
    // Slack holds its indicator and the other two re-assert theirs, and a
    // caller cannot tell the difference.
    expect(supportsChannelActivity(`${BASE}/deliver/slack`)).toBe(true);
    expect(supportsChannelActivity(`${BASE}/deliver/telegram`)).toBe(true);
    expect(supportsChannelActivity(`${BASE}/deliver/discord`)).toBe(true);
    expect(supportsChannelActivity(`${BASE}/deliver/whatsapp`)).toBe(false);
  });

  test("setChannelActivity reaches Telegram's typing indicator", async () => {
    await setChannelActivity(`${BASE}/deliver/telegram`, {
      chatId: "123",
      phase: "thinking",
    });

    expect(sent("sendChatAction")).toHaveLength(1);
  });

  test("WhatsApp text routes to sendWhatsAppReply", async () => {
    await deliverDirect(`${BASE}/deliver/whatsapp`, payload({ text: "hi" }));
    expect(sent("/test-id/messages")).toHaveLength(1);
  });

  test("Discord text routes to sendDiscordReply, targeting the channel", async () => {
    await deliverDirect(`${BASE}/deliver/discord`, payload({ text: "hi" }));
    expect(sent("/messages", "POST")).toHaveLength(1);
    expect(requests[0].url).toContain("/channels/C1/messages");
    expect(requests[0].body).toMatchObject({ content: "hi" });
  });

  test("Discord threads a reply to the thread id, not the parent channel", async () => {
    await deliverDirect(
      `${BASE}/deliver/discord?threadId=T9`,
      payload({ text: "hi" }),
    );
    expect(sent("/messages", "POST")).toHaveLength(1);
    // A Discord thread is itself a channel: the reply must post to the thread
    // snowflake, never to the parent channel the payload's chatId carries.
    expect(requests[0].url).toContain("/channels/T9/messages");
  });

  test("setChannelActivity reaches Discord's typing indicator", async () => {
    await setChannelActivity(`${BASE}/deliver/discord`, {
      chatId: "999",
      phase: "thinking",
    });

    expect(sent("/typing")).toHaveLength(1);
  });

  test("a channel that cannot stream resolves quietly, and posts nothing", async () => {
    const result = await sendChannelStreamOp(`${BASE}/deliver/discord`, "999", {
      action: "start",
      anchorMessageId: "1700.5",
      text: "hi",
      appended: "hi",
    });

    expect(result).toEqual({ ok: true });
    expect(sent("/messages", "POST")).toHaveLength(0);
  });
});

describe("acknowledged provider posts", () => {
  // Every text post a delivery creates comes back in `messageIds`, in send
  // order, so a recorder can name each one. `ts` keeps its meaning where a
  // channel had one; it is not widened to stand in for the list.
  test("Slack acknowledges its single text post as ts and as the one id", async () => {
    const result = await deliverDirect(
      `${BASE}/deliver/slack`,
      payload({ text: "hi" }),
    );
    expect(result).toEqual({
      ok: true,
      ts: "slack-ts",
      messageIds: ["slack-ts"],
    });
  });

  test("Telegram acknowledges every chunk of a plain send", async () => {
    const result = await deliverDirect(
      `${BASE}/deliver/telegram`,
      payload({ text: "a".repeat(4500) }),
    );
    expect(result).toEqual({ ok: true, messageIds: ["1", "2"] });
  });

  test("Telegram acknowledges a rich send's message", async () => {
    const result = await deliverDirect(
      `${BASE}/deliver/telegram`,
      payload({ text: "hi", renderRichly: true }),
    );
    expect(result).toEqual({ ok: true, messageIds: ["1"] });
  });

  test("Discord acknowledges every chunk, with the last one as ts", async () => {
    const result = await deliverDirect(
      `${BASE}/deliver/discord`,
      payload({ text: "a".repeat(2100) }),
    );
    expect(result).toEqual({
      ok: true,
      ts: "2",
      messageIds: ["1", "2"],
    });
  });

  test("WhatsApp acknowledges every message the text became", async () => {
    const result = await deliverDirect(
      `${BASE}/deliver/whatsapp`,
      payload({ text: "a".repeat(4500) }),
    );
    expect(result).toEqual({ ok: true, messageIds: ["wamid.1", "wamid.2"] });
  });

  test("a delivery with no text acknowledges no post", async () => {
    files.storeHolds({ "att-1": Buffer.from("a") });
    const attachments = [
      {
        id: "att-1",
        filename: "a.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
        kind: "file",
      },
    ];
    const result = await deliverDirect(
      `${BASE}/deliver/telegram`,
      payload({ attachments }),
    );
    expect(result).toEqual({ ok: true, messageIds: [] });
    expect(sent("sendMessage")).toHaveLength(0);
    expect(sent("sendDocument")).toHaveLength(1);
  });
});

describe("attachment-only delivery failure", () => {
  const attachments = [
    {
      id: "att-1",
      filename: "a.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      kind: "file",
    },
    {
      id: "att-2",
      filename: "b.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      kind: "file",
    },
  ];
  for (const channel of ["telegram", "whatsapp"]) {
    test(`${channel} fails with 502 when every attachment fails and there is no text`, async () => {
      const delivery = deliverDirect(
        `${BASE}/deliver/${channel}`,
        payload({ attachments }),
      );

      await expect(delivery).rejects.toBeInstanceOf(ChannelDeliveryError);
      await expect(delivery).rejects.toMatchObject({ statusCode: 502 });
    });

    test(`${channel} succeeds when every attachment fails but the text went out`, async () => {
      const result = await deliverDirect(
        `${BASE}/deliver/${channel}`,
        payload({ text: "hi", attachments }),
      );

      expect(result.ok).toBe(true);
    });
  }
});

describe("unsupported callback", () => {
  test("throws when no transport owns the callback", async () => {
    await expect(
      deliverDirect(`${BASE}/deliver/phone`, payload({ text: "hi" })),
    ).rejects.toThrow(/unsupported callback/);
  });
});
