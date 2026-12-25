import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { useOAuthConnections } from "../__tests__/helpers/oauth-connections.js";
import { mockHttp } from "../__tests__/requests-mock.js";
import { getDb } from "../persistence/db-connection.js";
import { oauthProviders } from "../persistence/schema/oauth.js";
import { setSecureKeyAsync } from "./secure-keys.js";
import {
  _resetInflightRefreshes,
  _resetRefreshBreakers,
  withValidToken,
} from "./token-manager.js";

const { connect, app } = useOAuthConnections();
const urls: string[] = [];
let refresh: () => Promise<{ accessToken: string; expiresIn: number }>;
function setRefreshUrl(refreshUrl: string | null) {
  getDb()
    .update(oauthProviders)
    .set({ refreshUrl })
    .where(eq(oauthProviders.provider, "calendar-test"))
    .run();
}

describe("withValidToken refresh deduplication", () => {
  beforeEach(() => {
    _resetRefreshBreakers();
    _resetInflightRefreshes();
    urls.length = 0;
    mockHttp().on(/example.com\/token/, async ({ url }) => {
      urls.push(url);
      const response = await refresh();
      return {
        access_token: response.accessToken,
        expires_in: response.expiresIn,
      };
    });
  });
  afterEach(() => {
    _resetRefreshBreakers();
    _resetInflightRefreshes();
  });
  async function setupService(
    service: string,
    opts?: { expired?: boolean; accessToken?: string },
  ) {
    const accessToken = opts?.accessToken ?? "old-access-token";

    const appId = `app-${service}`;
    const connId = `conn-${service}`;

    // Store access token under the oauth_connection key path that
    // withValidToken reads (not the legacy credentialKey path).
    app(service, appId, "test-client-id");
    getDb()
      .update(oauthProviders)
      .set({
        tokenExchangeUrl: "https://oauth.example.com/token",
        refreshUrl: null,
      })
      .where(eq(oauthProviders.provider, service))
      .run();
    connect(
      {
        id: connId,
        provider: service,
        oauthAppId: appId,
        createdAt: 1,
        updatedAt: 1,
        hasRefreshToken: 1,
        expiresAt: Date.now() + (opts?.expired ? -60000 : 3600000),
        grantedScopes: "[]",
      },
      accessToken,
    );
    // Store refresh token and client_secret in secure keys (token-manager reads them)
    await setSecureKeyAsync(
      `oauth_connection/${connId}/refresh_token`,
      "valid-refresh-token",
    );
    await setSecureKeyAsync(
      `oauth_app/${appId}/client_secret`,
      "test-client-secret",
    );
  }

  test("3 concurrent 401 refreshes for the same service call doRefresh exactly once", async () => {
    await setupService("calendar-test");

    let resolveRefresh!: (value: {
      accessToken: string;
      expiresIn: number;
    }) => void;
    const refreshPromise = new Promise<{
      accessToken: string;
      expiresIn: number;
    }>((resolve) => {
      resolveRefresh = resolve;
    });

    refresh = () => refreshPromise;

    const err401 = Object.assign(new Error("Unauthorized"), { status: 401 });

    const callback = async (token: string) => {
      if (token === "old-access-token") {
        throw err401;
      }
      return `result-with-${token}`;
    };

    // Launch 3 concurrent withValidToken calls — all will get a non-expired
    // token first, call the callback, get a 401, and then try to refresh.
    const p1 = withValidToken("calendar-test", callback);
    const p2 = withValidToken("calendar-test", callback);
    const p3 = withValidToken("calendar-test", callback);

    // Let the event loop tick so all 3 calls enter the 401 retry path
    await new Promise((r) => setTimeout(r, 10));

    // Resolve the single refresh attempt
    resolveRefresh({ accessToken: "new-token-123", expiresIn: 3600 });

    const results = await Promise.all([p1, p2, p3]);

    // All 3 should succeed with the refreshed token
    expect(results).toEqual([
      "result-with-new-token-123",
      "result-with-new-token-123",
      "result-with-new-token-123",
    ]);

    // refreshOAuth2Token should have been called exactly once
    expect(urls).toHaveLength(1);
  });

  test("concurrent refreshes for different services proceed independently", async () => {
    await setupService("calendar-test");
    await setupService("chat-test");

    let resolveGmail!: (value: {
      accessToken: string;
      expiresIn: number;
    }) => void;
    let resolveSlack!: (value: {
      accessToken: string;
      expiresIn: number;
    }) => void;

    const gmailPromise = new Promise<{
      accessToken: string;
      expiresIn: number;
    }>((resolve) => {
      resolveGmail = resolve;
    });
    const slackPromise = new Promise<{
      accessToken: string;
      expiresIn: number;
    }>((resolve) => {
      resolveSlack = resolve;
    });

    let refreshCallCount = 0;
    refresh = () => {
      refreshCallCount++;
      // Both services use the same tokenExchangeUrl in this test, so we track by
      // call order to return the correct deferred promise.
      if (refreshCallCount === 1) {
        return gmailPromise;
      }
      return slackPromise;
    };

    const err401 = Object.assign(new Error("Unauthorized"), { status: 401 });

    const gmailCallback = async (token: string) => {
      if (token === "old-access-token") {
        throw err401;
      }
      return `gmail-${token}`;
    };
    const slackCallback = async (token: string) => {
      if (token === "old-access-token") {
        throw err401;
      }
      return `slack-${token}`;
    };

    const p1 = withValidToken("calendar-test", gmailCallback);
    const p2 = withValidToken("chat-test", slackCallback);

    await new Promise((r) => setTimeout(r, 10));

    // Resolve both independently
    resolveGmail({ accessToken: "gmail-new-token", expiresIn: 3600 });
    resolveSlack({ accessToken: "slack-new-token", expiresIn: 3600 });

    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toBe("gmail-gmail-new-token");
    expect(r2).toBe("slack-slack-new-token");

    // Both services should have triggered their own refresh
    expect(urls).toHaveLength(2);
  });

  test("deduplication cleans up after refresh completes, allowing subsequent refreshes", async () => {
    await setupService("calendar-test");

    let refreshCount = 0;
    refresh = () => {
      refreshCount++;
      return Promise.resolve({
        accessToken: `token-${refreshCount}`,
        expiresIn: 3600,
      });
    };

    const err401 = Object.assign(new Error("Unauthorized"), { status: 401 });

    // First call triggers a refresh (old token → 401 → refresh → token-1)
    const r1 = await withValidToken("calendar-test", async (token: string) => {
      if (token !== "token-1") {
        throw err401;
      }
      return token;
    });
    expect(r1).toBe("token-1");
    expect(refreshCount).toBe(1);

    // Second call also triggers a 401 to verify dedup state was cleaned up
    // and a new refresh is allowed (not deduplicated with the first).
    const r2 = await withValidToken("calendar-test", async (token: string) => {
      if (token !== "token-2") {
        throw err401;
      }
      return token;
    });
    expect(r2).toBe("token-2");
    // Second refresh should have happened (not deduplicated with the first,
    // since the first already completed)
    expect(refreshCount).toBe(2);
  });

  test("deduplication propagates refresh errors to all waiting callers", async () => {
    await setupService("calendar-test");

    mockHttp().on(/example.com\/token/, ({ url }) => {
      urls.push(url);
      return Response.json({ error: "invalid_grant" }, { status: 401 });
    });

    const err401 = Object.assign(new Error("Unauthorized"), { status: 401 });

    const callback = async (token: string) => {
      if (token === "old-access-token") {
        throw err401;
      }
      return "should-not-reach";
    };

    // Launch 2 concurrent calls — both should fail with the same error
    const p1 = withValidToken("calendar-test", callback);
    const p2 = withValidToken("calendar-test", callback);

    const results = await Promise.allSettled([p1, p2]);

    expect(results[0].status).toBe("rejected");
    expect(results[1].status).toBe("rejected");

    // Only one actual refresh attempt
    expect(urls).toHaveLength(1);
  });

  // -----------------------------------------------------------------------
  // refreshUrl resolution — provider.refreshUrl with fallback to tokenExchangeUrl
  // -----------------------------------------------------------------------
  describe("refreshUrl resolution", () => {
    test("uses provider.refreshUrl when set", async () => {
      await setupService("calendar-test");
      setRefreshUrl("https://refresh.example.com/token");

      refresh = () =>
        Promise.resolve({
          accessToken: "new-token-from-refresh-url",
          expiresIn: 3600,
        });

      const err401 = Object.assign(new Error("Unauthorized"), { status: 401 });

      const callback = async (token: string) => {
        if (token === "old-access-token") {
          throw err401;
        }
        return `result-with-${token}`;
      };

      const result = await withValidToken("calendar-test", callback);

      expect(result).toBe("result-with-new-token-from-refresh-url");
      expect(urls).toHaveLength(1);
      // Assert the refresh endpoint passed in is provider.refreshUrl, not
      // the tokenExchangeUrl fallback.
      expect(urls[0]).toBe("https://refresh.example.com/token");
    });

    test("falls back to provider.tokenExchangeUrl when refreshUrl is null", async () => {
      // setupService sets refreshUrl: null by default — this exercises the
      // fallback path explicitly.
      await setupService("calendar-test");

      refresh = () =>
        Promise.resolve({
          accessToken: "new-token-from-token-exchange-url",
          expiresIn: 3600,
        });

      const err401 = Object.assign(new Error("Unauthorized"), { status: 401 });

      const callback = async (token: string) => {
        if (token === "old-access-token") {
          throw err401;
        }
        return `result-with-${token}`;
      };

      const result = await withValidToken("calendar-test", callback);

      expect(result).toBe("result-with-new-token-from-token-exchange-url");
      expect(urls).toHaveLength(1);
      // Assert the refresh endpoint falls back to tokenExchangeUrl.
      expect(urls[0]).toBe("https://oauth.example.com/token");
    });

    test("falls back to provider.tokenExchangeUrl when refreshUrl is empty string", async () => {
      // Platform's Python `oauth_app.refresh_url or oauth_app.token_exchange_url`
      // treats an empty string as unset. We use `||` (not `??`) so empty
      // strings follow the same fallback path and never resolve to an empty
      // endpoint.
      await setupService("calendar-test");
      setRefreshUrl("");

      refresh = () =>
        Promise.resolve({
          accessToken: "new-token-from-token-exchange-url",
          expiresIn: 3600,
        });

      const err401 = Object.assign(new Error("Unauthorized"), { status: 401 });

      const callback = async (token: string) => {
        if (token === "old-access-token") {
          throw err401;
        }
        return `result-with-${token}`;
      };

      const result = await withValidToken("calendar-test", callback);

      expect(result).toBe("result-with-new-token-from-token-exchange-url");
      expect(urls).toHaveLength(1);
      // Assert the refresh endpoint falls back to tokenExchangeUrl — NOT "".
      expect(urls[0]).toBe("https://oauth.example.com/token");
    });
  });
});
