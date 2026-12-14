import { afterAll, describe, expect, spyOn, test } from "bun:test";

import { channelForCallback } from "./callback-routing.js";
import { acknowledgedSend } from "./send-result.js";

describe("channelForCallback", () => {
  test("resolves each direct-delivery channel from its callback URL", () => {
    expect(channelForCallback("http://gw/deliver/slack?threadTs=1")).toBe(
      "slack",
    );
    expect(channelForCallback("http://gw/deliver/telegram")).toBe("telegram");
    expect(channelForCallback("http://gw/deliver/whatsapp")).toBe("whatsapp");
    expect(channelForCallback("http://gw/deliver/discord?threadId=T1")).toBe(
      "discord",
    );
  });

  test("returns undefined for channels not delivered directly", () => {
    expect(channelForCallback("http://gw/deliver/phone")).toBeUndefined();
    expect(channelForCallback("http://gw/deliver/email")).toBeUndefined();
  });

  test("returns undefined for non-delivery paths", () => {
    expect(channelForCallback("http://gw/v1/messages")).toBeUndefined();
    expect(
      channelForCallback(
        "http://gw/v1/internal/managed-gateway/outbound-send/?route_id=r1",
      ),
    ).toBeUndefined();
  });

  test("returns undefined for unparseable input", () => {
    expect(channelForCallback("not-a-url")).toBeUndefined();
  });

  test("resolves base-less callback paths", () => {
    expect(channelForCallback("/deliver/slack?threadTs=1")).toBe("slack");
  });

  test("resolves relative guardian-style /deliver/<channel> callbacks", () => {
    // resolveDeliverCallbackUrlForChannel() emits these relative URLs for
    // off-channel guardian approvals/denials and timer-driven expiry notices;
    // they must route as direct delivery, not fall through to the HTTP proxy.
    expect(channelForCallback("/deliver/slack")).toBe("slack");
    expect(channelForCallback("/deliver/telegram")).toBe("telegram");
    expect(channelForCallback("/deliver/whatsapp")).toBe("whatsapp");
    expect(channelForCallback("/deliver/discord")).toBe("discord");
  });
});

const sent: Array<{ channelId: string; text: string }> = [];
const discord = await import("./discord/send.js");
const send = spyOn(discord, "sendDiscordReply").mockImplementation(
  async (target, text) => {
    sent.push({ channelId: target.channelId, text });
    return acknowledgedSend(["1401234567890123456"]);
  },
);
afterAll(() => send.mockRestore());
const { deliverDirect, getTransportForCallback, isDirectDelivery } =
  await import("./index.js");

type ChannelReplyPayload = Parameters<typeof deliverDirect>[1];

const DISCORD_CALLBACK = "https://gateway.example/deliver/discord";

describe("a Discord reply reaches the Discord transport", () => {
  test("the callback resolves to discord, absolute and relative", () => {
    expect(channelForCallback(DISCORD_CALLBACK)).toBe("discord");
    // Off-channel guardian flows emit a base-less callback.
    expect(channelForCallback("/deliver/discord")).toBe("discord");
    expect(channelForCallback("/deliver/discord?x=1")).toBe("discord");
  });

  test("the resolved transport is the one that can send", () => {
    expect(isDirectDelivery(DISCORD_CALLBACK)).toBe(true);
    const transport = getTransportForCallback(DISCORD_CALLBACK);
    expect(transport).toBeDefined();
    expect(typeof transport?.deliver).toBe("function");
  });

  test("a reply is delivered to the chat id it was addressed to", async () => {
    sent.length = 0;
    const payload: ChannelReplyPayload = {
      chatId: "1409876543210987654",
      text: "hello from the assistant",
    };
    await deliverDirect(DISCORD_CALLBACK, payload);

    expect(sent).toHaveLength(1);
    // `POST /channels/{id}/messages` addresses a channel and nothing more, so
    // the chat id is the channel the reply lands in.
    expect(sent[0]?.channelId).toBe("1409876543210987654");
    expect(sent[0]?.text).toContain("hello from the assistant");
  });

  test("a threaded reply lands in the thread, which is its own channel", async () => {
    sent.length = 0;
    const payload: ChannelReplyPayload = {
      chatId: "1409876543210987654",
      text: "in the thread",
    };
    await deliverDirect(
      `${DISCORD_CALLBACK}?threadId=1405555555555555555`,
      payload,
    );

    expect(sent[0]?.channelId).toBe("1405555555555555555");
  });

  test("Discord declines streaming rather than faking it", () => {
    // No primitive exists, so the transport omits the method and the caller
    // sends the finished reply. An implementation here would be a repeated
    // edit, which is the approach the clouds discourage.
    expect(getTransportForCallback(DISCORD_CALLBACK)?.streamReply).toBe(
      undefined,
    );
  });
});
