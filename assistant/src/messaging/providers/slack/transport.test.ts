import { expect, test } from "bun:test";

import { channelForCallback } from "../callback-routing.js";
import { slackTransport } from "./transport.js";

test("slack: a chat, optionally under a thread", () => {
  const room = slackTransport.addressFor!({ kind: "chat", chatId: "C123" });
  expect(room).toEqual({
    ctx: { callbackUrl: "/deliver/slack", params: {} },
    chatId: "C123",
  });
  const thread = slackTransport.addressFor!({
    kind: "chat",
    chatId: "C123",
    threadId: "1690000000.000001",
  });
  expect(thread).toEqual({
    ctx: {
      callbackUrl: "/deliver/slack?threadTs=1690000000.000001",
      params: { threadTs: "1690000000.000001" },
    },
    chatId: "C123",
    threadId: "1690000000.000001",
  });
  expect(channelForCallback(thread!.ctx.callbackUrl)).toBe("slack");
});
