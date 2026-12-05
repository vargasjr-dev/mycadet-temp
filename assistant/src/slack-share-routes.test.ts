import { beforeEach, describe, expect, mock, test } from "bun:test";

import { useMemorySecureKeyMap } from "./__tests__/helpers/secure-keys.js";
import { seedApp } from "./__tests__/helpers/seed-app.js";
import {
  BadRequestError,
  NotFoundError,
  ServiceUnavailableError,
} from "./runtime/routes/errors.js";

// ---------------------------------------------------------------------------
// Mocks — must be declared before any imports that pull in mocked modules
// ---------------------------------------------------------------------------
//
// This file covers the share HANDLER's contract: token-not-configured, input
// validation, app lookup, and the success response shape. Which Slack identity
// the post authenticates as (always the bot) is proven end-to-end at the wire
// level in the routes' token-routing.test.ts, so it is deliberately not
// re-asserted here.

const secureKeyValues = useMemorySecureKeyMap();
let connectionByProvider: Record<string, unknown> = {};
mock.module("./oauth/oauth-store.js", () => ({
  getConnectionByProvider: (key: string) =>
    connectionByProvider[key] ?? undefined,
}));

// The route resolves auth via messaging/providers/slack/auth.ts, which imports
// the OAuth connection resolver; stub it so the import graph loads (Socket Mode
// never reaches it).
mock.module("./oauth/connection-resolver.js", () => ({
  resolveOAuthConnection: async () => {
    throw new Error("No OAuth connection (Socket Mode test)");
  },
}));

let postMessageResult: unknown = {
  ok: true,
  ts: "1234567890.123456",
  channel: "C123",
  message: { ts: "1234567890.123456", text: "", type: "message" },
};

mock.module("./messaging/providers/slack/client.js", () => ({
  postMessage: async (
    _token: unknown,
    _channel: string,
    _text: string,
    _opts?: unknown,
  ) => postMessageResult,
}));

// ---------------------------------------------------------------------------
// Import under test (after mocks)
// ---------------------------------------------------------------------------

const { handleShareToSlackChannel } =
  await import("./runtime/routes/integrations/slack/share.js");

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  secureKeyValues.clear();
  connectionByProvider = {};
  postMessageResult = {
    ok: true,
    ts: "1234567890.123456",
    channel: "C123",
    message: { ts: "1234567890.123456", text: "", type: "message" },
  };
});

describe("handleShareToSlackChannel", () => {
  test("throws ServiceUnavailableError when no token is configured", async () => {
    expect(
      handleShareToSlackChannel({
        body: { appId: "app1", channelId: "C1" },
      }),
    ).rejects.toThrow(ServiceUnavailableError);
  });

  test("throws BadRequestError when missing required fields", async () => {
    secureKeyValues.set("credential/slack_channel/bot_token", "xoxb-test");
    expect(
      handleShareToSlackChannel({ body: { appId: "app1" } }),
    ).rejects.toThrow(BadRequestError);
  });

  test("throws NotFoundError when app not found", async () => {
    secureKeyValues.set("credential/slack_channel/bot_token", "xoxb-test");
    expect(
      handleShareToSlackChannel({
        body: { appId: "missing-app", channelId: "C1" },
      }),
    ).rejects.toThrow(NotFoundError);
  });

  test("posts message and returns success", async () => {
    secureKeyValues.set("credential/slack_channel/bot_token", "xoxb-test");
    seedApp({ id: "app1", name: "My App", description: "A great app" });

    const result: { ok: boolean; ts: string; channel: string } =
      await handleShareToSlackChannel({
        body: { appId: "app1", channelId: "C123", message: "Check this out!" },
      });

    expect(result.ok).toBe(true);
    expect(result.ts).toBe("1234567890.123456");
    expect(result.channel).toBe("C123");
  });
});
