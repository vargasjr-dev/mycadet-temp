import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { fetchMock } from "../__tests__/helpers/fetch-mock.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { useTestEnv } from "../__tests__/helpers/test-env.js";
import { parseJsonRecord } from "../util/json.js";
import {
  exchangeCodeForTokens,
  type OAuth2Config,
  refreshOAuth2Token,
  startOAuth2Flow,
} from "./oauth2.js";

// A browser falls back between loopback address families; bun's fetch does
// not. Connect to the IPv6 form when the IPv4 form is refused.
async function browserFetch(
  url: string,
  init?: RequestInit,
): Promise<Response> {
  const alt = url.replace("//localhost:", "//[::1]:");
  try {
    return await fetch(url, init);
  } catch (error) {
    if (alt === url) {
      throw error;
    }
    return await fetch(alt, init);
  }
}

// ---------------------------------------------------------------------------
// Mocks — must be set up before importing the module under test
// ---------------------------------------------------------------------------

import {
  clearAllCallbacks,
  consumeCallback,
  consumeCallbackError,
} from "./oauth-callback-registry.js";
function callbackState(url: string) {
  const state = new URL(url).searchParams.get("state");
  if (!state) {
    throw new Error("Missing OAuth state");
  }
  return state;
}
// Track token exchange request
let lastTokenRequestBody: URLSearchParams | null = null;
let lastTokenRequestHeaders = new Headers();
let lastTokenRequestRawBody: string | null = null;

// Mock fetch for token exchange
let mockTokenResponse: {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
} = {
  ok: true,
  status: 200,
  body: {
    access_token: "test-access-token",
    refresh_token: "test-refresh-token",
    expires_in: 3600,
    scope: "read write",
    token_type: "Bearer",
  },
};

const originalFetch = globalThis.fetch;
globalThis.fetch = fetchMock(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (url.includes("token")) {
      // Capture request body and headers for assertions
      if (init?.body) {
        lastTokenRequestRawBody = String(init.body);
        try {
          lastTokenRequestBody = new URLSearchParams(lastTokenRequestRawBody);
        } catch {
          lastTokenRequestBody = null;
        }
      }
      if (init?.headers) {
        lastTokenRequestHeaders = new Headers(init.headers);
      }
      if (!mockTokenResponse.ok) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: mockTokenResponse.status,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(mockTokenResponse.body), {
        status: mockTokenResponse.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    return originalFetch(input, init);
  },
);

// ---------------------------------------------------------------------------
// Import module under test AFTER mocks are in place
// ---------------------------------------------------------------------------

/** Seed `ingress.publicBaseUrl` in the real workspace config. */
function setPublicBaseUrl(url: string): void {
  setConfig("ingress", { publicBaseUrl: url });
}

const BASE_OAUTH_CONFIG: OAuth2Config = {
  authorizeUrl: "https://provider.example.com/authorize",
  tokenExchangeUrl: "https://provider.example.com/token",
  scopes: ["read", "write"],
  clientId: "test-client-id",
  scopeSeparator: " ",
};

useTestEnv("IS_CLOUD");

beforeEach(() => {
  setPublicBaseUrl("");
  clearAllCallbacks();
  lastTokenRequestBody = null;
  lastTokenRequestHeaders = new Headers();
  lastTokenRequestRawBody = null;
  mockTokenResponse = {
    ok: true,
    status: 200,
    body: {
      access_token: "test-access-token",
      refresh_token: "test-refresh-token",
      expires_in: 3600,
      scope: "read write",
      token_type: "Bearer",
    },
  };
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("OAuth2 gateway transport", () => {
  describe("auto-detection", () => {
    test("selects gateway transport when ingress.publicBaseUrl is configured", async () => {
      setPublicBaseUrl("https://gw.example.com");

      let resolveOpenUrl!: (url: string) => void;
      const openUrlPromise = new Promise<string>((resolve) => {
        resolveOpenUrl = resolve;
      });
      const flowPromise = startOAuth2Flow(BASE_OAUTH_CONFIG, {
        openUrl: (url) => {
          resolveOpenUrl(url);
        },
      });

      // Wait for the flow to register the callback and open the browser.
      // Awaiting the openUrl callback instead of a fixed timer avoids racing
      // the real config loader's cold start on the file's first test.
      const capturedAuthUrl = await openUrlPromise;

      // The auth URL should contain the gateway redirect_uri, not a loopback one
      expect(capturedAuthUrl).toContain("redirect_uri=");
      expect(capturedAuthUrl).not.toContain("127.0.0.1");
      expect(capturedAuthUrl).not.toMatch(/localhost:\d+/);
      expect(capturedAuthUrl).toContain(
        encodeURIComponent("https://gw.example.com"),
      );

      // Resolve the pending callback to complete the flow
      const state = callbackState(capturedAuthUrl);

      expect(consumeCallback(state, "auth-code-from-gateway")).toBe(true);

      const result = await flowPromise;
      expect(result.tokens.accessToken).toBe("test-access-token");
    });

    test("falls back to loopback transport when ingress.publicBaseUrl is not configured", async () => {
      setPublicBaseUrl("");

      let resolveOpenUrl!: (url: string) => void;
      const openUrlPromise = new Promise<string>((resolve) => {
        resolveOpenUrl = resolve;
      });
      const flowPromise = startOAuth2Flow(BASE_OAUTH_CONFIG, {
        openUrl: (url) => {
          resolveOpenUrl(url);
        },
      });

      // Wait for the loopback server to bind and build the auth URL.
      // Awaiting the openUrl callback instead of a fixed timer avoids CI-load flakes.
      const capturedAuthUrl = await openUrlPromise;

      // Auth URL should use a localhost redirect_uri
      expect(capturedAuthUrl).toContain("redirect_uri=");
      expect(capturedAuthUrl).toMatch(/localhost|127\.0\.0\.1/);
      expect(capturedAuthUrl).toContain(encodeURIComponent("/oauth/callback"));

      // Extract the redirect_uri and simulate the callback
      const authorizeUrl = new URL(capturedAuthUrl);
      const redirectUri = authorizeUrl.searchParams.get("redirect_uri")!;
      const state = authorizeUrl.searchParams.get("state")!;

      // Make a request to the loopback server with the auth code
      const callbackUrl = `${redirectUri}?code=loopback-auth-code&state=${state}`;
      await browserFetch(callbackUrl);

      const result = await flowPromise;
      expect(result.tokens.accessToken).toBe("test-access-token");
    });
  });

  describe("explicit transport", () => {
    test("uses gateway transport when explicitly specified", async () => {
      setPublicBaseUrl("https://gw.example.com");

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        BASE_OAUTH_CONFIG,
        {
          openUrl: opened.resolve,
        },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      expect(capturedAuthUrl).toContain(
        encodeURIComponent("https://gw.example.com"),
      );

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "explicit-gateway-code")).toBe(true);

      const result = await flowPromise;
      expect(result.tokens.accessToken).toBe("test-access-token");
    });

    test("uses loopback transport when explicitly specified", async () => {
      setPublicBaseUrl("https://gw.example.com");

      let resolveOpenUrl!: (url: string) => void;
      const openUrlPromise = new Promise<string>((resolve) => {
        resolveOpenUrl = resolve;
      });
      const flowPromise = startOAuth2Flow(
        BASE_OAUTH_CONFIG,
        {
          openUrl: (url) => {
            resolveOpenUrl(url);
          },
        },
        { callbackTransport: "loopback" },
      );

      // Wait for the loopback server to bind and build the auth URL.
      // Awaiting the openUrl callback instead of a fixed timer avoids CI-load flakes.
      const capturedAuthUrl = await openUrlPromise;

      // Should use loopback redirect even though gateway URL is available
      expect(capturedAuthUrl).toMatch(/localhost|127\.0\.0\.1/);
      expect(capturedAuthUrl).not.toContain("gw.example.com");

      // Simulate callback to loopback server
      const authorizeUrl = new URL(capturedAuthUrl);
      const redirectUri = authorizeUrl.searchParams.get("redirect_uri")!;
      const state = authorizeUrl.searchParams.get("state")!;
      await browserFetch(
        `${redirectUri}?code=explicit-loopback-code&state=${state}`,
      );

      const result = await flowPromise;
      expect(result.tokens.accessToken).toBe("test-access-token");
    });

    test("throws when gateway transport is explicitly requested without public URL", async () => {
      setPublicBaseUrl("");

      await expect(
        startOAuth2Flow(
          BASE_OAUTH_CONFIG,
          { openUrl: () => {} },
          { callbackTransport: "gateway" },
        ),
      ).rejects.toThrow("Gateway transport requires a public ingress URL");
    });
  });

  describe("gateway transport flow", () => {
    test("success: register callback, consume with code, exchange for tokens", async () => {
      setPublicBaseUrl("https://gw.example.com");

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        BASE_OAUTH_CONFIG,
        { openUrl: opened.resolve },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      // A callback should be registered
      const state = callbackState(capturedAuthUrl);

      // Simulate gateway delivering the authorization code

      expect(typeof state).toBe("string");
      expect(state.length).toBeGreaterThan(0);

      expect(consumeCallback(state, "gateway-auth-code")).toBe(true);

      const result = await flowPromise;
      expect(result.tokens.accessToken).toBe("test-access-token");
      expect(result.tokens.refreshToken).toBe("test-refresh-token");
      expect(result.tokens.expiresIn).toBe(3600);
      expect(result.grantedScopes).toEqual(["read", "write"]);
    });

    test("error: register callback, consume with error, rejects", async () => {
      setPublicBaseUrl("https://gw.example.com");

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        BASE_OAUTH_CONFIG,
        { openUrl: opened.resolve },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      const state = callbackState(capturedAuthUrl);

      // Simulate the gateway delivering an error (e.g. user denied access)

      expect(
        consumeCallbackError(
          state,
          "OAuth2 authorization denied: access_denied",
        ),
      ).toBe(true);

      await expect(flowPromise).rejects.toThrow(
        "OAuth2 authorization denied: access_denied",
      );
    });

    test("token exchange failure propagates error", async () => {
      setPublicBaseUrl("https://gw.example.com");
      mockTokenResponse = {
        ok: false,
        status: 400,
        body: { error: "invalid_grant" },
      };

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        BASE_OAUTH_CONFIG,
        { openUrl: opened.resolve },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "code-that-fails-exchange")).toBe(true);

      await expect(flowPromise).rejects.toThrow("OAuth2 token exchange failed");
    });
  });

  describe("loopback transport flow", () => {
    test("success: starts server, receives callback, exchanges for tokens", async () => {
      let capturedAuthUrl = "";
      let urlReady!: () => void;
      const urlReadyPromise = new Promise<void>((r) => {
        urlReady = r;
      });
      const flowPromise = startOAuth2Flow(
        BASE_OAUTH_CONFIG,
        {
          openUrl: (url) => {
            capturedAuthUrl = url;
            urlReady();
          },
        },
        { callbackTransport: "loopback" },
      );

      await urlReadyPromise;

      expect(capturedAuthUrl).toContain("redirect_uri=");
      expect(capturedAuthUrl).toMatch(/localhost|127\.0\.0\.1/);
      expect(capturedAuthUrl).toContain("code_challenge=");
      expect(capturedAuthUrl).toContain("code_challenge_method=S256");

      const authorizeUrl = new URL(capturedAuthUrl);
      const redirectUri = authorizeUrl.searchParams.get("redirect_uri")!;
      const state = authorizeUrl.searchParams.get("state")!;

      const resp = await browserFetch(
        `${redirectUri}?code=loopback-code&state=${state}`,
      );
      expect(resp.status).toBe(200);
      const html = await resp.text();
      expect(html).toContain("Authorization Successful");

      const result = await flowPromise;
      expect(result.tokens.accessToken).toBe("test-access-token");
      expect(result.tokens.refreshToken).toBe("test-refresh-token");
    });

    test("error: OAuth provider returns error parameter", async () => {
      let capturedAuthUrl = "";
      let urlReady!: () => void;
      const urlReadyPromise = new Promise<void>((r) => {
        urlReady = r;
      });
      const flowPromise = startOAuth2Flow(
        BASE_OAUTH_CONFIG,
        {
          openUrl: (url) => {
            capturedAuthUrl = url;
            urlReady();
          },
        },
        { callbackTransport: "loopback" },
      );

      await urlReadyPromise;

      const authorizeUrl = new URL(capturedAuthUrl);
      const redirectUri = authorizeUrl.searchParams.get("redirect_uri")!;
      const state = authorizeUrl.searchParams.get("state")!;

      // Fire callback without awaiting — immediately check flowPromise rejection
      browserFetch(`${redirectUri}?error=access_denied&state=${state}`).catch(
        () => {},
      );

      await expect(flowPromise).rejects.toThrow(
        "OAuth2 authorization denied: access_denied",
      );
    });

    test("rejects callback with wrong state parameter", async () => {
      let capturedAuthUrl = "";
      let urlReady!: () => void;
      const urlReadyPromise = new Promise<void>((r) => {
        urlReady = r;
      });
      const flowPromise = startOAuth2Flow(
        BASE_OAUTH_CONFIG,
        {
          openUrl: (url) => {
            capturedAuthUrl = url;
            urlReady();
          },
        },
        { callbackTransport: "loopback" },
      );

      await urlReadyPromise;

      const authorizeUrl = new URL(capturedAuthUrl);
      const redirectUri = authorizeUrl.searchParams.get("redirect_uri")!;

      // Send callback with wrong state
      const resp = await browserFetch(
        `${redirectUri}?code=bad-code&state=wrong-state`,
      );
      expect(resp.status).toBe(400);

      // The flow should still be waiting (not resolved)
      // Send the correct callback to clean up
      const state = authorizeUrl.searchParams.get("state")!;
      await browserFetch(`${redirectUri}?code=correct-code&state=${state}`);

      const result = await flowPromise;
      expect(result.tokens.accessToken).toBe("test-access-token");
    });

    test("token exchange failure propagates error", async () => {
      mockTokenResponse = {
        ok: false,
        status: 400,
        body: { error: "invalid_grant" },
      };

      let capturedAuthUrl = "";
      let urlReady!: () => void;
      const urlReadyPromise = new Promise<void>((r) => {
        urlReady = r;
      });
      const flowPromise = startOAuth2Flow(
        BASE_OAUTH_CONFIG,
        {
          openUrl: (url) => {
            capturedAuthUrl = url;
            urlReady();
          },
        },
        { callbackTransport: "loopback" },
      );

      await urlReadyPromise;

      const authorizeUrl = new URL(capturedAuthUrl);
      const redirectUri = authorizeUrl.searchParams.get("redirect_uri")!;
      const state = authorizeUrl.searchParams.get("state")!;

      // Fire callback without awaiting — immediately check flowPromise rejection
      browserFetch(`${redirectUri}?code=code-that-fails&state=${state}`).catch(
        () => {},
      );

      await expect(flowPromise).rejects.toThrow("OAuth2 token exchange failed");
    });
  });

  describe("PKCE with client secret", () => {
    test("includes PKCE params in auth URL even when clientSecret is provided", async () => {
      setPublicBaseUrl("https://gw.example.com");

      const configWithSecret: OAuth2Config = {
        ...BASE_OAUTH_CONFIG,
        clientSecret: "test-client-secret",
      };

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(configWithSecret, {
        openUrl: opened.resolve,
      });

      const capturedAuthUrl = await opened.promise;

      // Auth URL must include PKCE challenge params despite having a client secret
      expect(capturedAuthUrl).toContain("code_challenge=");
      expect(capturedAuthUrl).toContain("code_challenge_method=S256");

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "pkce-with-secret-code")).toBe(true);

      const result = await flowPromise;
      expect(result.tokens.accessToken).toBe("test-access-token");

      // Token exchange must include code_verifier
      expect(lastTokenRequestBody).not.toBeNull();
      expect(lastTokenRequestBody!.get("code_verifier")).toBeTruthy();
    });

    test("sends Basic Auth header and omits client_id/client_secret from body when tokenEndpointAuthMethod is client_secret_basic", async () => {
      setPublicBaseUrl("https://gw.example.com");

      const configWithSecret: OAuth2Config = {
        ...BASE_OAUTH_CONFIG,
        clientSecret: "test-client-secret",
        tokenEndpointAuthMethod: "client_secret_basic",
      };

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(configWithSecret, {
        openUrl: opened.resolve,
      });

      const capturedAuthUrl = await opened.promise;

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "basic-auth-code")).toBe(true);

      await flowPromise;

      // Should send Basic Auth header with base64(client_id:client_secret)
      const expectedCredentials = Buffer.from(
        "test-client-id:test-client-secret",
      ).toString("base64");
      expect(lastTokenRequestHeaders.get("Authorization")).toBe(
        `Basic ${expectedCredentials}`,
      );

      // Body should NOT contain client_id or client_secret
      expect(lastTokenRequestBody).not.toBeNull();
      expect(lastTokenRequestBody!.has("client_id")).toBe(false);
      expect(lastTokenRequestBody!.has("client_secret")).toBe(false);

      // Body should still contain code_verifier
      expect(lastTokenRequestBody!.get("code_verifier")).toBeTruthy();
    });

    test("sends client_id and client_secret in body when tokenEndpointAuthMethod is client_secret_post (default)", async () => {
      setPublicBaseUrl("https://gw.example.com");

      const configWithSecret: OAuth2Config = {
        ...BASE_OAUTH_CONFIG,
        clientSecret: "test-client-secret",
      };

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(configWithSecret, {
        openUrl: opened.resolve,
      });

      const capturedAuthUrl = await opened.promise;

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "post-auth-code")).toBe(true);

      await flowPromise;

      // No Authorization header for client_secret_post
      expect(lastTokenRequestHeaders.has("Authorization")).toBe(false);

      // Body should contain client_id and client_secret
      expect(lastTokenRequestBody).not.toBeNull();
      expect(lastTokenRequestBody!.get("client_id")).toBe("test-client-id");
      expect(lastTokenRequestBody!.get("client_secret")).toBe(
        "test-client-secret",
      );
    });

    test("sends client_id in body without Basic Auth when no clientSecret", async () => {
      setPublicBaseUrl("https://gw.example.com");

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(BASE_OAUTH_CONFIG, {
        openUrl: opened.resolve,
      });

      const capturedAuthUrl = await opened.promise;

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "public-client-code")).toBe(true);

      await flowPromise;

      // No Authorization header for public clients
      expect(lastTokenRequestHeaders.has("Authorization")).toBe(false);

      // Body should contain client_id
      expect(lastTokenRequestBody).not.toBeNull();
      expect(lastTokenRequestBody!.get("client_id")).toBe("test-client-id");
      expect(lastTokenRequestBody!.has("client_secret")).toBe(false);
    });
  });

  describe("scope separator", () => {
    test("authorize URL joins scopes with space when scopeSeparator is ' '", async () => {
      setPublicBaseUrl("https://gw.example.com");

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        BASE_OAUTH_CONFIG,
        {
          openUrl: opened.resolve,
        },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      // URLSearchParams encodes spaces as '+' in query strings (application/x-www-form-urlencoded)
      expect(capturedAuthUrl).toContain("scope=read+write");

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "space-separator-code")).toBe(true);
      await flowPromise;
    });

    test("authorize URL joins scopes with comma when scopeSeparator is ','", async () => {
      setPublicBaseUrl("https://gw.example.com");

      const commaConfig: OAuth2Config = {
        ...BASE_OAUTH_CONFIG,
        scopeSeparator: ",",
      };

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        commaConfig,
        {
          openUrl: opened.resolve,
        },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      // Comma-encoded scopes
      expect(capturedAuthUrl).toContain("scope=read%2Cwrite");

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "comma-separator-code")).toBe(true);
      await flowPromise;
    });

    test("token response with comma-separated scope splits into individual scopes when scopeSeparator is ','", async () => {
      setPublicBaseUrl("https://gw.example.com");
      mockTokenResponse = {
        ok: true,
        status: 200,
        body: {
          access_token: "test-access-token",
          refresh_token: "test-refresh-token",
          expires_in: 3600,
          scope: "read,write,issues:create",
          token_type: "Bearer",
        },
      };

      const commaConfig: OAuth2Config = {
        ...BASE_OAUTH_CONFIG,
        scopeSeparator: ",",
      };

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        commaConfig,
        { openUrl: opened.resolve },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "comma-token-code")).toBe(true);

      const result = await flowPromise;
      expect(result.grantedScopes).toEqual(["read", "write", "issues:create"]);
    });

    test("token response with whitespace around comma separators is trimmed", async () => {
      setPublicBaseUrl("https://gw.example.com");
      mockTokenResponse = {
        ok: true,
        status: 200,
        body: {
          access_token: "test-access-token",
          refresh_token: "test-refresh-token",
          expires_in: 3600,
          scope: " read , write ",
          token_type: "Bearer",
        },
      };

      const commaConfig: OAuth2Config = {
        ...BASE_OAUTH_CONFIG,
        scopeSeparator: ",",
      };

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        commaConfig,
        { openUrl: opened.resolve },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "comma-whitespace-code")).toBe(true);

      const result = await flowPromise;
      expect(result.grantedScopes).toEqual(["read", "write"]);
    });

    test("default-space provider still parses comma-separated token response scopes (GitHub/Slack compat)", async () => {
      // Providers like GitHub and Slack use space as their authorize-URL
      // separator but return comma-separated scopes in token responses.
      // The defensive split MUST tolerate that without requiring providers
      // to opt into scopeSeparator: ",".
      setPublicBaseUrl("https://gw.example.com");
      mockTokenResponse = {
        ok: true,
        status: 200,
        body: {
          access_token: "test-access-token",
          refresh_token: "test-refresh-token",
          expires_in: 3600,
          scope: "repo,read:user,notifications",
          token_type: "Bearer",
        },
      };

      // BASE_OAUTH_CONFIG uses the default " " separator.
      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        BASE_OAUTH_CONFIG,
        { openUrl: opened.resolve },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "github-style-code")).toBe(true);

      const result = await flowPromise;
      expect(result.grantedScopes).toEqual([
        "repo",
        "read:user",
        "notifications",
      ]);
    });

    test("default-space provider parses space-separated token response scopes", async () => {
      setPublicBaseUrl("https://gw.example.com");
      mockTokenResponse = {
        ok: true,
        status: 200,
        body: {
          access_token: "test-access-token",
          refresh_token: "test-refresh-token",
          expires_in: 3600,
          scope: "read write admin",
          token_type: "Bearer",
        },
      };

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        BASE_OAUTH_CONFIG,
        { openUrl: opened.resolve },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "space-token-code")).toBe(true);

      const result = await flowPromise;
      expect(result.grantedScopes).toEqual(["read", "write", "admin"]);
    });
  });

  describe("tokenExchangeBodyFormat", () => {
    test("sends JSON body when tokenExchangeBodyFormat is 'json'", async () => {
      setPublicBaseUrl("https://gw.example.com");

      const jsonConfig: OAuth2Config = {
        ...BASE_OAUTH_CONFIG,
        clientSecret: "test-client-secret",
        tokenExchangeBodyFormat: "json",
      };

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        jsonConfig,
        { openUrl: opened.resolve },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "json-body-code")).toBe(true);

      await flowPromise;

      // Content-Type should be application/json
      expect(lastTokenRequestHeaders.get("Content-Type")).toBe(
        "application/json",
      );

      // Body should be valid JSON
      expect(lastTokenRequestRawBody).not.toBeNull();
      const parsed = JSON.parse(lastTokenRequestRawBody!);
      expect(parsed.grant_type).toBe("authorization_code");
      expect(parsed.client_id).toBe("test-client-id");
      expect(parsed.client_secret).toBe("test-client-secret");
      expect(parsed.code).toBe("json-body-code");
      expect(parsed.code_verifier).toBeTruthy();
    });

    test("sends form-encoded body by default (tokenExchangeBodyFormat omitted)", async () => {
      setPublicBaseUrl("https://gw.example.com");

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        BASE_OAUTH_CONFIG,
        { openUrl: opened.resolve },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "form-body-code")).toBe(true);

      await flowPromise;

      // Content-Type should be form-encoded
      expect(lastTokenRequestHeaders.get("Content-Type")).toBe(
        "application/x-www-form-urlencoded",
      );

      // Body should be parseable as URLSearchParams
      expect(lastTokenRequestBody).not.toBeNull();
      expect(lastTokenRequestBody!.get("grant_type")).toBe(
        "authorization_code",
      );
      expect(lastTokenRequestBody!.get("client_id")).toBe("test-client-id");
    });

    test("sends form-encoded body when tokenExchangeBodyFormat is explicitly 'form'", async () => {
      setPublicBaseUrl("https://gw.example.com");

      const formConfig: OAuth2Config = {
        ...BASE_OAUTH_CONFIG,
        tokenExchangeBodyFormat: "form",
      };

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        formConfig,
        { openUrl: opened.resolve },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "explicit-form-code")).toBe(true);

      await flowPromise;

      // Content-Type should be form-encoded
      expect(lastTokenRequestHeaders.get("Content-Type")).toBe(
        "application/x-www-form-urlencoded",
      );

      // Body should be parseable as URLSearchParams
      expect(lastTokenRequestBody).not.toBeNull();
      expect(lastTokenRequestBody!.get("grant_type")).toBe(
        "authorization_code",
      );
    });

    test("JSON body format works with client_secret_basic auth method", async () => {
      setPublicBaseUrl("https://gw.example.com");

      const jsonBasicConfig: OAuth2Config = {
        ...BASE_OAUTH_CONFIG,
        clientSecret: "test-client-secret",
        tokenEndpointAuthMethod: "client_secret_basic",
        tokenExchangeBodyFormat: "json",
      };

      const opened = Promise.withResolvers<string>();
      const flowPromise = startOAuth2Flow(
        jsonBasicConfig,
        { openUrl: opened.resolve },
        { callbackTransport: "gateway" },
      );

      const capturedAuthUrl = await opened.promise;

      const state = callbackState(capturedAuthUrl);
      expect(consumeCallback(state, "json-basic-code")).toBe(true);

      await flowPromise;

      // Content-Type should be application/json
      expect(lastTokenRequestHeaders.get("Content-Type")).toBe(
        "application/json",
      );

      // Should have Basic Auth header
      const expectedCredentials = Buffer.from(
        "test-client-id:test-client-secret",
      ).toString("base64");
      expect(lastTokenRequestHeaders.get("Authorization")).toBe(
        `Basic ${expectedCredentials}`,
      );

      // Body should be valid JSON without client_id/client_secret
      const parsed = JSON.parse(lastTokenRequestRawBody!);
      expect(parsed.grant_type).toBe("authorization_code");
      expect(parsed.client_id).toBeUndefined();
      expect(parsed.client_secret).toBeUndefined();
      expect(parsed.code_verifier).toBeTruthy();
    });
  });

  describe("refreshOAuth2Token", () => {
    test("sends JSON body when tokenExchangeBodyFormat is 'json'", async () => {
      const result = await refreshOAuth2Token(
        "https://provider.example.com/token",
        "test-client-id",
        "test-refresh-token",
        "test-client-secret",
        undefined, // tokenEndpointAuthMethod defaults to client_secret_post
        "json",
      );

      // Content-Type should be application/json
      expect(lastTokenRequestHeaders.get("Content-Type")).toBe(
        "application/json",
      );

      // Body should be valid JSON with refresh_token grant
      expect(lastTokenRequestRawBody).not.toBeNull();
      const parsed = JSON.parse(lastTokenRequestRawBody!);
      expect(parsed.grant_type).toBe("refresh_token");
      expect(parsed.refresh_token).toBe("test-refresh-token");
      expect(parsed.client_id).toBe("test-client-id");
      expect(parsed.client_secret).toBe("test-client-secret");

      // Result should contain the tokens
      expect(result.accessToken).toBe("test-access-token");
      expect(result.refreshToken).toBe("test-refresh-token");
    });

    test("sends form-encoded body by default", async () => {
      const result = await refreshOAuth2Token(
        "https://provider.example.com/token",
        "test-client-id",
        "test-refresh-token",
        "test-client-secret",
      );

      // Content-Type should be form-encoded
      expect(lastTokenRequestHeaders.get("Content-Type")).toBe(
        "application/x-www-form-urlencoded",
      );

      // Body should be parseable as URLSearchParams
      expect(lastTokenRequestBody).not.toBeNull();
      expect(lastTokenRequestBody!.get("grant_type")).toBe("refresh_token");
      expect(lastTokenRequestBody!.get("refresh_token")).toBe(
        "test-refresh-token",
      );
      expect(lastTokenRequestBody!.get("client_id")).toBe("test-client-id");
      expect(lastTokenRequestBody!.get("client_secret")).toBe(
        "test-client-secret",
      );

      expect(result.accessToken).toBe("test-access-token");
    });

    test("JSON body format works with client_secret_basic auth method", async () => {
      const result = await refreshOAuth2Token(
        "https://provider.example.com/token",
        "test-client-id",
        "test-refresh-token",
        "test-client-secret",
        "client_secret_basic",
        "json",
      );

      // Content-Type should be application/json
      expect(lastTokenRequestHeaders.get("Content-Type")).toBe(
        "application/json",
      );

      // Should have Basic Auth header
      const expectedCredentials = Buffer.from(
        "test-client-id:test-client-secret",
      ).toString("base64");
      expect(lastTokenRequestHeaders.get("Authorization")).toBe(
        `Basic ${expectedCredentials}`,
      );

      // Body should be valid JSON without client_id/client_secret (basic auth puts them in header)
      expect(lastTokenRequestRawBody).not.toBeNull();
      const parsed = JSON.parse(lastTokenRequestRawBody!);
      expect(parsed.grant_type).toBe("refresh_token");
      expect(parsed.refresh_token).toBe("test-refresh-token");
      expect(parsed.client_id).toBeUndefined();
      expect(parsed.client_secret).toBeUndefined();

      expect(result.accessToken).toBe("test-access-token");
    });
  });
});

describe("refreshOAuth2Token retry behavior", () => {
  // Sequenceable fetch mock — each call pops the next response from the queue.
  let fetchResponses: Array<
    | {
        type: "response";
        ok: boolean;
        status: number;
        body: Record<string, unknown>;
      }
    | { type: "error"; error: Error }
  > = [];
  let fetchCallCount = 0;

  const gatewayFetch = globalThis.fetch;
  const origSetTimeout = globalThis.setTimeout;
  beforeEach(() => {
    globalThis.fetch = fetchMock(
      async (input: RequestInfo | URL, _init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("token")) {
          fetchCallCount++;
          const next = fetchResponses.shift();
          if (!next) {
            return new Response(
              JSON.stringify({
                access_token: "ok",
                refresh_token: "rt",
                expires_in: 3600,
              }),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            );
          }
          if (next.type === "error") {
            throw next.error;
          }
          return new Response(JSON.stringify(next.body), {
            status: next.status,
            headers: { "Content-Type": "application/json" },
          });
        }
        return originalFetch(input, _init);
      },
    );

    // Suppress real timers for speed — override setTimeout to fire immediately.

    globalThis.setTimeout = new Proxy(origSetTimeout, {
      apply(target, receiver, [callback, _delay, ...args]) {
        return Reflect.apply(target, receiver, [callback, 0, ...args]);
      },
    });

    fetchResponses = [];
    fetchCallCount = 0;
  });

  afterEach(() => {
    globalThis.fetch = gatewayFetch;
    globalThis.setTimeout = origSetTimeout;
  });

  test("succeeds on first attempt with no retries", async () => {
    fetchResponses = [
      {
        type: "response",
        ok: true,
        status: 200,
        body: { access_token: "at", refresh_token: "rt", expires_in: 3600 },
      },
    ];

    const result = await refreshOAuth2Token(
      "https://example.com/token",
      "client-id",
      "refresh-token",
    );

    expect(result.accessToken).toBe("at");
    expect(fetchCallCount).toBe(1);
  });

  test("retries on network error and succeeds", async () => {
    fetchResponses = [
      { type: "error", error: new Error("ECONNREFUSED") },
      {
        type: "response",
        ok: true,
        status: 200,
        body: { access_token: "at2", refresh_token: "rt", expires_in: 3600 },
      },
    ];

    const result = await refreshOAuth2Token(
      "https://example.com/token",
      "client-id",
      "refresh-token",
    );

    expect(result.accessToken).toBe("at2");
    expect(fetchCallCount).toBe(2);
  });

  test("retries on 500 and succeeds", async () => {
    fetchResponses = [
      {
        type: "response",
        ok: false,
        status: 500,
        body: { error: "server_error" },
      },
      {
        type: "response",
        ok: true,
        status: 200,
        body: { access_token: "at3", refresh_token: "rt", expires_in: 3600 },
      },
    ];

    const result = await refreshOAuth2Token(
      "https://example.com/token",
      "client-id",
      "refresh-token",
    );

    expect(result.accessToken).toBe("at3");
    expect(fetchCallCount).toBe(2);
  });

  test("retries on 429 and succeeds", async () => {
    fetchResponses = [
      {
        type: "response",
        ok: false,
        status: 429,
        body: { error: "rate_limited" },
      },
      {
        type: "response",
        ok: true,
        status: 200,
        body: { access_token: "at4", refresh_token: "rt", expires_in: 3600 },
      },
    ];

    const result = await refreshOAuth2Token(
      "https://example.com/token",
      "client-id",
      "refresh-token",
    );

    expect(result.accessToken).toBe("at4");
    expect(fetchCallCount).toBe(2);
  });

  test("does NOT retry on 400 invalid_grant (credential error)", async () => {
    fetchResponses = [
      {
        type: "response",
        ok: false,
        status: 400,
        body: { error: "invalid_grant" },
      },
    ];

    await expect(
      refreshOAuth2Token(
        "https://example.com/token",
        "client-id",
        "refresh-token",
      ),
    ).rejects.toThrow("OAuth2 token refresh failed (HTTP 400: invalid_grant)");

    expect(fetchCallCount).toBe(1);
  });

  test("does NOT retry on 401", async () => {
    fetchResponses = [
      {
        type: "response",
        ok: false,
        status: 401,
        body: { error: "unauthorized" },
      },
    ];

    await expect(
      refreshOAuth2Token(
        "https://example.com/token",
        "client-id",
        "refresh-token",
      ),
    ).rejects.toThrow("OAuth2 token refresh failed");

    expect(fetchCallCount).toBe(1);
  });

  test("exhausts retries on persistent network errors", async () => {
    fetchResponses = [
      { type: "error", error: new Error("ECONNREFUSED") },
      { type: "error", error: new Error("ETIMEDOUT") },
      { type: "error", error: new Error("DNS_FAIL") },
      { type: "error", error: new Error("ECONNRESET") },
    ];

    await expect(
      refreshOAuth2Token(
        "https://example.com/token",
        "client-id",
        "refresh-token",
      ),
    ).rejects.toThrow("ECONNRESET");

    // 1 initial + 3 retries = 4 total attempts
    expect(fetchCallCount).toBe(4);
  });

  test("exhausts retries on persistent 500s", async () => {
    fetchResponses = [
      {
        type: "response",
        ok: false,
        status: 500,
        body: { error: "server_error" },
      },
      {
        type: "response",
        ok: false,
        status: 502,
        body: { error: "bad_gateway" },
      },
      {
        type: "response",
        ok: false,
        status: 503,
        body: { error: "unavailable" },
      },
      {
        type: "response",
        ok: false,
        status: 500,
        body: { error: "server_error" },
      },
    ];

    await expect(
      refreshOAuth2Token(
        "https://example.com/token",
        "client-id",
        "refresh-token",
      ),
    ).rejects.toThrow("OAuth2 token refresh failed");

    expect(fetchCallCount).toBe(4);
  });
});

const CLAUDE_LIKE_CONFIG: OAuth2Config = {
  ...BASE_OAUTH_CONFIG,
  tokenExchangeBodyFormat: "json",
  sendStateInTokenExchange: true,
};

describe("exchangeCodeForTokens — Claude JSON + state", () => {
  test("Claude-like config posts a JSON body that includes state", async () => {
    const result = await exchangeCodeForTokens(
      CLAUDE_LIKE_CONFIG,
      "auth-code",
      "http://localhost:1234/callback",
      "verifier-123",
      "state-xyz",
    );

    expect(result.tokens.accessToken).toBe("test-access-token");
    expect(lastTokenRequestHeaders.get("content-type")).toBe(
      "application/json",
    );
    const body = parseJsonRecord(lastTokenRequestRawBody!);
    expect(body).toMatchObject({
      grant_type: "authorization_code",
      code: "auth-code",
      redirect_uri: "http://localhost:1234/callback",
      code_verifier: "verifier-123",
      state: "state-xyz",
      client_id: "test-client-id",
    });
  });

  test("state is omitted from the body when the provider hasn't opted in", async () => {
    await exchangeCodeForTokens(
      BASE_OAUTH_CONFIG, // no sendStateInTokenExchange
      "auth-code",
      "http://localhost:1234/callback",
      "verifier-123",
      "state-xyz",
    );

    // Default form encoding, and no state leaks into a non-opted-in provider.
    expect(lastTokenRequestHeaders.get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    const params = new URLSearchParams(lastTokenRequestRawBody!);
    expect(params.get("state")).toBeNull();
    expect(params.get("code")).toBe("auth-code");
  });

  test("opted-in provider still omits state when none is supplied", async () => {
    await exchangeCodeForTokens(
      CLAUDE_LIKE_CONFIG,
      "auth-code",
      "http://localhost:1234/callback",
      "verifier-123",
      // no state argument
    );

    const body = parseJsonRecord(lastTokenRequestRawBody!);
    expect(body.state).toBeUndefined();
  });
});
