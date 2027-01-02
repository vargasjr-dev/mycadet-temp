import { beforeEach, expect, mock, test } from "bun:test";
import "../__tests__/test-preload.js";

const request = mock(async (_url: string, _options: RequestInit) =>
  Response.json({ ok: true }),
);
mock.module("../fetch.js", () => ({ fetchImpl: request }));
const { sendSlackReply, sendDiscordReply } =
  await import("./intercept-reply.js");

beforeEach(() => {
  request.mockClear();
});

test("Slack sends to the original thread and checks the Slack acknowledgement", async () => {
  request.mockResolvedValueOnce(Response.json({ ok: false }));
  await expect(
    sendSlackReply("test", "C1", "123.456", "Verified"),
  ).rejects.toThrow("Slack refused");
  expect(request.mock.calls).toHaveLength(1);
  expect(request.mock.calls[0]?.[1].body).toBe(
    JSON.stringify({ channel: "C1", text: "Verified", thread_ts: "123.456" }),
  );
});

test("Discord sends plain text without mentions and honors rate limits", async () => {
  request.mockResolvedValueOnce(
    new Response(null, { status: 429, headers: { "Retry-After": "0.001" } }),
  );
  await sendDiscordReply("test", "123", "Verified");
  expect(request.mock.calls).toHaveLength(2);
  expect(request.mock.calls[1]?.[0]).toBe(
    "https://discord.com/api/v10/channels/123/messages",
  );
  expect(request.mock.calls[1]?.[1].body).toBe(
    JSON.stringify({ content: "Verified", allowed_mentions: { parse: [] } }),
  );
});
