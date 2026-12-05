import { beforeEach, describe, expect, mock, test } from "bun:test";

// ── Mocks ───────────────────────────────────────────────────────────────────
import { useMemorySecureKeyMap } from "./__tests__/helpers/secure-keys.js";
import type { OAuthConnection } from "./oauth/connection.js";

// The REAL secure-keys module pinned to a live memory backend; each test
// seeds the credential keys its scenario reads.
const secureKeys = useMemorySecureKeyMap();
const isProviderConnectedMock = mock(
  async (_service: string): Promise<boolean> => false,
);
function mockConnection(accessToken: string): OAuthConnection {
  return {
    id: "test-connection",
    provider: "test-provider",
    accountInfo: null,
    request: async () => {
      throw new Error("Unexpected OAuth request");
    },
    withToken: (fn) => fn(accessToken),
  };
}

const resolveOAuthConnectionMock = mock(
  async (
    _service: string,
    _opts?: { account?: string },
  ): Promise<OAuthConnection> => mockConnection("oauth-token"),
);
const getConnectionByProviderMock = mock(
  (_provider: string): { status: string } | undefined => undefined,
);

mock.module("./oauth/oauth-store.js", () => ({
  isProviderConnected: isProviderConnectedMock,
  getConnectionByProvider: getConnectionByProviderMock,
}));

mock.module("./oauth/connection-resolver.js", () => ({
  resolveOAuthConnection: resolveOAuthConnectionMock,
}));

process.env.GATEWAY_INTERNAL_URL = "http://localhost:3000";

mock.module("./persistence/conversation-key-store.js", () => ({
  getOrCreateConversation: async () => "conv-1",
}));
mock.module("./persistence/external-conversation-store.js", () => ({
  getExternalConversation: () => undefined,
  setExternalConversation: () => {},
}));
mock.module("./runtime/auth/token-service.js", () => ({}));

// Slack client stubs (not exercised in these tests, but required on import)
mock.module("./messaging/providers/slack/client.js", () => ({}));

// Gmail client stubs. Re-export GMAIL_REQUIRED_SCOPES so the adapter's
// `requiredScopes` is populated (and the forwarding assertion below is real).
mock.module("./messaging/providers/gmail/client.js", () => ({
  GMAIL_REQUIRED_SCOPES: ["https://www.googleapis.com/auth/gmail.readonly"],
}));
mock.module("./messaging/providers/gmail/people-client.js", () => ({}));

// Telegram client stubs
mock.module("./messaging/providers/telegram-bot/client.js", () => ({}));

import {
  getProviderConnection,
  resolveProvider,
} from "./config/bundled-skills/messaging/tools/shared.js";
import { gmailMessagingProvider } from "./messaging/providers/gmail/adapter.js";
import { slackProvider } from "./messaging/providers/slack/adapter.js";
import { telegramBotMessagingProvider } from "./messaging/providers/telegram-bot/adapter.js";
import {
  getConnectedProviders,
  registerMessagingProvider,
} from "./messaging/registry.js";

// Register providers for integration tests
registerMessagingProvider(slackProvider);
registerMessagingProvider(gmailMessagingProvider);
registerMessagingProvider(telegramBotMessagingProvider);

// ── Helpers ─────────────────────────────────────────────────────────────────

function resetAllMocks() {
  secureKeys.clear();
  isProviderConnectedMock.mockReset();
  isProviderConnectedMock.mockImplementation(async () => false);
  resolveOAuthConnectionMock.mockReset();
  resolveOAuthConnectionMock.mockImplementation(async () =>
    mockConnection("oauth-token"),
  );
  getConnectionByProviderMock.mockReset();
  getConnectionByProviderMock.mockImplementation(() => undefined);
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("Slack messaging token resolution", () => {
  beforeEach(resetAllMocks);

  // ── slackProvider.isConnected() ─────────────────────────────────────────

  describe("slackProvider.isConnected()", () => {
    test("returns true when slack_channel bot token exists in credential store", async () => {
      secureKeys.set("credential/slack_channel/bot_token", "xoxb-bot-token");

      expect(await slackProvider.isConnected!()).toBe(true);
    });

    test("returns true even if slack_channel connection row is missing (backfill failure resilience)", async () => {
      // Bot token exists but no connection row — isConnected should still return true
      secureKeys.set("credential/slack_channel/bot_token", "xoxb-bot-token");
      // No getConnectionByProvider call expected — Slack adapter checks token first

      expect(await slackProvider.isConnected!()).toBe(true);
    });

    test("returns true when only slack has active OAuth connection (backwards compat)", async () => {
      // No bot token
      // no credentials configured
      // But OAuth provider is connected
      isProviderConnectedMock.mockImplementation(async (service: string) =>
        service === "slack" ? true : false,
      );

      expect(await slackProvider.isConnected!()).toBe(true);
    });

    test("returns false when neither credential path exists", async () => {
      // no credentials configured
      isProviderConnectedMock.mockImplementation(async () => false);

      expect(await slackProvider.isConnected!()).toBe(false);
    });
  });

  // ── slackProvider.resolveConnection() ───────────────────────────────────

  describe("slackProvider.resolveConnection()", () => {
    test("returns undefined when Socket Mode credentials exist (token cached internally)", async () => {
      secureKeys.set("credential/slack_channel/bot_token", "xoxb-socket-token");

      const result = await slackProvider.resolveConnection!();
      expect(result).toBeUndefined();
    });

    test("returns undefined even without a slack_channel connection row (token-only resilience)", async () => {
      secureKeys.set("credential/slack_channel/bot_token", "xoxb-token-only");
      // No connection row — resolveConnection should still return undefined (token cached internally)

      const result = await slackProvider.resolveConnection!();
      expect(result).toBeUndefined();
    });

    test("returns OAuthConnection when only OAuth slack credentials exist (backwards compat)", async () => {
      // no credentials configured
      const oauthConn = mockConnection("xoxp-oauth-token");
      resolveOAuthConnectionMock.mockImplementation(async () => oauthConn);
      getConnectionByProviderMock.mockImplementation(() => ({
        status: "active",
      }));

      const result = await slackProvider.resolveConnection!();
      expect(result).toBe(oauthConn);
      expect(resolveOAuthConnectionMock).toHaveBeenCalledWith("slack", {
        account: undefined,
      });
    });

    test("throws when no credentials exist at all (no Socket Mode, no OAuth)", async () => {
      // no credentials configured
      resolveOAuthConnectionMock.mockImplementation(async () => {
        throw new Error("No OAuth connection found for slack");
      });

      await expect(slackProvider.resolveConnection!()).rejects.toThrow(
        "No OAuth connection found",
      );
    });
  });

  // ── getProviderConnection() integration ─────────────────────────────────

  describe("getProviderConnection()", () => {
    test("returns undefined for Slack when Socket Mode credentials exist (token cached internally)", async () => {
      secureKeys.set("credential/slack_channel/bot_token", "xoxb-conn-token");

      const result = await getProviderConnection(slackProvider);
      expect(result).toBeUndefined();
    });

    test("returns OAuthConnection for Slack when only OAuth credentials exist (backwards compat)", async () => {
      // no credentials configured
      const oauthConn = mockConnection("xoxp-oauth-token");
      resolveOAuthConnectionMock.mockImplementation(async () => oauthConn);
      getConnectionByProviderMock.mockImplementation(() => ({
        status: "active",
      }));

      const result = await getProviderConnection(slackProvider);
      expect(result).toBe(oauthConn);
    });

    test("throws when no Slack credentials exist", async () => {
      // no credentials configured
      resolveOAuthConnectionMock.mockImplementation(async () => {
        throw new Error("No OAuth connection found");
      });

      await expect(getProviderConnection(slackProvider)).rejects.toThrow(
        "No OAuth connection found",
      );
    });

    test("Telegram returns undefined (no resolveConnection, uses isConnected path — regression check)", async () => {
      // Telegram has isConnected but no resolveConnection.
      // When isConnected returns true, getProviderConnection returns undefined
      secureKeys.set("credential/telegram/bot_token", "bot-token");
      secureKeys.set("credential/telegram/webhook_secret", "secret");
      getConnectionByProviderMock.mockImplementation((provider: string) =>
        provider === "telegram" ? { status: "active" } : undefined,
      );

      const result = await getProviderConnection(telegramBotMessagingProvider);
      expect(result).toBeUndefined();
    });

    test("Gmail still calls resolveOAuthConnection (no resolveConnection, no isConnected — regression check)", async () => {
      // Gmail has neither resolveConnection nor isConnected.
      // getProviderConnection falls through to resolveOAuthConnection.
      const oauthConn = mockConnection("gmail-oauth-token");
      resolveOAuthConnectionMock.mockImplementation(async () => oauthConn);

      const result = await getProviderConnection(gmailMessagingProvider);
      expect(result).toBe(oauthConn);
      // Gmail forwards its requiredScopes so a narrowly-scoped (e.g.
      // Calendar-only) Google connection is rejected at resolution time
      // instead of 403-ing on the first Gmail API call. Asserted as a concrete
      // value (not the provider property) so removing the forwarding fails.
      expect(gmailMessagingProvider.requiredScopes).toEqual([
        "https://www.googleapis.com/auth/gmail.readonly",
      ]);
      expect(resolveOAuthConnectionMock).toHaveBeenCalledWith("google", {
        account: undefined,
        requiredScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      });
    });
  });

  // ── resolveProvider() multi-platform behavior ───────────────────────────

  describe("resolveProvider() multi-platform behavior", () => {
    test('throws "Multiple platforms connected" when both Gmail and Slack (Socket Mode) are connected and no platform is specified', async () => {
      // Slack connected via Socket Mode
      secureKeys.set("credential/slack_channel/bot_token", "xoxb-token");
      // Gmail connected via OAuth
      isProviderConnectedMock.mockImplementation(async (service: string) =>
        service === "google" ? true : false,
      );

      await expect(resolveProvider()).rejects.toThrow(
        "Multiple platforms connected",
      );
    });

    test("auto-selects Slack when it is the only connected provider", async () => {
      secureKeys.set("credential/slack_channel/bot_token", "xoxb-only");
      isProviderConnectedMock.mockImplementation(async () => false);

      const provider = await resolveProvider();
      expect(provider.id).toBe("slack");
    });

    test("auto-selects Gmail when it is the only connected provider (no Slack credentials)", async () => {
      // no credentials configured
      isProviderConnectedMock.mockImplementation(async (service: string) =>
        service === "google" ? true : false,
      );

      const provider = await resolveProvider();
      expect(provider.id).toBe("gmail");
    });
  });

  // ── getConnectedProviders() ─────────────────────────────────────────────

  describe("getConnectedProviders()", () => {
    test("includes Slack when connected via Socket Mode (slack_channel)", async () => {
      secureKeys.set("credential/slack_channel/bot_token", "xoxb-token");
      isProviderConnectedMock.mockImplementation(async () => false);

      const connected = await getConnectedProviders();
      const ids = connected.map((p) => p.id);
      expect(ids).toContain("slack");
    });

    test("excludes Slack when no bot token exists", async () => {
      // no credentials configured
      isProviderConnectedMock.mockImplementation(async () => false);

      const connected = await getConnectedProviders();
      const ids = connected.map((p) => p.id);
      expect(ids).not.toContain("slack");
    });
  });
});
