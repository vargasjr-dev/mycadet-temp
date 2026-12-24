import { beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { useMemorySecureKeyMap } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import { resolveAccessTokenKey } from "../oauth/credential-token-resolver.js";
import { createConnection, upsertApp } from "../oauth/oauth-store.js";
import { startOAuthProviders } from "../oauth/start.js";
import { getDb } from "../persistence/db-connection.js";
import { oauthConnections } from "../persistence/schema/oauth.js";
import { credentialKey } from "../security/credential-key.js";

const secureKeyValues = useMemorySecureKeyMap();

/** Seed `twilio.accountSid` into the workspace config for real. */
function seedTwilioAccountSid(accountSid: string): void {
  setConfig("twilio", { accountSid });
}

useWorkspaceDatabase();
beforeAll(() => {
  startOAuthProviders();
});
async function setOAuthConnected(provider: string) {
  const app = await upsertApp(provider, "test-client");
  const row = createConnection({
    oauthAppId: app.id,
    provider,
    grantedScopes: [],
    hasRefreshToken: false,
  });
  secureKeyValues.set(resolveAccessTokenKey(provider, row.id), "test-token");
  if (provider === "telegram") {
    secureKeyValues.set(credentialKey(provider, "bot_token"), "token");
    secureKeyValues.set(credentialKey(provider, "webhook_secret"), "secret");
  }
}

const { getIntegrationSummary, formatIntegrationSummary, hasCapability } =
  await import("./integration-status.js");

describe("integration-status", () => {
  beforeEach(() => {
    secureKeyValues.clear();
    getDb().delete(oauthConnections).run();
    // The schema default ("") reads as "not configured" on the Twilio path.
    seedTwilioAccountSid("");
  });

  describe("getIntegrationSummary", () => {
    test("returns all disconnected when no keys are set", async () => {
      const summary = await getIntegrationSummary();
      expect(summary).toEqual([
        { name: "Gmail", category: "email", connected: false },
        { name: "Slack", category: "messaging", connected: false },
        { name: "Twilio", category: "telephony", connected: false },
        { name: "Telegram", category: "messaging", connected: false },
      ]);
    });

    test("returns all connected when all keys are set", async () => {
      await setOAuthConnected("google");
      await setOAuthConnected("slack");
      seedTwilioAccountSid("sid");
      secureKeyValues.set(credentialKey("twilio", "auth_token"), "auth");
      await setOAuthConnected("telegram");

      const summary = await getIntegrationSummary();
      expect(summary.every((s: { connected: boolean }) => s.connected)).toBe(
        true,
      );
    });

    test("returns mixed status", async () => {
      seedTwilioAccountSid("sid");
      secureKeyValues.set(credentialKey("twilio", "auth_token"), "auth");
      await setOAuthConnected("telegram");

      const summary = await getIntegrationSummary();
      const connected = summary.filter(
        (s: { connected: boolean }) => s.connected,
      );
      const disconnected = summary.filter(
        (s: { connected: boolean }) => !s.connected,
      );

      expect(connected.map((s: { name: string }) => s.name)).toEqual([
        "Twilio",
        "Telegram",
      ]);
      expect(disconnected.map((s: { name: string }) => s.name)).toEqual([
        "Gmail",
        "Slack",
      ]);
    });

    test("Twilio disconnected when only account_sid is set (missing auth_token)", async () => {
      seedTwilioAccountSid("sid");

      const summary = await getIntegrationSummary();
      const twilio = summary.find((s: { name: string }) => s.name === "Twilio");
      expect(twilio?.connected).toBe(false);
    });

    test("Telegram disconnected when no connection record exists", async () => {
      const summary = await getIntegrationSummary();
      const telegram = summary.find(
        (s: { name: string }) => s.name === "Telegram",
      );
      expect(telegram?.connected).toBe(false);
    });
  });

  describe("formatIntegrationSummary", () => {
    test("shows checkmarks and crosses", async () => {
      seedTwilioAccountSid("sid");
      secureKeyValues.set(credentialKey("twilio", "auth_token"), "auth");
      await setOAuthConnected("telegram");

      const result = await formatIntegrationSummary();
      expect(result).toBe(
        "Gmail \u2717 | Slack \u2717 | Twilio \u2713 | Telegram \u2713",
      );
    });

    test("all disconnected", async () => {
      const result = await formatIntegrationSummary();
      expect(result).toBe(
        "Gmail \u2717 | Slack \u2717 | Twilio \u2717 | Telegram \u2717",
      );
    });

    test("all connected", async () => {
      await setOAuthConnected("google");
      await setOAuthConnected("slack");
      seedTwilioAccountSid("sid");
      secureKeyValues.set(credentialKey("twilio", "auth_token"), "auth");
      await setOAuthConnected("telegram");

      const result = await formatIntegrationSummary();
      expect(result).toBe(
        "Gmail \u2713 | Slack \u2713 | Twilio \u2713 | Telegram \u2713",
      );
    });
  });

  describe("hasCapability", () => {
    test("returns false when no integrations in category are connected", async () => {
      expect(await hasCapability("email")).toBe(false);
      expect(await hasCapability("messaging")).toBe(false);
    });

    test("returns true when any integration in category is connected", async () => {
      await setOAuthConnected("telegram");
      expect(await hasCapability("messaging")).toBe(true);
    });

    test("returns false when no connection record exists for category integrations", async () => {
      expect(await hasCapability("messaging")).toBe(false);
    });

    test("returns false for unknown categories", async () => {
      expect(await hasCapability("nonexistent")).toBe(false);
    });

    test("email category checks Gmail", async () => {
      await setOAuthConnected("google");
      expect(await hasCapability("email")).toBe(true);
    });
  });
});
