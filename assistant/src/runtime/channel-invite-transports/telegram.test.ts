import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { ChannelId } from "@mycadet/service-contracts/channels";
import { z } from "zod";

import { useMemorySecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import {
  type HttpMockController,
  mockHttp,
} from "../../__tests__/requests-mock.js";
import { loadRawConfig } from "../../config/loader.js";
import { credentialKey } from "../../security/credential-key.js";
import {
  ensureTelegramBotUsernameResolved,
  telegramInviteAdapter,
} from "./telegram.js";
/**
 * Tests for the Telegram channel invite adapter.
 *
 * Covers `buildShareLink`, `extractInboundToken`, and
 * `resolveChannelHandle` on the real production adapter.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const CHANNEL: ChannelId = "telegram";

// ---------------------------------------------------------------------------
// buildShareLink
// ---------------------------------------------------------------------------

describe("telegramInviteAdapter.buildShareLink", () => {
  beforeEach(() => {
    setBotUsername(undefined);
  });

  afterEach(() => {
    setBotUsername(undefined);
  });

  test("builds a deep link with iv_ prefix", () => {
    setBotUsername("TestBot");

    const link = telegramInviteAdapter.buildShareLink!({
      rawToken: "abc123",
      sourceChannel: CHANNEL,
    });

    expect(link.url).toBe("https://t.me/TestBot?start=iv_abc123");
    expect(link.displayText).toContain("https://t.me/TestBot?start=iv_abc123");
  });

  test("throws when bot username is not configured", () => {
    setBotUsername(undefined);

    expect(() =>
      telegramInviteAdapter.buildShareLink!({
        rawToken: "abc123",
        sourceChannel: CHANNEL,
      }),
    ).toThrow(/bot username/i);
  });
});

// ---------------------------------------------------------------------------
// extractInboundToken
// ---------------------------------------------------------------------------

describe("telegramInviteAdapter.extractInboundToken", () => {
  test("extracts token from structured commandIntent", () => {
    const token = telegramInviteAdapter.extractInboundToken!({
      commandIntent: { type: "start", payload: "iv_tok123" },
      content: "/start iv_tok123",
    });

    expect(token).toBe("tok123");
  });

  test("returns undefined for non-invite commandIntent payload", () => {
    const token = telegramInviteAdapter.extractInboundToken!({
      commandIntent: { type: "start", payload: "gv_guardian_token" },
      content: "/start gv_guardian_token",
    });

    expect(token).toBeUndefined();
  });

  test("returns undefined for commandIntent with empty payload after prefix", () => {
    const token = telegramInviteAdapter.extractInboundToken!({
      commandIntent: { type: "start", payload: "iv_" },
      content: "/start iv_",
    });

    expect(token).toBeUndefined();
  });

  test("falls back to raw content parsing when no commandIntent", () => {
    const token = telegramInviteAdapter.extractInboundToken!({
      content: "/start iv_fallback_token",
    });

    expect(token).toBe("fallback_token");
  });

  test("returns undefined for non-invite raw content", () => {
    const token = telegramInviteAdapter.extractInboundToken!({
      content: "/start gv_something",
    });

    expect(token).toBeUndefined();
  });

  test("returns undefined for plain text content", () => {
    const token = telegramInviteAdapter.extractInboundToken!({
      content: "hello world",
    });

    expect(token).toBeUndefined();
  });

  test("returns undefined for commandIntent with non-start type", () => {
    const token = telegramInviteAdapter.extractInboundToken!({
      commandIntent: { type: "help", payload: "iv_tok" },
      content: "/help iv_tok",
    });

    expect(token).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// resolveChannelHandle
// ---------------------------------------------------------------------------

describe("telegramInviteAdapter.resolveChannelHandle", () => {
  beforeEach(() => {
    setBotUsername(undefined);
  });

  afterEach(() => {
    setBotUsername(undefined);
  });

  test("returns @-prefixed bot username from config", () => {
    setBotUsername("MyBot");

    const handle = telegramInviteAdapter.resolveChannelHandle!();
    expect(handle).toBe("@MyBot");
  });

  test("returns undefined when bot username is not configured", () => {
    setBotUsername(undefined);

    const handle = telegramInviteAdapter.resolveChannelHandle!();
    expect(handle).toBeUndefined();
  });
});

/**
 * Tests for `ensureTelegramBotUsernameResolved()`.
 *
 * This function fills the bot-username gap when the token was configured
 * without a `getMe` call (e.g. via `credential set` or ingress secret
 * redirect). Each branch is exercised in isolation by controlling the
 * workspace config and registering the fetch responses each test assumes
 * (requests-mock).
 */

// The REAL secure-keys module pinned to a live memory backend, seeded under
// the credential key the telegram transport reads.
const secureKeys = useMemorySecureKeyMap();
const TELEGRAM_BOT_TOKEN = credentialKey("telegram", "bot_token");

// ---------------------------------------------------------------------------
// Real-config seam — the old env stub for the bot-username reader is gone:
// the username/id the resolver reads ride the workspace config, the same
// place the function under test persists them.
// ---------------------------------------------------------------------------

function setBotUsername(username: string | undefined): void {
  setConfig(
    "telegram",
    username ? { botUsername: username, botId: "123456" } : {},
  );
}

// ---------------------------------------------------------------------------
// Real-config assertion helper — the function under test persists the
// resolved username via the real loader (`loadRawConfig` → `setNestedValue`
// → `saveRawConfig`), so tests assert against the workspace config file.
// ---------------------------------------------------------------------------

function readResolvedBotUsername(): unknown {
  const raw = z
    .looseObject({
      telegram: z
        .looseObject({ botUsername: z.unknown().optional() })
        .optional(),
    })
    .parse(loadRawConfig());
  return raw.telegram?.botUsername;
}

// ---------------------------------------------------------------------------
// HTTP mock — per-test requests-mock registrations; the preload's afterEach
// restores the real fetch after every test
// ---------------------------------------------------------------------------

describe("ensureTelegramBotUsernameResolved", () => {
  let http: HttpMockController;
  beforeEach(() => {
    setBotUsername(undefined);
    secureKeys.delete(TELEGRAM_BOT_TOKEN);
    http = mockHttp();
    http.on("GET", "api.telegram.org", {
      status: 200,
      body: { ok: true, result: { username: "ResolvedBot" } },
    });
  });

  test("(a) early-returns when bot username is already cached in config", async () => {
    setBotUsername("CachedBot");
    secureKeys.set(TELEGRAM_BOT_TOKEN, "some-token");

    await ensureTelegramBotUsernameResolved();

    expect(http.callCount()).toBe(0);
    // The cached username came FROM config, so it stays — the early return
    // must not rewrite it. (Under the old module stub this read undefined;
    // the stub's seed never touched the config file the real seam uses.)
    expect(readResolvedBotUsername()).toBe("CachedBot");
  });

  test("(b) fetches getMe and writes username to config on success", async () => {
    setBotUsername(undefined);
    secureKeys.set(TELEGRAM_BOT_TOKEN, "bot-token-123");
    http.on("GET", "api.telegram.org", {
      status: 200,
      body: { ok: true, result: { username: "MyNewBot" } },
    });

    await ensureTelegramBotUsernameResolved();

    expect(http.callCount()).toBe(1);
    expect(readResolvedBotUsername()).toBe("MyNewBot");
  });

  test("(c) handles non-200 response gracefully without writing to config", async () => {
    setBotUsername(undefined);
    secureKeys.set(TELEGRAM_BOT_TOKEN, "bot-token-123");
    http.on("GET", "api.telegram.org", {
      status: 401,
      body: { ok: false, description: "Unauthorized" },
    });

    await ensureTelegramBotUsernameResolved();

    expect(http.callCount()).toBe(1);
    expect(readResolvedBotUsername()).toBeUndefined();
  });

  test("(d) handles missing username in response gracefully", async () => {
    setBotUsername(undefined);
    secureKeys.set(TELEGRAM_BOT_TOKEN, "bot-token-123");
    http.on("GET", "api.telegram.org", {
      status: 200,
      body: { ok: true, result: {} },
    });

    await ensureTelegramBotUsernameResolved();

    expect(http.callCount()).toBe(1);
    expect(readResolvedBotUsername()).toBeUndefined();
  });

  test("(e) handles network errors (fetch throws) gracefully", async () => {
    setBotUsername(undefined);
    secureKeys.set(TELEGRAM_BOT_TOKEN, "bot-token-123");
    http.on("GET", "api.telegram.org", new Error("ECONNREFUSED"));

    await ensureTelegramBotUsernameResolved();

    expect(http.callCount()).toBe(1);
    expect(readResolvedBotUsername()).toBeUndefined();
  });

  test("(f) no-ops when no bot token is configured", async () => {
    setBotUsername(undefined);
    secureKeys.delete(TELEGRAM_BOT_TOKEN);

    await ensureTelegramBotUsernameResolved();

    expect(http.callCount()).toBe(0);
    expect(readResolvedBotUsername()).toBeUndefined();
  });

  test("writes to config when bot username not in config", async () => {
    setBotUsername(undefined);
    secureKeys.set(TELEGRAM_BOT_TOKEN, "bot-token-123");
    http.on("GET", "api.telegram.org", {
      status: 200,
      body: { ok: true, result: { username: "FreshBot" } },
    });

    await ensureTelegramBotUsernameResolved();

    expect(http.callCount()).toBe(1);
    expect(readResolvedBotUsername()).toBe("FreshBot");
  });

  test("writes to config when bot username resolved from API", async () => {
    setBotUsername(undefined);
    secureKeys.set(TELEGRAM_BOT_TOKEN, "bot-token-456");
    http.on("GET", "api.telegram.org", {
      status: 200,
      body: { ok: true, result: { username: "AnotherBot" } },
    });

    await ensureTelegramBotUsernameResolved();

    expect(http.callCount()).toBe(1);
    expect(readResolvedBotUsername()).toBe("AnotherBot");
  });
});
