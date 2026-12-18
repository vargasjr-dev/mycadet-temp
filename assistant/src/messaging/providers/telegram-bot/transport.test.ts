import { expect, test } from "bun:test";

import { telegramTransport } from "./transport.js";

test("telegram: a chat with a topic; binds on send", () => {
  expect(
    telegramTransport.addressFor!({
      kind: "chat",
      chatId: "123",
      threadId: "42",
    }),
  ).toEqual({
    ctx: {
      callbackUrl: "/deliver/telegram?threadId=42",
      params: { threadId: "42" },
    },
    chatId: "123",
    threadId: "42",
  });
  expect(telegramTransport.bindsChatOnProactiveSend).toBe(true);
});
