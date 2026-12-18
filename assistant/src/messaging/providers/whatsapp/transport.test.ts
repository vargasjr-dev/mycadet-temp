import { expect, test } from "bun:test";

import { whatsappTransport } from "./transport.js";

test("whatsapp: the number is the chat; no threads; binds on send", () => {
  expect(
    whatsappTransport.addressFor!({
      kind: "chat",
      chatId: "12125550100",
      threadId: "ignored",
    }),
  ).toEqual({
    ctx: { callbackUrl: "/deliver/whatsapp", params: {} },
    chatId: "12125550100",
  });
  expect(whatsappTransport.bindsChatOnProactiveSend).toBe(true);
});
