import { beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { useMemorySecureKeyMap } from "../__tests__/helpers/secure-keys.js";
import { seedSlackOAuth } from "../__tests__/helpers/slack-oauth.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import { removeManualTokenConnection } from "../oauth/manual-token-connection.js";
import { startOAuthProviders } from "../oauth/start.js";
import { slackProvider } from "./providers/slack/adapter.js";
import { getConnectedProviders } from "./registry.js";

useWorkspaceDatabase();
beforeAll(() => {
  startOAuthProviders();
});
const secureKeys = useMemorySecureKeyMap();
describe("Slack messaging token resolution", () => {
  beforeEach(() => {
    secureKeys.clear();
    removeManualTokenConnection("slack");
  });

  // ── slackProvider.isConnected() ─────────────────────────────────────────

  describe("slackProvider.isConnected()", () => {
    test("returns true even if slack_channel connection row is missing (backfill failure resilience)", async () => {
      // Bot token exists but no connection row — isConnected should still return true
      secureKeys.set("credential/slack_channel/bot_token", "xoxb-bot-token");

      expect(await slackProvider.isConnected!()).toBe(true);
    });

    test("returns true when only slack has active OAuth connection (backwards compat)", async () => {
      await seedSlackOAuth("team", "xoxp-key");

      expect(await slackProvider.isConnected!()).toBe(true);
    });

    test("returns false when neither credential path exists", async () => {
      expect(await slackProvider.isConnected!()).toBe(false);
    });
  });

  // ── slackProvider.resolveConnection() ───────────────────────────────────

  describe("slackProvider.resolveConnection()", () => {
    test("returns undefined even without a slack_channel connection row (token-only resilience)", async () => {
      secureKeys.set("credential/slack_channel/bot_token", "xoxb-token-only");
      // No connection row — resolveConnection should still return undefined (token cached internally)

      const result = await slackProvider.resolveConnection!();
      expect(result).toBeUndefined();
    });

    test("returns OAuthConnection when only OAuth slack credentials exist (backwards compat)", async () => {
      const id = await seedSlackOAuth("team", "xoxp-oauth-token");
      expect(await slackProvider.resolveConnection!()).toMatchObject({
        id,
        provider: "slack",
      });
    });

    test("throws when no credentials exist at all (no Socket Mode, no OAuth)", async () => {
      await expect(slackProvider.resolveConnection!()).rejects.toThrow(
        "No OAuth connection found",
      );
    });
  });

  // ── getConnectedProviders() ─────────────────────────────────────────────

  describe("getConnectedProviders()", () => {
    test("includes Slack when connected via Socket Mode (slack_channel)", async () => {
      secureKeys.set("credential/slack_channel/bot_token", "xoxb-token");

      const connected = await getConnectedProviders();
      const ids = connected.map((p) => p.id);
      expect(ids).toContain("slack");
    });

    test("excludes Slack when no bot token exists", async () => {
      const connected = await getConnectedProviders();
      const ids = connected.map((p) => p.id);
      expect(ids).not.toContain("slack");
    });
  });
});
