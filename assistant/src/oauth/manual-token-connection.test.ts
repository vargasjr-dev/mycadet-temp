import { beforeEach, describe, expect, test } from "bun:test";
import { beforeAll } from "bun:test";

import { captureLogs } from "../__tests__/helpers/capture-logs.js";
import { useFaultableSecureKeyMap } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import type { SecureKeyResult } from "../security/secure-keys.js";
import {
  ensureManualTokenConnection,
  removeManualTokenConnection,
} from "./manual-token-connection.js";
import { getConnectionByProvider } from "./oauth-store.js";
import { startOAuthProviders } from "./start.js";
useWorkspaceDatabase();
beforeAll(() => {
  startOAuthProviders();
});
const warnings: string[] = [];

captureLogs((level, args) => {
  if (level !== "warn") {
    return;
  }
  warnings.push(String(args[0]));
});

// The REAL secure-keys module pinned to a faultable memory backend; per-key
// unreachable faults simulate dead reads exactly as the old result matrix did.
const {
  store: secureKeyValues,
  setUnreachableKey,
  clearUnreachableKey,
} = useFaultableSecureKeyMap();

const { syncManualTokenConnection } =
  await import("./manual-token-connection.js");
import { credentialKey } from "../security/credential-key.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function setCredentialResult(
  service: string,
  field: string,
  result: SecureKeyResult,
): void {
  const key = credentialKey(service, field);
  clearUnreachableKey(key);
  if (result.unreachable) {
    secureKeyValues.delete(key);
    setUnreachableKey(key);
  } else if (result.value !== undefined) {
    secureKeyValues.set(key, result.value);
  } else {
    secureKeyValues.delete(key);
  }
}

async function seedConnection(provider: string, accountInfo?: string) {
  await ensureManualTokenConnection(provider, accountInfo);
  const existing = getConnectionByProvider(provider);
  expect(existing).toBeDefined();
  return existing!.id;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("syncManualTokenConnection", () => {
  beforeEach(() => {
    secureKeyValues.clear();
    setUnreachableKey(undefined);
    for (const provider of ["slack_channel", "discord_channel", "telegram"]) {
      removeManualTokenConnection(provider);
    }
    setConfig("telegram", {});
    warnings.length = 0;
  });

  // ---- Discord server bot: one required field ----

  test("connects discord_channel once the bot token is stored", async () => {
    // Seeding the provider without this reconciliation leaves it listed and
    // permanently disconnected, which is worse than not listing it: the
    // setup skill stores the token and nothing ever reflects that.
    setCredentialResult("discord_channel", "bot_token", {
      value: "bot-token-value",
      unreachable: false,
    });

    expect(await syncManualTokenConnection("discord_channel")).toBe(true);

    expect(getConnectionByProvider("discord_channel")).toBeDefined();
  });

  test("removes the discord_channel connection when the bot token is gone", async () => {
    await seedConnection("discord_channel");
    setCredentialResult("discord_channel", "bot_token", {
      value: undefined,
      unreachable: false,
    });

    await syncManualTokenConnection("discord_channel");

    expect(getConnectionByProvider("discord_channel")).toBeUndefined();
  });

  test("leaves the discord_channel row alone when the backend is unreachable", async () => {
    // An unreachable credential store is not evidence the token is gone, so
    // reconciliation must not read it as a disconnection.
    const originalId = await seedConnection("discord_channel");
    setCredentialResult("discord_channel", "bot_token", {
      value: undefined,
      unreachable: true,
    });

    await syncManualTokenConnection("discord_channel");

    expect(getConnectionByProvider("discord_channel")?.id).toBe(originalId);
  });

  // ---- Slack: reachable backend, missing tokens -> removes row ----

  test("removes slack_channel connection when bot token is missing and backend is reachable", async () => {
    await seedConnection("slack_channel");
    setCredentialResult("slack_channel", "bot_token", {
      value: undefined,
      unreachable: false,
    });
    setCredentialResult("slack_channel", "app_token", {
      value: "xapp-valid",
      unreachable: false,
    });

    await syncManualTokenConnection("slack_channel");

    expect(getConnectionByProvider("slack_channel")).toBeUndefined();
  });

  test("removes slack_channel connection when app token is missing and backend is reachable", async () => {
    await seedConnection("slack_channel");
    setCredentialResult("slack_channel", "bot_token", {
      value: "xoxb-valid",
      unreachable: false,
    });
    setCredentialResult("slack_channel", "app_token", {
      value: undefined,
      unreachable: false,
    });

    await syncManualTokenConnection("slack_channel");

    expect(getConnectionByProvider("slack_channel")).toBeUndefined();
  });

  // ---- Telegram: reachable backend, missing tokens -> removes row ----

  test("removes telegram connection when bot token is missing and backend is reachable", async () => {
    await seedConnection("telegram");
    setCredentialResult("telegram", "bot_token", {
      value: undefined,
      unreachable: false,
    });
    setCredentialResult("telegram", "webhook_secret", {
      value: "secret-valid",
      unreachable: false,
    });

    await syncManualTokenConnection("telegram");

    expect(getConnectionByProvider("telegram")).toBeUndefined();
  });

  test("removes telegram connection when webhook secret is missing and backend is reachable", async () => {
    await seedConnection("telegram");
    setCredentialResult("telegram", "bot_token", {
      value: "bot-token-valid",
      unreachable: false,
    });
    setCredentialResult("telegram", "webhook_secret", {
      value: undefined,
      unreachable: false,
    });

    await syncManualTokenConnection("telegram");

    expect(getConnectionByProvider("telegram")).toBeUndefined();
  });

  // ---- Unreachable backend -> leaves rows untouched ----

  test("leaves slack_channel connection untouched when backend is unreachable", async () => {
    const originalId = await seedConnection("slack_channel");
    setCredentialResult("slack_channel", "bot_token", {
      value: undefined,
      unreachable: true,
    });
    setCredentialResult("slack_channel", "app_token", {
      value: undefined,
      unreachable: true,
    });

    await syncManualTokenConnection("slack_channel");

    expect(getConnectionByProvider("slack_channel")?.id).toBe(originalId);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toContain("slack_channel");
    expect(warnings[0]).toContain("unreachable");
  });

  test("leaves telegram connection untouched when backend is unreachable", async () => {
    const originalId = await seedConnection("telegram");
    setCredentialResult("telegram", "bot_token", {
      value: undefined,
      unreachable: true,
    });
    setCredentialResult("telegram", "webhook_secret", {
      value: undefined,
      unreachable: true,
    });

    await syncManualTokenConnection("telegram");

    expect(getConnectionByProvider("telegram")?.id).toBe(originalId);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toContain("telegram");
    expect(warnings[0]).toContain("unreachable");
  });

  test("leaves slack_channel connection untouched when only one credential read is unreachable", async () => {
    const originalId = await seedConnection("slack_channel");
    // bot_token is readable but app_token backend is unreachable
    setCredentialResult("slack_channel", "bot_token", {
      value: "xoxb-valid",
      unreachable: false,
    });
    setCredentialResult("slack_channel", "app_token", {
      value: undefined,
      unreachable: true,
    });

    expect(await syncManualTokenConnection("slack_channel")).toBe(false);

    expect(getConnectionByProvider("slack_channel")?.id).toBe(originalId);
  });

  // ---- Reachable backend, all tokens present -> ensures connection ----

  test("creates slack_channel connection when all tokens are present", async () => {
    setCredentialResult("slack_channel", "bot_token", {
      value: "xoxb-valid",
      unreachable: false,
    });
    setCredentialResult("slack_channel", "app_token", {
      value: "xapp-valid",
      unreachable: false,
    });

    await syncManualTokenConnection("slack_channel");

    expect(getConnectionByProvider("slack_channel")).toMatchObject({
      provider: "slack_channel",
      accountInfo: null,
    });
  });

  test("creates telegram connection when all tokens are present", async () => {
    setCredentialResult("telegram", "bot_token", {
      value: "bot-token",
      unreachable: false,
    });
    setCredentialResult("telegram", "webhook_secret", {
      value: "webhook-secret",
      unreachable: false,
    });

    await syncManualTokenConnection("telegram");

    expect(getConnectionByProvider("telegram")).toMatchObject({
      provider: "telegram",
      accountInfo: null,
    });
  });

  test("creates telegram connection with configured bot username when account is omitted", async () => {
    setConfig("telegram", { botUsername: "example_bot" });
    setCredentialResult("telegram", "bot_token", {
      value: "bot-token",
      unreachable: false,
    });
    setCredentialResult("telegram", "webhook_secret", {
      value: "webhook-secret",
      unreachable: false,
    });

    await syncManualTokenConnection("telegram");

    expect(getConnectionByProvider("telegram")).toMatchObject({
      provider: "telegram",
      accountInfo: "@example_bot",
    });
  });

  test("updates existing telegram connection with configured bot username when account is omitted", async () => {
    setConfig("telegram", { botUsername: "@example_bot" });
    const originalId = await seedConnection("telegram");
    setCredentialResult("telegram", "bot_token", {
      value: "bot-token",
      unreachable: false,
    });
    setCredentialResult("telegram", "webhook_secret", {
      value: "webhook-secret",
      unreachable: false,
    });

    await syncManualTokenConnection("telegram");

    expect(getConnectionByProvider("telegram")?.id).toBe(originalId);
    expect(getConnectionByProvider("telegram")?.accountInfo).toBe(
      "@example_bot",
    );
  });

  test("preserves existing telegram account label when deriving bot username lazily", async () => {
    setConfig("telegram", { botUsername: "@example_bot" });
    const originalId = await seedConnection("telegram", "@existing_bot");
    setCredentialResult("telegram", "bot_token", {
      value: "bot-token",
      unreachable: false,
    });
    setCredentialResult("telegram", "webhook_secret", {
      value: "webhook-secret",
      unreachable: false,
    });

    await syncManualTokenConnection("telegram");

    expect(getConnectionByProvider("telegram")?.id).toBe(originalId);
    expect(getConnectionByProvider("telegram")?.accountInfo).toBe(
      "@existing_bot",
    );
  });
});
