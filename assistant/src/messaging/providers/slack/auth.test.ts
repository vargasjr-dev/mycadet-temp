import { beforeEach, describe, expect, test } from "bun:test";

import { useMemorySecureKeyMap } from "../../../__tests__/helpers/secure-keys.js";
import { seedSlackOAuth } from "../../../__tests__/helpers/slack-oauth.js";
import {
  ensureManualTokenConnection,
  removeManualTokenConnection,
} from "../../../oauth/manual-token-connection.js";
import { startOAuthProviders } from "../../../oauth/start.js";
import { initializeDb } from "../../../persistence/db-init.js";

await initializeDb();
startOAuthProviders();

const secureKeys = useMemorySecureKeyMap();
const { resolveSlackAuth } = await import("./auth.js");

const BOT_KEY = "credential/slack_channel/bot_token";
const USER_KEY = "credential/slack_channel/user_token";

beforeEach(() => {
  secureKeys.clear();
  removeManualTokenConnection("slack");
});

describe("resolveSlackAuth", () => {
  test("bot intent returns the bot token even when a user token is stored", async () => {
    secureKeys.set(BOT_KEY, "xoxb-bot");
    secureKeys.set(USER_KEY, "xoxp-user");
    expect(await resolveSlackAuth("bot")).toBe("xoxb-bot");
  });

  test("user intent prefers the user token when stored", async () => {
    secureKeys.set(BOT_KEY, "xoxb-bot");
    secureKeys.set(USER_KEY, "xoxp-user");
    expect(await resolveSlackAuth("user")).toBe("xoxp-user");
  });

  test("user intent falls back to the bot token without a user token", async () => {
    secureKeys.set(BOT_KEY, "xoxb-bot");
    expect(await resolveSlackAuth("user")).toBe("xoxb-bot");
  });

  test("user intent takes the OAuth connection over the bot token", async () => {
    // Both are the installer's own token. Degrading to the bot here would
    // drop `search.messages`, which a bot token cannot call, while a usable
    // user token sat in the connection.
    secureKeys.set(BOT_KEY, "xoxb-bot");
    const id = await seedSlackOAuth("team", "xoxp-oauth");

    expect(await resolveSlackAuth("user")).toMatchObject({
      id,
      provider: "slack",
    });
  });

  test("the pasted user token still wins over an OAuth connection", async () => {
    secureKeys.set(BOT_KEY, "xoxb-bot");
    secureKeys.set(USER_KEY, "xoxp-user");
    await seedSlackOAuth("team", "xoxp-oauth");

    expect(await resolveSlackAuth("user")).toBe("xoxp-user");
  });

  test("an unresolvable OAuth connection degrades to the bot token", async () => {
    // A revoked or unrefreshable connection must not take messaging down: the
    // bot token still serves every read it can.
    secureKeys.set(BOT_KEY, "xoxb-bot");
    await ensureManualTokenConnection("slack");

    expect(await resolveSlackAuth("user")).toBe("xoxb-bot");
  });

  test("resolves the refreshing OAuth connection for legacy installs", async () => {
    const id = await seedSlackOAuth("team", "xoxb-oauth");
    expect(await resolveSlackAuth("bot")).toMatchObject({
      id,
      provider: "slack",
    });
  });

  test("returns undefined (without resolving) when no Slack credentials exist", async () => {
    expect(await resolveSlackAuth("user")).toBeUndefined();
  });
});
