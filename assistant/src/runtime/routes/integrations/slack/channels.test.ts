import { describe, expect, test } from "bun:test";

import { ServiceUnavailableError } from "../../errors.js";
import {
  BOT_TOKEN,
  useSlackTokenFixture,
} from "./__tests__/slack-token-fixture.js";
import { handleListSlackChannels } from "./channels.js";
describe("Slack channel token routing", () => {
  const { captured, storeTokens } = useSlackTokenFixture();
  test("GET /v1/slack/channels: bot-only install reads with the bot token", async () => {
    storeTokens(false);
    const result: { channels: unknown[] } = await handleListSlackChannels();
    expect(result).toHaveProperty("channels");

    const listCall = captured.find((c) =>
      c.url.includes("/conversations.list"),
    );
    expect(listCall).toBeDefined();
    expect(listCall!.authorization).toBe(`Bearer ${BOT_TOKEN}`);
  });

  test("GET /v1/slack/channels: a stored user_token is NOT used — reads stay on the bot token", async () => {
    storeTokens();

    const result: { channels: unknown[] } = await handleListSlackChannels();
    expect(result).toHaveProperty("channels");

    // Security guard: this edge-reachable route must not read as the installer.
    const listCall = captured.find((c) =>
      c.url.includes("/conversations.list"),
    );
    expect(listCall).toBeDefined();
    expect(listCall!.authorization).toBe(`Bearer ${BOT_TOKEN}`);
  });

  test("rejects a request without a token", async () => {
    await expect(handleListSlackChannels()).rejects.toThrow(
      ServiceUnavailableError,
    );
  });
});
