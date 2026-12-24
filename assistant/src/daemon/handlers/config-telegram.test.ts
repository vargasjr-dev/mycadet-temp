import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { startTestCesRecordServer } from "@mycadet/ces-client/test-support";

import {
  reseedMemorySecureKeys,
  useMemorySecureKeys,
} from "../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import { setCloudAssistantId } from "../../config/env.js";
import {
  invalidateConfigCache,
  loadRawConfig,
  saveRawConfig,
  setNestedValue,
} from "../../config/loader.js";
import { removeManualTokenConnection } from "../../oauth/manual-token-connection.js";
import { getConnectionByProvider } from "../../oauth/oauth-store.js";
import { startOAuthProviders } from "../../oauth/start.js";
import { initializeDb } from "../../persistence/db-init.js";
import { cesRecordBackend } from "../../security/ces-rpc-record-backend.js";
import { credentialKey } from "../../security/credential-key.js";
import { _resetCredentialMetadataCacheForTests } from "../../tools/credentials/metadata-store.js";

await initializeDb();
startOAuthProviders();

const secureKeyStore = useMemorySecureKeys();

function connectCloud() {
  setCloudAssistantId("assistant-123");
  secureKeyStore[credentialKey("cadet", "assistant_api_key")] = "secret";
}
function registrations() {
  return mockHttp()
    .calls()
    .filter((r) => r.url.endsWith("/callback-routes/register/"));
}
const cesSession = startTestCesRecordServer();

afterAll(async () => {
  await cesRecordBackend.close();
  await cesSession.stop();
});

const { getTelegramConfig, setTelegramConfig } =
  await import("./config-telegram.js");

function setIngressPublicBaseUrl(url: string): void {
  const raw = loadRawConfig();
  setNestedValue(raw, "ingress.publicBaseUrl", url);
  saveRawConfig(raw);
  invalidateConfigCache();
}

describe("Telegram config handler", () => {
  beforeEach(() => {
    setConfig("telegram", { botId: "123456", botUsername: "testbot" });
    cesSession.records.clear();
    _resetCredentialMetadataCacheForTests();
    reseedMemorySecureKeys(secureKeyStore);
    removeManualTokenConnection("telegram");

    setIngressPublicBaseUrl("");
    mockHttp().on("api.telegram.org", ({ url }) =>
      Response.json(
        url.includes("/getMe")
          ? { ok: true, result: { id: 42, username: "testbot" } }
          : { ok: true },
      ),
    );
    mockHttp().on("/callback-routes/register/", () =>
      Response.json({
        callback_url:
          "https://tunnel.mycadet.ai/assistant-123/webhooks/telegram",
      }),
    );
  });

  afterEach(() => {
    setCloudAssistantId(undefined);
  });

  test("GET backfills telegram connection metadata with @botUsername", async () => {
    secureKeyStore[credentialKey("telegram", "bot_token")] = "123:abc";
    secureKeyStore[credentialKey("telegram", "webhook_secret")] = "secret";

    const result = await getTelegramConfig();

    expect(result.success).toBe(true);
    expect(result.botUsername).toBe("testbot");
    expect(result.connected).toBe(true);

    expect(getConnectionByProvider("telegram")?.accountInfo).toBe("@testbot");
  });

  // A platform-connected local assistant (IS_CLOUD unset, valid platform
  // credentials, no public ingress) receives Telegram webhooks only through
  // managed platform callbacks, so saving the bot token must register the
  // route.
  test("set registers the cloud callback route for a cloud-connected local assistant", async () => {
    connectCloud();

    const result = await setTelegramConfig(
      "123456789:AAtesttoken_testtoken_testtoken_test",
    );

    expect(result.success).toBe(true);
    await Bun.sleep(0);
    expect(registrations().map((r) => r.body)).toEqual([
      expect.objectContaining({
        callback_path: "webhooks/telegram",
        type: "telegram",
      }),
    ]);
  });

  test("set does not register a cloud callback route when not platform-connected", async () => {
    const result = await setTelegramConfig(
      "123456789:AAtesttoken_testtoken_testtoken_test",
    );

    expect(result.success).toBe(true);
    await Bun.sleep(0);
    expect(registrations()).toHaveLength(0);
  });

  // A logged-in local assistant holds cloud credentials for the LLM proxy,
  // so credential presence must not override an explicitly configured ingress.
  test("set does not register a cloud callback route when a public ingress is configured", async () => {
    connectCloud();
    setIngressPublicBaseUrl("https://abc.ngrok.io");

    const result = await setTelegramConfig(
      "123456789:AAtesttoken_testtoken_testtoken_test",
    );

    expect(result.success).toBe(true);
    await Bun.sleep(0);
    expect(registrations()).toHaveLength(0);
  });
});
