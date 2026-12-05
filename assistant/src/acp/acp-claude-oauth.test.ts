/**
 * Tests for the Claude OAuth config + capture/store helpers.
 *
 * The store helper reaches into secure-keys, so we mock that (wired BEFORE
 * importing the module under test via dynamic import) and assert the vault
 * write targets `credential/acp/claude_oauth_token` and throws when the backend
 * rejects the write.
 *
 * The ACP credential policy is NOT mocked: `hasAcpClaudeToken` has to answer
 * exactly what the spawn-time broker read would, so it is exercised against the
 * real metadata store (pointed at a temp dir) and the real policy evaluation.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { startTestCesRecordServer } from "@mycadet/ces-client/test-support";

import { cesRecordBackend } from "../security/ces-rpc-record-backend.js";

// ---------------------------------------------------------------------------
// Mocks — wired BEFORE importing the module via dynamic import.
// ---------------------------------------------------------------------------

const { store: vault, setWritesFail } = useFaultableSecureKeyMap();
const ACCESS_KEY = "credential/acp/claude_oauth_token";
const REFRESH_KEY = "credential/acp/claude_oauth_refresh_token";
const EXPIRES_KEY = "credential/acp/claude_oauth_expires_at";
const DIGEST_KEY = "credential/acp/claude_oauth_access_digest";

// Pass-through spies on the REAL module: they record the calls the SUT makes
// while the real fns run against the pinned memory backend.
const setSecureKeyAsync = spyOn(secureKeysModule, "setSecureKeyAsync");
const getSecureKeyAsync = spyOn(secureKeysModule, "getSecureKeyAsync");
const deleteSecureKeyAsync = spyOn(secureKeysModule, "deleteSecureKeyAsync");

import { useFaultableSecureKeyMap } from "../__tests__/helpers/secure-keys.js";
import * as secureKeysModule from "../security/secure-keys.js";

const {
  getCredentialMetadata,
  upsertCredentialMetadata,
  _resetCredentialMetadataCacheForTests,
} = await import("../tools/credentials/metadata-store.js");

const { acpSpawnCredentialDenialReason } = await import("./spawn-policy.js");

const { hasAcpConnectCardRaised, markAcpConnectCardRaised } =
  await import("./acp-connect-card-state.js");
const { installAcpConfigStub } =
  await import("./__tests__/helpers/acp-config-stub.js");
const acpConfig = await installAcpConfigStub();

// The registry is retired per conversation by asking whether that conversation
// still has a marker worth showing, so these cases need a real (empty)
// database rather than an error path standing in for one.
const { initializeDb } = await import("../persistence/db-init.js");
await initializeDb();

const { claudeTokenDigest, noteClaudeTokenRefused } =
  await import("./acp-auth-marker-store.js");
const { clearHistory, insertHistoryRow } =
  await import("./__tests__/helpers/acp-history-db.js");

const {
  acpConnectCardStillWarranted,
  CLAUDE_OAUTH_CONFIG,
  CLAUDE_MANUAL_REDIRECT_URI,
  buildClaudeAuthorizeUrl,
  parseManualClaudeCode,
  storeAcpClaudeToken,
  hasAcpClaudeToken,
  persistRefreshedAcpClaudeTokens,
  forgetAcpClaudeRenewalStateIfUnbound,
  clearAcpClaudeRefreshToken,
  isAcpClaudeTokenExpiring,
  conversationHasCurrentAcpMarker,
} = await import("./acp-claude-oauth.js");

/**
 * The card notification is detached from the store so it cannot delay a
 * sign-in, so a test asserting on its effects has to let it run.
 */
const settleNotification = () =>
  new Promise((resolve) => setTimeout(resolve, 10));

const ACP_SERVICE = "acp";
const OAUTH_FIELD = "claude_oauth_token";
const ACP_SPAWN_TOOL = "acp_spawn";

const TEST_DIR = join(
  tmpdir(),
  `cadet-acp-claude-oauth-test-${randomBytes(4).toString("hex")}`,
);

function oauthMetadata() {
  return getCredentialMetadata(ACP_SERVICE, OAUTH_FIELD);
}

beforeEach(() => {
  _resetCredentialMetadataCacheForTests();
  mkdirSync(TEST_DIR, { recursive: true });
  setWritesFail(false);
  vault.clear();
  setSecureKeyAsync.mockClear();
  getSecureKeyAsync.mockClear();
  deleteSecureKeyAsync.mockClear();
});

afterEach(async () => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

// The awaited catalog write needs a live CES record backend: serve one over a
// real socket so seeded credentials persist through the production path.
const cesSession = startTestCesRecordServer();

afterEach(async () => {
  cesSession.records.clear();
  cesSession.failSet = false;
  if (!cesSession.listening) {
    await cesSession.start();
  }
  await cesRecordBackend.close();
});

describe("CLAUDE_OAUTH_CONFIG", () => {
  test("matches the verified endpoints, client id, and scope", () => {
    // The single literal pin for the endpoint. Every other test asserts
    // against CLAUDE_OAUTH_CONFIG.authorizeUrl, so an endpoint change edits
    // exactly this one value.
    expect(CLAUDE_OAUTH_CONFIG.authorizeUrl).toBe(
      "https://claude.com/cai/oauth/authorize",
    );
    expect(CLAUDE_OAUTH_CONFIG.tokenExchangeUrl).toBe(
      "https://platform.claude.com/v1/oauth/token",
    );
    expect(CLAUDE_OAUTH_CONFIG.clientId).toBe(
      "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    );
    expect(CLAUDE_OAUTH_CONFIG.scopes).toEqual(["user:inference"]);
    expect(CLAUDE_OAUTH_CONFIG.scopeSeparator).toBe(" ");
  });

  test("exposes the manual redirect URI", () => {
    expect(CLAUDE_MANUAL_REDIRECT_URI).toBe(
      "https://platform.claude.com/oauth/code/callback",
    );
  });
});

// ---------------------------------------------------------------------------
// buildClaudeAuthorizeUrl
// ---------------------------------------------------------------------------

describe("buildClaudeAuthorizeUrl", () => {
  test("produces a URL that parses back to the expected query params", () => {
    const redirectUri = "http://localhost:54545/callback";
    const url = buildClaudeAuthorizeUrl(redirectUri, {
      codeChallenge: "challenge-123",
      state: "state-abc",
    });

    const parsed = new URL(url);
    // The property under test is that the builder uses the configured
    // endpoint; the value itself is guarded by the literal pin above.
    expect(`${parsed.origin}${parsed.pathname}`).toBe(
      CLAUDE_OAUTH_CONFIG.authorizeUrl,
    );

    const params = parsed.searchParams;
    expect(params.get("response_type")).toBe("code");
    expect(params.get("client_id")).toBe(
      "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    );
    expect(params.get("redirect_uri")).toBe(redirectUri);
    expect(params.get("scope")).toBe("user:inference");
    expect(params.get("state")).toBe("state-abc");
    expect(params.get("code_challenge")).toBe("challenge-123");
    expect(params.get("code_challenge_method")).toBe("S256");
    // The manual flow's defining param: tells Claude to render `code#state`
    // on the callback page. Claude rejects a manual-redirect grant without it.
    expect(params.get("code")).toBe("true");
  });

  test("works with the manual redirect URI too", () => {
    const url = buildClaudeAuthorizeUrl(CLAUDE_MANUAL_REDIRECT_URI, {
      codeChallenge: "c",
      state: "s",
    });
    expect(new URL(url).searchParams.get("redirect_uri")).toBe(
      CLAUDE_MANUAL_REDIRECT_URI,
    );
  });
});

// ---------------------------------------------------------------------------
// parseManualClaudeCode
// ---------------------------------------------------------------------------

describe("parseManualClaudeCode", () => {
  test("round-trips `code#state`", () => {
    expect(parseManualClaudeCode("abc#xyz")).toEqual({
      code: "abc",
      state: "xyz",
    });
  });

  test("throws on input missing the `#` separator", () => {
    expect(() => parseManualClaudeCode("nohash")).toThrow();
  });
});

// ---------------------------------------------------------------------------
// storeAcpClaudeToken
// ---------------------------------------------------------------------------

describe("storeAcpClaudeToken", () => {
  test("writes the token to the acp/claude_oauth_token vault field", async () => {
    await storeAcpClaudeToken("sk-ant-oat-token");

    expect(setSecureKeyAsync).toHaveBeenCalledWith(
      ACCESS_KEY,
      "sk-ant-oat-token",
    );
    expect(vault.get(ACCESS_KEY)).toBe("sk-ant-oat-token");
  });

  test("persists refresh token and expiry from a Connect exchange", async () => {
    const before = Date.now();
    await storeAcpClaudeToken({
      accessToken: "sk-ant-oat-connected",
      refreshToken: "refresh-from-exchange",
      expiresIn: 28800,
    });
    const after = Date.now();

    expect(vault.get(ACCESS_KEY)).toBe("sk-ant-oat-connected");
    expect(vault.get(REFRESH_KEY)).toBe("refresh-from-exchange");
    expect(vault.get(DIGEST_KEY)).toBe(
      claudeTokenDigest("sk-ant-oat-connected"),
    );
    const expiresAt = Number(vault.get(EXPIRES_KEY));
    expect(expiresAt).toBeGreaterThanOrEqual(before + 28800 * 1000);
    expect(expiresAt).toBeLessThanOrEqual(after + 28800 * 1000);
  });

  test("clears companion fields when the exchange returns only an access token", async () => {
    vault.set(REFRESH_KEY, "stale-refresh");
    vault.set(EXPIRES_KEY, "1");
    vault.set(DIGEST_KEY, "stale-digest");

    await storeAcpClaudeToken({ accessToken: "sk-ant-oat-access-only" });

    expect(vault.get(ACCESS_KEY)).toBe("sk-ant-oat-access-only");
    expect(vault.has(REFRESH_KEY)).toBe(false);
    expect(vault.has(EXPIRES_KEY)).toBe(false);
    expect(vault.has(DIGEST_KEY)).toBe(false);
  });

  test("takes a domain-restricted credential from not-connected to connected", async () => {
    // Invariant: when the vault holds a usable token whose domain policy
    // makes the spawn read fail, the status check keeps the Connect card
    // offered, and completing Connect repairs the policy so the retry after
    // a successful sign-in succeeds. The per-shape repair details are covered
    // by the repairAcpSpawnPolicy suite in spawn-policy.test.ts.
    upsertCredentialMetadata(ACP_SERVICE, OAUTH_FIELD, {
      allowedTools: [ACP_SPAWN_TOOL],
      allowedDomains: ["api.anthropic.com"],
    });
    vault.set(ACCESS_KEY, "sk-ant-oat-token");
    expect(await hasAcpClaudeToken()).toBe(false);

    await storeAcpClaudeToken("sk-ant-oat-token");

    expect(await hasAcpClaudeToken()).toBe(true);
    expect(acpSpawnCredentialDenialReason(OAUTH_FIELD)).toBeUndefined();
  });

  test("throws when the secure store rejects the write", async () => {
    setWritesFail(true);

    await expect(storeAcpClaudeToken("sk-ant-oat-token")).rejects.toThrow(
      /Failed to store/,
    );
    expect(oauthMetadata()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// hasAcpClaudeToken
// ---------------------------------------------------------------------------

describe("hasAcpClaudeToken", () => {
  test("reads credential/acp/claude_oauth_token and reports true when present", async () => {
    vault.set(ACCESS_KEY, "sk-ant-oat-token");

    expect(await hasAcpClaudeToken()).toBe(true);
    expect(getSecureKeyAsync).toHaveBeenCalledWith(
      "credential/acp/claude_oauth_token",
    );
  });

  test("reports false when the vault field is absent", async () => {
    vault.delete(ACCESS_KEY); // absent field
    expect(await hasAcpClaudeToken()).toBe(false);
  });

  test("reports false for an empty stored value", async () => {
    vault.set(ACCESS_KEY, "");
    expect(await hasAcpClaudeToken()).toBe(false);
  });

  test("reports false for a legacy Anthropic API key so Connect stays offered", async () => {
    vault.set(ACCESS_KEY, "sk-ant-api03-legacy-bad-entry");
    expect(await hasAcpClaudeToken()).toBe(false);
  });

  test("reports true for metadata with an empty allowedTools (the spawn would grant acp_spawn)", async () => {
    // One allow-state case: the full policy matrix is guarded by the parity
    // suite in prepare-agent-env.test.ts and the tool-policy unit tests.
    upsertCredentialMetadata(ACP_SERVICE, OAUTH_FIELD, { allowedTools: [] });
    vault.set(ACCESS_KEY, "sk-ant-oat-token");

    expect(await hasAcpClaudeToken()).toBe(true);
  });

  test("reports false for a domain-restricted credential the broker refuses server-side", async () => {
    // acp_spawn is allowed, but a non-empty allowedDomains scopes the credential
    // to browser fills, so every spawn read is denied. The status check has to
    // see that too, otherwise the Connect card self-dismisses while acp_spawn
    // keeps failing with the missing-token marker.
    upsertCredentialMetadata(ACP_SERVICE, OAUTH_FIELD, {
      allowedTools: [ACP_SPAWN_TOOL],
      allowedDomains: ["api.anthropic.com"],
    });
    vault.set(ACCESS_KEY, "sk-ant-oat-token");

    expect(await hasAcpClaudeToken()).toBe(false);
  });

  test("writes nothing to the metadata store (the status route is a GET)", async () => {
    upsertCredentialMetadata(ACP_SERVICE, OAUTH_FIELD, { allowedTools: [] });
    vault.set(ACCESS_KEY, "sk-ant-oat-token");
    const before = oauthMetadata();

    await hasAcpClaudeToken();

    expect(oauthMetadata()).toEqual(before);
  });

  test("creates no metadata when there is none to begin with", async () => {
    vault.set(ACCESS_KEY, "sk-ant-oat-token");

    await hasAcpClaudeToken();

    expect(oauthMetadata()).toBeUndefined();
  });

  test("reports true for an expired token that still has a refresh token", async () => {
    vault.set(ACCESS_KEY, "sk-ant-oat-expired-renewable");
    vault.set(REFRESH_KEY, "refresh-still-good");
    vault.set(EXPIRES_KEY, String(Date.now() - 1000));

    expect(await hasAcpClaudeToken()).toBe(true);
  });

  test("reports false for an expired token with no refresh token", async () => {
    vault.set(ACCESS_KEY, "sk-ant-oat-expired-dead");
    vault.set(EXPIRES_KEY, String(Date.now() - 1000));

    expect(await hasAcpClaudeToken()).toBe(false);
  });

  test("reports true for a token with no recorded expiry (legacy access-token-only)", async () => {
    vault.set(ACCESS_KEY, "sk-ant-oat-legacy");

    expect(await hasAcpClaudeToken()).toBe(true);
    expect(await isAcpClaudeTokenExpiring()).toBe(false);
  });

  test("reports false when only leftover refresh material remains", async () => {
    vault.set(REFRESH_KEY, "refresh-leftover");
    vault.set(EXPIRES_KEY, String(Date.now() - 1000));

    expect(await hasAcpClaudeToken()).toBe(false);
  });

  test("reports true for a pasted token whose leftover expiry describes a previous token", async () => {
    vault.set(ACCESS_KEY, "sk-ant-oat-pasted");
    vault.set(REFRESH_KEY, "refresh-previous");
    vault.set(EXPIRES_KEY, String(Date.now() - 1000));
    vault.set(DIGEST_KEY, claudeTokenDigest("sk-ant-oat-previous"));

    expect(await hasAcpClaudeToken()).toBe(true);
  });
});

describe("persistRefreshedAcpClaudeTokens", () => {
  test("writes a rotated refresh token and new expiry without touching policy", async () => {
    upsertCredentialMetadata(ACP_SERVICE, OAUTH_FIELD, {
      allowedTools: ["some_other_tool"],
    });
    vault.set(ACCESS_KEY, "sk-ant-oat-current");
    vault.set(REFRESH_KEY, "refresh-expected");
    vault.set(DIGEST_KEY, claudeTokenDigest("sk-ant-oat-current"));
    const before = Date.now();

    await persistRefreshedAcpClaudeTokens(
      {
        accessToken: "sk-ant-oat-refreshed",
        refreshToken: "refresh-rotated",
        expiresIn: 3600,
      },
      "refresh-expected",
    );

    expect(vault.get(ACCESS_KEY)).toBe("sk-ant-oat-refreshed");
    expect(vault.get(REFRESH_KEY)).toBe("refresh-rotated");
    expect(vault.get(DIGEST_KEY)).toBe(
      claudeTokenDigest("sk-ant-oat-refreshed"),
    );
    const expiresAt = Number(vault.get(EXPIRES_KEY));
    expect(expiresAt).toBeGreaterThanOrEqual(before + 3600 * 1000);
    expect(oauthMetadata()?.allowedTools).toEqual(["some_other_tool"]);
  });

  test("keeps the stored refresh token when the response omits a new one", async () => {
    vault.set(ACCESS_KEY, "sk-ant-oat-current");
    vault.set(REFRESH_KEY, "refresh-kept");
    vault.set(DIGEST_KEY, claudeTokenDigest("sk-ant-oat-current"));

    await persistRefreshedAcpClaudeTokens(
      {
        accessToken: "sk-ant-oat-refreshed",
        expiresIn: 3600,
      },
      "refresh-kept",
    );

    expect(vault.get(ACCESS_KEY)).toBe("sk-ant-oat-refreshed");
    expect(vault.get(REFRESH_KEY)).toBe("refresh-kept");
  });

  test("refuses to persist when the stored refresh token no longer matches", async () => {
    vault.set(ACCESS_KEY, "sk-ant-oat-current");
    vault.set(REFRESH_KEY, "refresh-current");
    vault.set(EXPIRES_KEY, "999");

    const persisted = await persistRefreshedAcpClaudeTokens(
      {
        accessToken: "sk-ant-oat-stale",
        refreshToken: "refresh-stale-rotated",
        expiresIn: 3600,
      },
      "refresh-old",
    );

    expect(persisted).toBe(false);
    expect(vault.get(ACCESS_KEY)).toBe("sk-ant-oat-current");
    expect(vault.get(REFRESH_KEY)).toBe("refresh-current");
    expect(vault.get(EXPIRES_KEY)).toBe("999");
  });

  test("refuses to persist when the access token is no longer stored", async () => {
    vault.set(REFRESH_KEY, "refresh-leftover");
    vault.set(EXPIRES_KEY, "111");

    const persisted = await persistRefreshedAcpClaudeTokens(
      {
        accessToken: "sk-ant-oat-resurrected",
        refreshToken: "refresh-rotated",
        expiresIn: 3600,
      },
      "refresh-leftover",
    );

    expect(persisted).toBe(false);
    expect(vault.has(ACCESS_KEY)).toBe(false);
    expect(vault.get(REFRESH_KEY)).toBe("refresh-leftover");
    expect(vault.get(EXPIRES_KEY)).toBe("111");
  });

  test("refuses to persist when the access token is not the one the refresh material was written with", async () => {
    vault.set(ACCESS_KEY, "sk-ant-oat-pasted");
    vault.set(REFRESH_KEY, "refresh-previous");
    vault.set(EXPIRES_KEY, "111");
    vault.set(DIGEST_KEY, claudeTokenDigest("sk-ant-oat-previous"));

    const persisted = await persistRefreshedAcpClaudeTokens(
      {
        accessToken: "sk-ant-oat-overwritten",
        refreshToken: "refresh-rotated",
        expiresIn: 3600,
      },
      "refresh-previous",
    );

    expect(persisted).toBe(false);
    expect(vault.get(ACCESS_KEY)).toBe("sk-ant-oat-pasted");
    expect(vault.get(REFRESH_KEY)).toBe("refresh-previous");
    expect(vault.get(EXPIRES_KEY)).toBe("111");
  });
});

describe("clearAcpClaudeRefreshToken", () => {
  test("leaves the stored refresh token when it no longer matches the rejected one", async () => {
    vault.set(REFRESH_KEY, "refresh-current");

    await clearAcpClaudeRefreshToken("refresh-old");

    expect(vault.get(REFRESH_KEY)).toBe("refresh-current");
  });
});

describe("forgetAcpClaudeRenewalStateIfUnbound", () => {
  test("clears leftover renewal fields after the access token was replaced", async () => {
    vault.set(ACCESS_KEY, "sk-ant-oat-pasted");
    vault.set(REFRESH_KEY, "stale-refresh");
    vault.set(EXPIRES_KEY, "111");
    vault.set(DIGEST_KEY, claudeTokenDigest("sk-ant-oat-previous"));

    await forgetAcpClaudeRenewalStateIfUnbound();

    expect(vault.get(ACCESS_KEY)).toBe("sk-ant-oat-pasted");
    expect(vault.has(REFRESH_KEY)).toBe(false);
    expect(vault.has(EXPIRES_KEY)).toBe(false);
    expect(vault.has(DIGEST_KEY)).toBe(false);
  });

  test("keeps renewal fields when they still describe the stored access token", async () => {
    vault.set(ACCESS_KEY, "sk-ant-oat-current");
    vault.set(REFRESH_KEY, "keep-refresh");
    vault.set(EXPIRES_KEY, "222");
    vault.set(DIGEST_KEY, claudeTokenDigest("sk-ant-oat-current"));

    await forgetAcpClaudeRenewalStateIfUnbound();

    expect(vault.get(REFRESH_KEY)).toBe("keep-refresh");
    expect(vault.get(EXPIRES_KEY)).toBe("222");
    expect(vault.get(DIGEST_KEY)).toBe(claudeTokenDigest("sk-ant-oat-current"));
  });
});

describe("storeAcpClaudeToken: retiring the card registry", () => {
  test("clears the registry after the policy repair, not before it", () => {
    // The write happens first and the policy repair second, so at the moment
    // the credential seam asks, a token whose `acp_spawn` read is denied is
    // not usable and nothing is retired. The repair on the next line is what
    // makes it usable, so the notification has to run again after it.
    upsertCredentialMetadata(ACP_SERVICE, OAUTH_FIELD, {
      allowedTools: ["some_other_tool"],
      allowedDomains: [],
    });
    expect(acpSpawnCredentialDenialReason(OAUTH_FIELD)).toBeDefined();
    markAcpConnectCardRaised("conv-with-card");
    vault.set(ACCESS_KEY, "sk-ant-oat-token");

    return storeAcpClaudeToken("sk-ant-oat-token")
      .then(settleNotification)
      .then(() => {
        expect(acpSpawnCredentialDenialReason(OAUTH_FIELD)).toBeUndefined();
        expect(hasAcpConnectCardRaised("conv-with-card")).toBe(false);
      });
  });

  test("leaves the registry alone when the stored value is unusable", () => {
    // A bulk restore can land an api-key-shaped value. The marker comparison
    // keeps the card up for that reason, so forgetting the registry would open
    // the second prompt it exists to suppress.
    markAcpConnectCardRaised("conv-keeps-card");
    vault.set(ACCESS_KEY, "sk-ant-api-key-shaped");

    return storeAcpClaudeToken("sk-ant-api-key-shaped")
      .then(settleNotification)
      .then(() => {
        expect(hasAcpConnectCardRaised("conv-keeps-card")).toBe(true);
      });
  });
});

describe("storeAcpClaudeToken: a re-written rejected token retires nothing", () => {
  test("keeps the registry entry while the marker still stands", () => {
    // A bulk restore can store the very token Claude rejected. It passes the
    // shape and policy checks, so usability says yes, but nothing about the
    // failure changed: the snapshot goes on serving that marker and the card
    // stays up. Forgetting the entry would open a second prompt beside it.
    clearHistory();
    const token = "sk-ant-oat-still-rejected";
    vault.set(ACCESS_KEY, token);
    insertHistoryRow({
      id: "run-still-rejected",
      parentConversationId: "conv-still-broken",
      status: "failed",
      authErrorCode: "acp_claude_auth_required",
      authErrorCredential: claudeTokenDigest(token),
    });
    markAcpConnectCardRaised("conv-still-broken");

    return storeAcpClaudeToken(token)
      .then(settleNotification)
      .then(() => {
        expect(hasAcpConnectCardRaised("conv-still-broken")).toBe(true);
      });
  });

  test("drops it once a different token makes the marker stale", () => {
    clearHistory();
    vault.set(ACCESS_KEY, "sk-ant-oat-replacement");
    insertHistoryRow({
      id: "run-repaired",
      parentConversationId: "conv-repaired",
      status: "failed",
      authErrorCode: "acp_claude_auth_required",
      authErrorCredential: claudeTokenDigest("sk-ant-oat-old-rejected"),
    });
    markAcpConnectCardRaised("conv-repaired");

    return storeAcpClaudeToken("sk-ant-oat-replacement")
      .then(settleNotification)
      .then(() => {
        expect(hasAcpConnectCardRaised("conv-repaired")).toBe(false);
      });
  });
});

describe("acpConnectCardStillWarranted", () => {
  test("a mid-run card stands while its marker names the credential in use", () => {
    clearHistory();
    const token = "sk-ant-oat-in-use";
    vault.set(ACCESS_KEY, token);
    insertHistoryRow({
      id: "run-warranted",
      parentConversationId: "conv-warranted",
      status: "failed",
      authErrorCode: "acp_claude_auth_required",
      authErrorCredential: claudeTokenDigest(token),
    });

    return acpConnectCardStillWarranted("conv-warranted").then((warranted) => {
      expect(warranted).toBe(true);
    });
  });

  test("a mid-run card falls once a different token is stored", () => {
    // The repair need not be a credential write: editing the agent's
    // configured token moves this answer too, which is why it is asked rather
    // than remembered.
    clearHistory();
    vault.set(ACCESS_KEY, "sk-ant-oat-replacement");
    insertHistoryRow({
      id: "run-repaired",
      parentConversationId: "conv-repaired-warrant",
      status: "failed",
      authErrorCode: "acp_claude_auth_required",
      authErrorCredential: claudeTokenDigest("sk-ant-oat-old"),
    });

    return acpConnectCardStillWarranted("conv-repaired-warrant").then(
      (warranted) => {
        expect(warranted).toBe(false);
      },
    );
  });

  test("a pre-spawn card stands while there is no usable token", () => {
    // The missing-token path has no session to record a marker on, so the
    // absence of one says nothing; what keeps its card meaningful is that a
    // spawn still has nothing to authenticate with.
    clearHistory();
    vault.delete(ACCESS_KEY); // absent field

    return acpConnectCardStillWarranted("conv-no-token").then((warranted) => {
      expect(warranted).toBe(true);
    });
  });

  test("a pre-spawn card falls once a usable token exists", () => {
    clearHistory();
    vault.set(ACCESS_KEY, "sk-ant-oat-now-present");

    return acpConnectCardStillWarranted("conv-no-marker").then((warranted) => {
      expect(warranted).toBe(false);
    });
  });
});

describe("acpConnectCardStillWarranted: a pre-spawn card and configured tokens", () => {
  test("falls once the agent's configured token supplies a credential", () => {
    // Repairing by setting `acp.agents.<id>.env.CLAUDE_CODE_OAUTH_TOKEN` never
    // touches the vault, so asking the vault would call this card warranted
    // forever even though the next spawn authenticates fine.
    clearHistory();
    vault.delete(ACCESS_KEY); // absent field
    acpConfig.setConfig({
      agents: {
        claude: {
          command: "claude-agent-acp",
          args: [],
          env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-from-config" },
        },
      },
    });
    markAcpConnectCardRaised("conv-config-repair", "claude");

    return acpConnectCardStillWarranted("conv-config-repair").then(
      (warranted) => {
        expect(warranted).toBe(false);
      },
    );
  });

  test("stands while neither config nor the vault offers one", () => {
    clearHistory();
    vault.delete(ACCESS_KEY); // absent field
    acpConfig.setConfig({ agents: {} });
    markAcpConnectCardRaised("conv-still-nothing", "claude");

    return acpConnectCardStillWarranted("conv-still-nothing").then(
      (warranted) => {
        expect(warranted).toBe(true);
      },
    );
  });
});

describe("acpConnectCardStillWarranted: a resolved credential Claude already refused", () => {
  test("stands while the only credential a spawn would pick is the refused one", () => {
    // Standing down needs a replacement to stand down *to*. With none stored,
    // the resolver still reports the refused configured token, and the next
    // spawn rejects it exactly as this one did. Reading that as repaired drops
    // the card and lets a second prompt open beside it.
    clearHistory();
    const token = "sk-ant-oat-config-refused";
    vault.delete(ACCESS_KEY); // absent field
    acpConfig.setConfig({
      agents: {
        claude: {
          command: "claude-agent-acp",
          args: [],
          env: { CLAUDE_CODE_OAUTH_TOKEN: token },
        },
      },
    });
    noteClaudeTokenRefused(claudeTokenDigest(token), 1000);
    markAcpConnectCardRaised("conv-refused-config", "claude");

    return acpConnectCardStillWarranted("conv-refused-config").then(
      (warranted) => {
        expect(warranted).toBe(true);
      },
    );
  });

  test("falls once the resolved credential is one Claude has not refused", () => {
    clearHistory();
    vault.delete(ACCESS_KEY); // absent field
    acpConfig.setConfig({
      agents: {
        claude: {
          command: "claude-agent-acp",
          args: [],
          env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-config-fresh" },
        },
      },
    });
    markAcpConnectCardRaised("conv-fresh-config", "claude");

    return acpConnectCardStillWarranted("conv-fresh-config").then(
      (warranted) => {
        expect(warranted).toBe(false);
      },
    );
  });
});

describe("conversationHasCurrentAcpMarker", () => {
  const REFUSED = claudeTokenDigest("sk-ant-oat-refused");

  beforeEach(() => {
    clearHistory();
    // Earlier describes configure a `claude` agent; the scan resolves the
    // credential a spawn would pick, and that config would answer for the
    // helper's default agent. These cases want a resolver with no config.
    acpConfig.setConfig({ agents: {} });
  });

  test("false for a conversation that has never failed", async () => {
    expect(await conversationHasCurrentAcpMarker("conv-clean")).toBe(false);
  });

  test("true while a marker names the credential a spawn would resolve", async () => {
    // No vault token in this suite, so the resolver reports none and the
    // comparison treats an unknown as no evidence of repair.
    insertHistoryRow({
      id: "run-marked",
      parentConversationId: "conv-marked",
      status: "failed",
      authErrorCode: "acp_claude_auth_required",
      authErrorCredential: REFUSED,
    });

    expect(await conversationHasCurrentAcpMarker("conv-marked")).toBe(true);
  });

  test("false for a conversation whose rows carry no marker", async () => {
    insertHistoryRow({
      id: "run-plain",
      parentConversationId: "conv-plain",
      status: "completed",
    });

    expect(await conversationHasCurrentAcpMarker("conv-plain")).toBe(false);
  });

  test("scoped to its own conversation", async () => {
    insertHistoryRow({
      id: "run-elsewhere",
      parentConversationId: "conv-other",
      status: "failed",
      authErrorCode: "acp_claude_auth_required",
      authErrorCredential: REFUSED,
    });

    expect(await conversationHasCurrentAcpMarker("conv-asked-about")).toBe(
      false,
    );
  });
});
