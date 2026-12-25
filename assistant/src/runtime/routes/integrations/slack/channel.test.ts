import { beforeEach, describe, expect, test } from "bun:test";

import { useCredentialRecords } from "../../../../__tests__/helpers/credential-records.js";
import { useOAuthConnections } from "../../../../__tests__/helpers/oauth-connections.js";
import { mockHttp } from "../../../../__tests__/requests-mock.js";
import { credentialKey } from "../../../../security/credential-key.js";
const { keys, seedProvider } = useOAuthConnections();
useCredentialRecords();
beforeEach(() => {
  seedProvider("slack_channel");
  mockHttp().on("slack.com/api/auth.test", () => ({
    ok: true,
    team_id: "T123",
    team: "Test",
    user_id: "U1",
    user: "test",
  }));
});
import { BadRequestError } from "../../errors.js";
const { handleSetSlackChannelConfig } = await import("./channel.js");

describe("POST /v1/integrations/slack/channel/config", () => {
  test("stores a user token without bot or app tokens", async () => {
    const result = await handleSetSlackChannelConfig({
      body: { userToken: "xoxp-test-user-token" },
    });
    expect(result).toHaveProperty("success", true);

    expect(keys[credentialKey("slack_channel", "bot_token")]).toBeUndefined();
    expect(keys[credentialKey("slack_channel", "app_token")]).toBeUndefined();
    expect(keys[credentialKey("slack_channel", "user_token")]).toBe(
      "xoxp-test-user-token",
    );
  });

  test("forwards all three tokens when present in body", async () => {
    const result = await handleSetSlackChannelConfig({
      body: {
        botToken: "xoxb-bot",
        appToken: "xapp-app",
        userToken: "xoxp-user",
      },
    });
    expect(result).toHaveProperty("success", true);

    expect(keys[credentialKey("slack_channel", "bot_token")]).toBe("xoxb-bot");
    expect(keys[credentialKey("slack_channel", "app_token")]).toBe("xapp-app");
    expect(keys[credentialKey("slack_channel", "user_token")]).toBe(
      "xoxp-user",
    );
  });

  test("leaves userToken undefined when absent from body", async () => {
    const result = await handleSetSlackChannelConfig({
      body: { botToken: "xoxb-bot", appToken: "xapp-app" },
    });
    expect(result).toHaveProperty("success", true);

    expect(keys[credentialKey("slack_channel", "bot_token")]).toBe("xoxb-bot");
    expect(keys[credentialKey("slack_channel", "app_token")]).toBe("xapp-app");
    expect(keys[credentialKey("slack_channel", "user_token")]).toBeUndefined();
  });

  test("throws BadRequestError when handler reports success: false", async () => {
    await expect(
      handleSetSlackChannelConfig({ body: { userToken: "abc-123" } }),
    ).rejects.toThrow(BadRequestError);
    expect(keys[credentialKey("slack_channel", "user_token")]).toBeUndefined();
  });
});
