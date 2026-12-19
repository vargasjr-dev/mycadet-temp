import { beforeAll, describe, expect, test } from "bun:test";

import { seedApp } from "../../../../__tests__/helpers/seed-app.js";
import { ServiceUnavailableError } from "../../errors.js";
import {
  BOT_TOKEN,
  useSlackTokenFixture,
} from "./__tests__/slack-token-fixture.js";
import { handleShareToSlackChannel } from "./share.js";
describe("Slack share token routing", () => {
  const { captured, storeTokens } = useSlackTokenFixture();
  beforeAll(() => {
    seedApp({ id: "app-1", name: "Test App", description: "desc" });
  });

  test("POST /v1/slack/share: posts with the bot token even when a user_token is stored", async () => {
    storeTokens();

    const result: { ok: boolean } = await handleShareToSlackChannel({
      body: { appId: "app-1", channelId: "C123" },
    });
    expect(result.ok).toBe(true);

    // Security guard: shares must come from the neutral app identity, never the
    // installer's user_token — the daemon can't verify the caller is the owner.
    const postCall = captured.find((c) => c.url.includes("/chat.postMessage"));
    expect(postCall).toBeDefined();
    expect(postCall!.authorization).toBe(`Bearer ${BOT_TOKEN}`);
  });

  test("rejects a request without a token", async () => {
    await expect(
      handleShareToSlackChannel({
        body: { appId: "app-1", channelId: "C123" },
      }),
    ).rejects.toThrow(ServiceUnavailableError);
  });
});
