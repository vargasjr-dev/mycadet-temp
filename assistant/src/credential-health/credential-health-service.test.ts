import { beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { useOAuthConnections } from "../__tests__/helpers/oauth-connections.js";
import { useFaultableSecureKeyMap } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { mockHttp } from "../__tests__/requests-mock.js";
import { setCloudAssistantId } from "../config/env.js";
import { getDb } from "../persistence/db-connection.js";
import {
  oauthConnections,
  oauthProviders,
} from "../persistence/schema/oauth.js";
import { _resetRefreshBreakers } from "../security/token-manager.js";

// ── Mutable state for mocks ──────────────────────────────────────────

const { app } = useOAuthConnections();
const secureKeyHandle = useFaultableSecureKeyMap();
const secureKeyValues = secureKeyHandle.store;

let mockFetchResponse: { ok: boolean; status: number } = {
  ok: true,
  status: 200,
};
let mockFetchThrows = false;

type RefreshOutcome = "ok" | "refresh_failed";
let mockRefreshOutcome: RefreshOutcome = "ok";

let assistantKeyVerdict: "valid" | "rejected" | "unknown" = "valid";

const {
  checkAllCredentials,
  checkAssistantApiKey,
  checkCredentialForProvider,
  _setFetchFn,
} = await import("./credential-health-service.js");

_setFetchFn(async () => {
  if (mockFetchThrows) {
    throw new Error("Network error");
  }
  return new Response(null, { status: mockFetchResponse.status });
});

// ── Helpers ──────────────────────────────────────────────────────────

function addProvider(
  provider: string,
  opts?: {
    defaultScopes?: string[];
    pingUrl?: string | null;
    pingMethod?: string | null;

    authorizeParams?: Record<string, string>;
  },
) {
  app(provider, "app-" + provider, "client");
  secureKeyValues.set("oauth_app/app-" + provider + "/client_secret", "secret");
  getDb()
    .update(oauthProviders)
    .set({
      provider,
      defaultScopes: JSON.stringify(opts?.defaultScopes ?? []),
      authorizeParams: opts?.authorizeParams
        ? JSON.stringify(opts.authorizeParams)
        : null,
      scopeSeparator: " ",
      pingUrl: opts?.pingUrl ?? null,
      pingMethod: opts?.pingMethod ?? null,
      pingHeaders: null,
      pingBody: null,
    })
    .where(eq(oauthProviders.provider, provider))
    .run();
}

function addConnection(
  provider: string,
  id: string,
  opts?: {
    expiresAt?: number | null;
    hasRefreshToken?: boolean;
    grantedScopes?: string[];
    accountInfo?: string | null;
  },
) {
  getDb()
    .insert(oauthConnections)
    .values({
      createdAt: 1,
      updatedAt: 1,
      oauthAppId: "app-" + provider,
      id,
      provider,
      accountInfo: opts?.accountInfo ?? `user@${provider}.com`,
      grantedScopes: JSON.stringify(opts?.grantedScopes ?? []),
      expiresAt: opts?.expiresAt ?? null,
      hasRefreshToken: opts?.hasRefreshToken ? 1 : 0,
      status: "active",
    })
    .run();
  if (opts?.hasRefreshToken) {
    secureKeyValues.set(
      "oauth_connection/" + id + "/refresh_token",
      "refresh-token",
    );
  }
}

function setToken(connectionId: string, token = "mock-token") {
  secureKeyValues.set(`oauth_connection/${connectionId}/access_token`, token);
}

function markUnreachable(key: string) {
  secureKeyHandle.setUnreachableKey(key);
}

// ── Tests ────────────────────────────────────────────────────────────

describe("credential-health-service", () => {
  beforeEach(() => {
    secureKeyValues.clear();
    secureKeyHandle.setUnreachableKey(undefined);
    getDb().delete(oauthProviders).run();
    _resetRefreshBreakers();
    setConfig("cloud", { baseUrl: "https://platform.test" });
    const http = mockHttp();
    http.on("oauth2.googleapis.com/token", () =>
      mockRefreshOutcome === "refresh_failed"
        ? Response.json({ error: "invalid_grant" }, { status: 401 })
        : { access_token: "refreshed", expires_in: 3600 },
    );
    http.on(
      "/v1/assistants/",
      () =>
        new Response(null, {
          status:
            assistantKeyVerdict === "valid"
              ? 200
              : assistantKeyVerdict === "rejected"
                ? 401
                : 500,
        }),
    );
    mockFetchResponse = { ok: true, status: 200 };
    mockFetchThrows = false;
    mockRefreshOutcome = "ok";
    assistantKeyVerdict = "valid";

    setCloudAssistantId(undefined);
  });

  test("returns empty report when no providers exist", async () => {
    const report = await checkAllCredentials();
    expect(report.results).toHaveLength(0);
    expect(report.unhealthy).toHaveLength(0);
    expect(report.checkedAt).toBeGreaterThan(0);
  });

  test("returns empty report when provider has no connections", async () => {
    addProvider("google");
    const report = await checkAllCredentials();
    expect(report.results).toHaveLength(0);
    expect(report.unhealthy).toHaveLength(0);
  });

  test("returns healthy for connection with valid token and future expiry", async () => {
    addProvider("google");
    addConnection("google", "conn-1", {
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000, // 30 days
      hasRefreshToken: true,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    expect(report.results).toHaveLength(1);
    expect(report.results[0]!.status).toBe("healthy");
    expect(report.unhealthy).toHaveLength(0);
  });

  test("returns missing_token when no access token in secure storage", async () => {
    addProvider("google");
    addConnection("google", "conn-1");
    // Don't set token

    const report = await checkAllCredentials();
    expect(report.results).toHaveLength(1);
    expect(report.results[0]!.status).toBe("missing_token");
    expect(report.results[0]!.canAutoRecover).toBe(false);
    expect(report.unhealthy).toHaveLength(1);
  });

  test("returns unreachable when credential backend is unreachable", async () => {
    addProvider("google");
    addConnection("google", "conn-1");
    // Don't set token, but mark the path as unreachable
    markUnreachable("oauth_connection/conn-1/access_token");

    const report = await checkAllCredentials();
    expect(report.results).toHaveLength(1);
    expect(report.results[0]!.status).toBe("unreachable");
    expect(report.results[0]!.canAutoRecover).toBe(true);
    expect(report.unhealthy).toHaveLength(1);
  });

  test("returns missing_token (not unreachable) when backend is reachable but token absent", async () => {
    addProvider("google");
    addConnection("google", "conn-1");
    // Don't set token, don't mark unreachable — genuinely missing

    const report = await checkAllCredentials();
    expect(report.results).toHaveLength(1);
    expect(report.results[0]!.status).toBe("missing_token");
    expect(report.results[0]!.canAutoRecover).toBe(false);
  });

  test("returns expired when token is past expiresAt without refresh token", async () => {
    addProvider("google");
    addConnection("google", "conn-1", {
      expiresAt: Date.now() - 60_000, // 1 minute ago
      hasRefreshToken: false,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    expect(report.results[0]!.status).toBe("expired");
    expect(report.results[0]!.canAutoRecover).toBe(false);
  });

  test("returns healthy when expired token has a refresh token, no ping URL, and refresh succeeds via the ping path", async () => {
    // Without a pingUrl there's no opportunity to exercise the refresh —
    // the connection is reported as healthy on the trust that the next
    // real API call will refresh transparently. This matches the contract
    // for connections that have a refresh token but no liveness endpoint.
    addProvider("google"); // no pingUrl
    addConnection("google", "conn-1", {
      expiresAt: Date.now() - 60_000, // 1 minute ago
      hasRefreshToken: true,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    expect(report.results[0]!.status).toBe("healthy");
    expect(report.results[0]!.canAutoRecover).toBe(true);
  });

  test("expired BYO token + successful refresh + 200 ping → healthy", async () => {
    mockFetchResponse = { ok: true, status: 200 };
    addProvider("google", {
      pingUrl: "https://www.googleapis.com/oauth2/v2/userinfo",
    });
    addConnection("google", "conn-1", {
      expiresAt: Date.now() - 60_000,
      hasRefreshToken: true,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    expect(report.results[0]!.status).toBe("healthy");
  });

  test("expired BYO token + refresh fails (revoked refresh token) → revoked", async () => {
    mockRefreshOutcome = "refresh_failed";
    addProvider("google", {
      pingUrl: "https://www.googleapis.com/oauth2/v2/userinfo",
    });
    addConnection("google", "conn-1", {
      expiresAt: Date.now() - 60_000,
      hasRefreshToken: true,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    expect(report.results[0]!.status).toBe("revoked");
    expect(report.results[0]!.canAutoRecover).toBe(false);
  });

  test("BYO ping that still returns 401 after a refresh attempt → revoked", async () => {
    // Refresh succeeds (mockRefreshOutcome stays "ok") but the upstream
    // still returns 401 — the token was genuinely revoked by the provider.
    mockFetchResponse = { ok: false, status: 401 };
    addProvider("google", {
      pingUrl: "https://www.googleapis.com/oauth2/v2/userinfo",
    });
    addConnection("google", "conn-1", {
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      hasRefreshToken: true,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    expect(report.results[0]!.status).toBe("revoked");
    expect(report.results[0]!.details).toContain("after a refresh attempt");
  });

  test("returns expiring when token expires within 7 days without refresh token", async () => {
    addProvider("google");
    addConnection("google", "conn-1", {
      expiresAt: Date.now() + 3 * 24 * 60 * 60 * 1000, // 3 days from now
      hasRefreshToken: false,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    expect(report.results[0]!.status).toBe("expiring");
    expect(report.results[0]!.canAutoRecover).toBe(false);
  });

  test("returns healthy when token expires within 7 days but has refresh token", async () => {
    addProvider("google");
    addConnection("google", "conn-1", {
      expiresAt: Date.now() + 3 * 24 * 60 * 60 * 1000, // 3 days from now
      hasRefreshToken: true,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    expect(report.results[0]!.status).toBe("healthy");
  });

  test("returns missing_scopes when grantedScopes is subset of defaultScopes", async () => {
    addProvider("scope-test", {
      defaultScopes: ["chat:write", "channels:read", "im:write"],
    });
    addConnection("scope-test", "conn-1", {
      grantedScopes: ["chat:write"],
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    expect(report.results[0]!.status).toBe("missing_scopes");
    expect(report.results[0]!.missingScopes).toEqual([
      "channels:read",
      "im:write",
    ]);
    expect(report.results[0]!.canAutoRecover).toBe(false);
  });

  test("measures a user-token grant against user_scope, not the bot scopes", async () => {
    // Slack issues two grants from one authorization and the stored token is
    // the user one, so its grant is compared against `user_scope`. Measuring
    // it against the bot `scope` parameter reports scopes that grant can never
    // hold: `channels:join` is bot-only and is never requested for the user.
    addProvider("scope-test", {
      defaultScopes: ["channels:join", "chat:write", "search:read"],
      authorizeParams: { user_scope: "chat:write,search:read" },
    });
    addConnection("scope-test", "conn-1", {
      grantedScopes: ["chat:write", "search:read"],
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    expect(report.results[0]!.status).not.toBe("missing_scopes");
    expect(report.results[0]!.missingScopes).toEqual([]);
  });

  test("still reports a user scope the installer did not grant", async () => {
    // Sensitivity check for the test above: comparing against `user_scope`
    // must keep catching a genuinely declined user scope, not pass everything.
    addProvider("scope-test", {
      defaultScopes: ["channels:join", "chat:write", "search:read"],
      authorizeParams: { user_scope: "chat:write,search:read" },
    });
    addConnection("scope-test", "conn-1", {
      grantedScopes: ["chat:write"],
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    expect(report.results[0]!.status).toBe("missing_scopes");
    expect(report.results[0]!.missingScopes).toEqual(["search:read"]);
  });

  test("returns revoked when ping returns 401", async () => {
    mockFetchResponse = { ok: false, status: 401 };
    addProvider("google", {
      pingUrl: "https://www.googleapis.com/oauth2/v2/userinfo",
    });
    addConnection("google", "conn-1", {
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    expect(report.results[0]!.status).toBe("revoked");
    expect(report.results[0]!.canAutoRecover).toBe(false);
  });

  test("returns ping_failed on non-auth ping error", async () => {
    mockFetchResponse = { ok: false, status: 500 };
    addProvider("google", {
      pingUrl: "https://www.googleapis.com/oauth2/v2/userinfo",
    });
    addConnection("google", "conn-1", {
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    expect(report.results[0]!.status).toBe("ping_failed");
  });

  test("returns ping_failed on network error (does not throw)", async () => {
    mockFetchThrows = true;
    addProvider("google", {
      pingUrl: "https://www.googleapis.com/oauth2/v2/userinfo",
    });
    addConnection("google", "conn-1", {
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    setToken("conn-1");

    const report = await checkAllCredentials();
    // Network error -> ping_failed (non-auth), not an exception
    expect(report.results[0]!.status).toBe("ping_failed");
  });

  test("checks multiple providers and connections", async () => {
    addProvider("google");
    addProvider("scope-test", {
      defaultScopes: ["chat:write", "channels:read"],
    });

    addConnection("google", "conn-g1");
    setToken("conn-g1");
    addConnection("scope-test", "conn-s1", {
      grantedScopes: ["chat:write", "channels:read"],
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    setToken("conn-s1");

    const report = await checkAllCredentials();
    expect(report.results).toHaveLength(2);

    const google = report.results.find((r) => r.provider === "google");
    const slack = report.results.find((r) => r.provider === "scope-test");

    // Google: token set, no expiry -> healthy
    expect(google!.status).toBe("healthy");
    // Slack: all scopes present, valid token -> healthy
    expect(slack!.status).toBe("healthy");
  });

  describe("manual-token providers", () => {
    // slack_channel and telegram store their primary access token at
    // credential/<provider>/bot_token rather than at
    // oauth_connection/<id>/access_token. The health check must resolve the
    // provider-specific path via manualTokenAccessCredentialKey — otherwise
    // every manual-token connection gets flagged as missing_token and ends
    // up in the heartbeat <credential-status> block even when credentials
    // are valid.

    test("slack_channel is healthy when bot_token is present and ping succeeds", async () => {
      addProvider("slack_channel", {
        pingUrl: "https://slack.com/api/auth.test",
      });
      addConnection("slack_channel", "conn-slack", {
        expiresAt: null,
        hasRefreshToken: false,
        grantedScopes: [],
      });
      secureKeyValues.set("credential/slack_channel/bot_token", "xoxb-valid");

      const report = await checkAllCredentials();
      expect(report.results).toHaveLength(1);
      expect(report.results[0]!.status).toBe("healthy");
      expect(report.unhealthy).toHaveLength(0);
    });

    test("slack_channel is missing_token when bot_token is absent, even if OAuth access-token path is populated", async () => {
      addProvider("slack_channel", {
        pingUrl: "https://slack.com/api/auth.test",
      });
      addConnection("slack_channel", "conn-slack", {
        expiresAt: null,
        hasRefreshToken: false,
        grantedScopes: [],
      });
      // Write to the OAuth access-token path — this must be IGNORED for
      // manual-token providers, otherwise the fix isn't routing correctly.
      secureKeyValues.set(
        "oauth_connection/conn-slack/access_token",
        "should-be-ignored",
      );

      const report = await checkAllCredentials();
      expect(report.results[0]!.status).toBe("missing_token");
    });

    test("telegram resolves to credential/telegram/bot_token", async () => {
      addProvider("telegram");
      addConnection("telegram", "conn-tg", {
        expiresAt: null,
        hasRefreshToken: false,
        grantedScopes: [],
      });
      secureKeyValues.set("credential/telegram/bot_token", "telegram-token");

      const report = await checkAllCredentials();
      expect(report.results[0]!.status).toBe("healthy");
    });

    test("slack_channel returns unreachable when credential backend is down", async () => {
      addProvider("slack_channel", {
        pingUrl: "https://slack.com/api/auth.test",
      });
      addConnection("slack_channel", "conn-slack", {
        expiresAt: null,
        hasRefreshToken: false,
        grantedScopes: [],
      });
      // Don't set token, mark the manual-token path as unreachable
      markUnreachable("credential/slack_channel/bot_token");

      const report = await checkAllCredentials();
      expect(report.results).toHaveLength(1);
      expect(report.results[0]!.status).toBe("unreachable");
      expect(report.results[0]!.canAutoRecover).toBe(true);
    });

    test("telegram returns unreachable when credential backend is down", async () => {
      addProvider("telegram");
      addConnection("telegram", "conn-tg", {
        expiresAt: null,
        hasRefreshToken: false,
        grantedScopes: [],
      });
      // Don't set token, mark the manual-token path as unreachable
      markUnreachable("credential/telegram/bot_token");

      const report = await checkAllCredentials();
      expect(report.results).toHaveLength(1);
      expect(report.results[0]!.status).toBe("unreachable");
      expect(report.results[0]!.canAutoRecover).toBe(true);
    });
  });

  describe("checkCredentialForProvider", () => {
    test("returns null when no connections exist", async () => {
      const result = await checkCredentialForProvider("google");
      expect(result).toBeNull();
    });

    test("returns health result for the most recent connection", async () => {
      addProvider("google");
      addConnection("google", "conn-1", {
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      });
      setToken("conn-1");

      const result = await checkCredentialForProvider("google");
      expect(result).not.toBeNull();
      expect(result!.status).toBe("healthy");
      expect(result!.connectionId).toBe("conn-1");
    });

    test("returns unhealthy for missing token", async () => {
      addProvider("google");
      addConnection("google", "conn-1");

      const result = await checkCredentialForProvider("google");
      expect(result!.status).toBe("missing_token");
    });
  });

  describe("cloud assistant credential", () => {
    const KEY = "credential/cadet/assistant_api_key";

    // Checked directly rather than through `checkAllCredentials`: the cloud
    // credential is not enrolled in the heartbeat pass yet, because the alert
    // that pass raises has nowhere to send the reader until the notification
    // carries the repair.
    const assistantKeyResult = checkAssistantApiKey;

    test("is not reported when the workspace was never connected", async () => {
      expect(await assistantKeyResult()).toBeNull();
    });

    test("is missing_token when a cloud identity exists without a key", async () => {
      setCloudAssistantId("11111111-2222-4333-8444-555555555555");

      const result = await assistantKeyResult();
      expect(result!.status).toBe("missing_token");
      expect(result!.canAutoRecover).toBe(true);
    });

    test("is healthy when the cloud accepts the stored key", async () => {
      setCloudAssistantId("11111111-2222-4333-8444-555555555555");
      secureKeyValues.set(KEY, "stored-key");
      assistantKeyVerdict = "valid";

      expect((await assistantKeyResult())!.status).toBe("healthy");
    });

    test("is revoked when the cloud rejects the stored key", async () => {
      setCloudAssistantId("11111111-2222-4333-8444-555555555555");
      secureKeyValues.set(KEY, "stored-key");
      assistantKeyVerdict = "rejected";

      const result = await assistantKeyResult();
      expect(result!.status).toBe("revoked");
      // Recovery needs a signed-in client to rotate the key, but no
      // re-authorization from the user.
      expect(result!.canAutoRecover).toBe(true);
    });

    // The anti-churn invariant: only a settled rejection may read as revoked,
    // because `revoked` is what drives a rotation. An unsettled answer (server
    // error, transport failure) must degrade to `unreachable`, which the
    // heartbeat drops before notifying.
    test("an unsettled platform answer is unreachable, never revoked", async () => {
      setCloudAssistantId("11111111-2222-4333-8444-555555555555");
      secureKeyValues.set(KEY, "stored-key");
      assistantKeyVerdict = "unknown";

      expect((await assistantKeyResult())!.status).toBe("unreachable");
    });

    test("an unreadable credential store is unreachable, never revoked", async () => {
      setCloudAssistantId("11111111-2222-4333-8444-555555555555");
      markUnreachable(KEY);

      expect((await assistantKeyResult())!.status).toBe("unreachable");
    });

    test("is unreachable when the verification request fails", async () => {
      setCloudAssistantId("11111111-2222-4333-8444-555555555555");
      secureKeyValues.set(KEY, "stored-key");
      mockHttp().on("/v1/assistants/", () => {
        throw new Error("offline");
      });

      expect((await assistantKeyResult())!.status).toBe("unreachable");
    });
  });
});
