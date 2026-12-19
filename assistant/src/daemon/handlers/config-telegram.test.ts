import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { startTestCesRecordServer } from "@mycadet/ces-client/test-support";

import {
  reseedMemorySecureKeys,
  useMemorySecureKeys,
} from "../../__tests__/helpers/secure-keys.js";
import {
  invalidateConfigCache,
  loadRawConfig,
  saveRawConfig,
  setNestedValue,
} from "../../config/loader.js";
import { cesRecordBackend } from "../../security/ces-rpc-record-backend.js";
import { credentialKey } from "../../security/credential-key.js";
import { _resetCredentialMetadataCacheForTests } from "../../tools/credentials/metadata-store.js";

const secureKeyStore = useMemorySecureKeys();
let oauthConnectionStore: Record<
  string,
  { id: string; status: string; accountInfo?: string | null }
> = {};
const syncCalls: Array<{ provider: string; accountInfo?: string }> = [];
let cloudContextEnabled = false;

const registerCallbackRouteMock = mock(
  async (callbackPath: string, _type: string) =>
    `https://tunnel.mycadet.ai/assistant-123/${callbackPath}`,
);

// Spread the real module: it is a shared barrel and replacing it wholesale
// breaks unrelated importers pulled in by the module under test.
const actualPlatformCallbackRegistration =
  await import("../../inbound/cloud-callback-registration.js");
mock.module("../../inbound/cloud-callback-registration.js", () => ({
  ...actualPlatformCallbackRegistration,
  registerCallbackRoute: registerCallbackRouteMock,
  resolveCloudCallbackRegistrationContext: async () => ({
    isPlatform: false,
    cloudBaseUrl: "",
    assistantId: cloudContextEnabled ? "assistant-123" : "",
    hasAssistantApiKey: cloudContextEnabled,
    authHeader: cloudContextEnabled ? "Api-Key secret" : null,
    enabled: cloudContextEnabled,
  }),
}));

mock.module("./shared.js", () => ({
  log: {
    warn: () => {},
    info: () => {},
    error: () => {},
    debug: () => {},
  },
}));

mock.module("../../oauth/oauth-store.js", () => ({
  getConnectionByProvider: (provider: string) =>
    oauthConnectionStore[provider] ?? undefined,
}));

mock.module("../../oauth/manual-token-connection.js", () => ({
  ensureManualTokenConnection: async () => {},
  removeManualTokenConnection: () => {},
  syncManualTokenConnection: async (provider: string, accountInfo?: string) => {
    syncCalls.push({ provider, accountInfo });
    if (provider !== "telegram") {
      return;
    }
    const hasBotToken =
      !!secureKeyStore[credentialKey("telegram", "bot_token")];
    const hasWebhookSecret =
      !!secureKeyStore[credentialKey("telegram", "webhook_secret")];
    if (hasBotToken && hasWebhookSecret) {
      oauthConnectionStore[provider] = {
        id: `conn-${provider}`,
        status: "active",
        accountInfo: accountInfo ?? null,
      };
      return;
    }
    delete oauthConnectionStore[provider];
  },
}));

mock.module("../../telegram/bot-username.js", () => ({
  getTelegramBotId: () => "123456",
  getTelegramBotUsername: () => "testbot",
}));

const cesSession = startTestCesRecordServer();

afterAll(async () => {
  await cesRecordBackend.close();
  await cesSession.stop();
});

const originalFetch = globalThis.fetch;

const { getTelegramConfig, setTelegramConfig } =
  await import("./config-telegram.js");

function mockTelegramApi(): typeof fetch {
  return Object.assign(
    async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/getMe")) {
        return new Response(
          JSON.stringify({ ok: true, result: { id: 42, username: "testbot" } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    { preconnect: fetch.preconnect },
  );
}

function setIngressPublicBaseUrl(url: string): void {
  const raw = loadRawConfig();
  setNestedValue(raw, "ingress.publicBaseUrl", url);
  saveRawConfig(raw);
  invalidateConfigCache();
}

describe("Telegram config handler", () => {
  beforeEach(() => {
    cesSession.records.clear();
    _resetCredentialMetadataCacheForTests();
    reseedMemorySecureKeys(secureKeyStore);
    oauthConnectionStore = {};
    syncCalls.length = 0;
    cloudContextEnabled = false;
    registerCallbackRouteMock.mockClear();
    setIngressPublicBaseUrl("");
    globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("GET backfills telegram connection metadata with @botUsername", async () => {
    secureKeyStore[credentialKey("telegram", "bot_token")] = "123:abc";
    secureKeyStore[credentialKey("telegram", "webhook_secret")] = "secret";

    const result = await getTelegramConfig();

    expect(result.success).toBe(true);
    expect(result.botUsername).toBe("testbot");
    expect(result.connected).toBe(true);
    expect(syncCalls).toEqual([
      { provider: "telegram", accountInfo: "@testbot" },
    ]);
    expect(oauthConnectionStore["telegram"]?.accountInfo).toBe("@testbot");
  });

  // A platform-connected local assistant (IS_CLOUD unset, valid platform
  // credentials, no public ingress) receives Telegram webhooks only through
  // managed platform callbacks, so saving the bot token must register the
  // route.
  test("set registers the cloud callback route for a cloud-connected local assistant", async () => {
    cloudContextEnabled = true;
    globalThis.fetch = mockTelegramApi();

    const result = await setTelegramConfig(
      "123456789:AAtesttoken_testtoken_testtoken_test",
    );

    expect(result.success).toBe(true);
    expect(registerCallbackRouteMock).toHaveBeenCalledWith(
      "webhooks/telegram",
      "telegram",
    );
  });

  test("set does not register a cloud callback route when not platform-connected", async () => {
    globalThis.fetch = mockTelegramApi();

    const result = await setTelegramConfig(
      "123456789:AAtesttoken_testtoken_testtoken_test",
    );

    expect(result.success).toBe(true);
    expect(registerCallbackRouteMock).not.toHaveBeenCalled();
  });

  // A logged-in local assistant holds cloud credentials for the LLM proxy,
  // so credential presence must not override an explicitly configured ingress.
  test("set does not register a cloud callback route when a public ingress is configured", async () => {
    cloudContextEnabled = true;
    setIngressPublicBaseUrl("https://abc.ngrok.io");
    globalThis.fetch = mockTelegramApi();

    const result = await setTelegramConfig(
      "123456789:AAtesttoken_testtoken_testtoken_test",
    );

    expect(result.success).toBe(true);
    expect(registerCallbackRouteMock).not.toHaveBeenCalled();
  });
});
