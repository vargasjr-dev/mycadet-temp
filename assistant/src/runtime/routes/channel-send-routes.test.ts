import { beforeEach, describe, expect, test } from "bun:test";

import { useChannelDeliveries } from "../../__tests__/helpers/channel-deliveries.js";
import { useWorkspaceDatabase } from "../../__tests__/helpers/workspace-database.js";
useWorkspaceDatabase();
const sendCalls: unknown[] = [];
let ok = true;
useChannelDeliveries(async (url, payload) => {
  sendCalls.push({ url, payload });
  return { ok, messageIds: ok ? ["1700000000.000100"] : [] };
});
const { ROUTES } = await import("./channel-send-routes.js");
const { BadGatewayError, BadRequestError } = await import("./errors.js");

const route = ROUTES.find((r) => r.operationId === "channels_send_post")!;

beforeEach(() => {
  sendCalls.length = 0;
  ok = true;
});

describe("POST channels/send", () => {
  test("is registered as a chat write for actor principals", () => {
    expect(route).toBeDefined();
    expect(route.endpoint).toBe("channels/send");
    expect(route.method).toBe("POST");
    expect(route.policy?.requiredScopes).toEqual(["chat.write"]);
  });

  test("hands a valid body to the send function and returns its result", async () => {
    const body = {
      channel: "slack",
      target: { kind: "chat", chatId: "C123", threadId: "1690000000.000001" },
      text: "hello",
      renderRichly: true,
    };
    const result = await route.handler({ body });
    expect(sendCalls).toMatchObject([
      {
        payload: { chatId: "C123", text: "hello", renderRichly: true },
        url: expect.stringContaining("threadTs=1690000000.000001"),
      },
    ]);
    expect(result).toMatchObject({
      channel: "slack",
      messageIds: ["1700000000.000100"],
      recordedIn: expect.any(String),
    });
  });

  test("names no sending turn, so a caller cannot claim a send was its own chat's", async () => {
    const result = await route.handler({
      body: {
        channel: "slack",
        target: { kind: "chat", chatId: "C123" },
        text: "hello",
        sender: {
          conversationId: "conv-A",
          executionChannel: "slack",
          requesterChatId: "C123",
        },
      },
    });
    expect(sendCalls).toHaveLength(1);
    expect(result).toMatchObject({ recordedIn: expect.any(String) });
  });

  test("rejects a malformed body before calling the send function", async () => {
    await expect(
      route.handler({
        body: { channel: "slack", target: { kind: "chat" }, text: "" },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
    await expect(
      route.handler({
        body: {
          channel: "not-a-channel",
          target: { kind: "chat", chatId: "C1" },
          text: "hi",
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(sendCalls).toEqual([]);
  });

  test("maps the send function's refusals onto route errors", async () => {
    ok = false;
    await expect(
      route.handler({
        body: {
          channel: "email",
          target: { kind: "chat", chatId: "x" },
          text: "hi",
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);

    ok = false;
    await expect(
      route.handler({
        body: {
          channel: "slack",
          target: { kind: "chat", chatId: "C1" },
          text: "hi",
        },
      }),
    ).rejects.toBeInstanceOf(BadGatewayError);
  });
});
