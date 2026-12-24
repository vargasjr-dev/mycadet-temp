import { afterEach, beforeEach, describe, expect, test } from "bun:test";
// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------
import { spyOn } from "bun:test";

import { useMemorySecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
import * as secureKeysModule from "../../security/secure-keys.js";

// The REAL secure-keys module pinned to a live memory backend; the set spy
// is pass-through so the refresh write assertions observe real calls.
const secureKeys = useMemorySecureKeyMap();
const setSpy = spyOn(secureKeysModule, "setSecureKeyAsync");

import { mockHttp } from "../../__tests__/requests-mock.js";
const endpoint = "https://auth.openai.com/oauth/token";
function requests() {
  return mockHttp()
    .calls()
    .filter((c) => c.url === endpoint);
}
function tokens(t: {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}) {
  return Response.json({
    access_token: t.accessToken,
    refresh_token: t.refreshToken,
    expires_in: t.expiresIn,
  });
}
// ---------------------------------------------------------------------------
// Import under test (after mocks)
// ---------------------------------------------------------------------------

import {
  _resetRefreshMutex,
  getValidCodexAccessToken,
} from "./codex-token-refresh.js";

const PREFIX = "credential/openai-codex";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function setSecureKeyMap(map: Record<string, string>): void {
  for (const [key, value] of Object.entries(map)) {
    secureKeys.set(key, value);
  }
}

function futureTimestamp(secondsFromNow: number): string {
  return String(Math.floor(Date.now() / 1000) + secondsFromNow);
}

function pastTimestamp(secondsAgo: number): string {
  return String(Math.floor(Date.now() / 1000) - secondsAgo);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("getValidCodexAccessToken", () => {
  beforeEach(() => {
    secureKeys.clear();
    setSpy.mockClear();
    _resetRefreshMutex();
    mockHttp().on(endpoint, () =>
      tokens({
        accessToken: "new-access-token",
        refreshToken: "new-refresh-token",
        expiresIn: 3600,
      }),
    );
  });

  afterEach(() => {
    _resetRefreshMutex();
  });

  test("returns null when no access token is stored", async () => {
    setSecureKeyMap({});
    const result = await getValidCodexAccessToken(PREFIX);
    expect(result).toBeNull();
  });

  test("returns access token when no expires_at is stored (graceful degradation)", async () => {
    setSecureKeyMap({
      [`${PREFIX}/access_token`]: "my-token",
    });
    const result = await getValidCodexAccessToken(PREFIX);
    expect(result).toBe("my-token");
    expect(requests()).toHaveLength(0);
  });

  test("returns access token when not expired", async () => {
    setSecureKeyMap({
      [`${PREFIX}/access_token`]: "my-token",
      [`${PREFIX}/expires_at`]: futureTimestamp(600), // 10 minutes from now
    });
    const result = await getValidCodexAccessToken(PREFIX);
    expect(result).toBe("my-token");
    expect(requests()).toHaveLength(0);
  });

  test("refreshes token when expired", async () => {
    const keys: Record<string, string> = {
      [`${PREFIX}/access_token`]: "old-token",
      [`${PREFIX}/refresh_token`]: "old-refresh",
      [`${PREFIX}/expires_at`]: pastTimestamp(60), // expired 1 minute ago
    };
    setSecureKeyMap(keys);

    const result = await getValidCodexAccessToken(PREFIX);

    expect(result).toBe("new-access-token");
    expect(requests()).toHaveLength(1);
    const body = new URLSearchParams(String(requests()[0]?.body));
    expect(body.get("client_id")).toBe("app_EMoamEEZ73f0CkXaXp7hrann");
    expect(body.get("refresh_token")).toBe("old-refresh");

    // Verify new tokens are stored
    expect(setSpy).toHaveBeenCalledWith(
      `${PREFIX}/access_token`,
      "new-access-token",
    );
    expect(setSpy).toHaveBeenCalledWith(
      `${PREFIX}/refresh_token`,
      "new-refresh-token",
    );
    // expires_at should be stored as well
    const expiresAtCall = setSpy.mock.calls.find(
      (c) => c[0] === `${PREFIX}/expires_at`,
    );
    expect(expiresAtCall).toBeDefined();
    const storedExpiresAt = Number(expiresAtCall![1]);
    const now = Math.floor(Date.now() / 1000);
    // Should be approximately now + 3600 (within 5 seconds tolerance)
    expect(storedExpiresAt).toBeGreaterThan(now + 3590);
    expect(storedExpiresAt).toBeLessThanOrEqual(now + 3610);
  });

  test("refreshes token when about to expire (within 5-minute margin)", async () => {
    setSecureKeyMap({
      [`${PREFIX}/access_token`]: "old-token",
      [`${PREFIX}/refresh_token`]: "old-refresh",
      [`${PREFIX}/expires_at`]: futureTimestamp(60), // only 1 minute left
    });

    const result = await getValidCodexAccessToken(PREFIX);

    expect(result).toBe("new-access-token");
    expect(requests()).toHaveLength(1);
  });

  test("concurrent refresh calls are deduplicated (mutex)", async () => {
    setSecureKeyMap({
      [`${PREFIX}/access_token`]: "old-token",
      [`${PREFIX}/refresh_token`]: "old-refresh",
      [`${PREFIX}/expires_at`]: pastTimestamp(60),
    });

    // Use a deferred promise to control when the refresh completes.
    // We create it upfront so the mock captures it synchronously.
    let resolveRefresh!: (v: {
      accessToken: string;
      refreshToken: string;
      expiresIn: number;
    }) => void;
    const refreshPromise = new Promise<{
      accessToken: string;
      refreshToken: string;
      expiresIn: number;
    }>((resolve) => {
      resolveRefresh = resolve;
    });

    mockHttp().on(endpoint, async () => tokens(await refreshPromise));

    // Fire two concurrent refreshes
    const p1 = getValidCodexAccessToken(PREFIX);
    const p2 = getValidCodexAccessToken(PREFIX);

    // Allow the async get-key calls to settle before resolving refresh
    await new Promise((r) => setTimeout(r, 10));

    // Resolve the single in-flight refresh
    resolveRefresh({
      accessToken: "shared-new-token",
      refreshToken: "shared-new-refresh",
      expiresIn: 3600,
    });

    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toBe("shared-new-token");
    expect(r2).toBe("shared-new-token");
    // Only one refresh call should have been made
    expect(requests()).toHaveLength(1);
  });

  test("falls back to existing token when refresh fails", async () => {
    setSecureKeyMap({
      [`${PREFIX}/access_token`]: "old-token",
      [`${PREFIX}/refresh_token`]: "old-refresh",
      [`${PREFIX}/expires_at`]: pastTimestamp(60),
    });

    mockHttp().on(endpoint, () =>
      Response.json({ error: "invalid_grant" }, { status: 400 }),
    );

    const result = await getValidCodexAccessToken(PREFIX);

    // Should fall back to the existing access token
    expect(result).toBe("old-token");
    expect(requests()).toHaveLength(1);
  });

  test("falls back to existing token when no refresh token available", async () => {
    setSecureKeyMap({
      [`${PREFIX}/access_token`]: "old-token",
      // no refresh_token
      [`${PREFIX}/expires_at`]: pastTimestamp(60),
    });

    const result = await getValidCodexAccessToken(PREFIX);

    // Should return the existing access token
    expect(result).toBe("old-token");
    // Should not attempt a refresh
    expect(requests()).toHaveLength(0);
  });
});
