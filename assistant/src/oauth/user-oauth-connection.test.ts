import assert from "node:assert/strict";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { fetchMock } from "../__tests__/helpers/fetch-mock.js";
import { useOAuthConnections } from "../__tests__/helpers/oauth-connections.js";
import { credentialKey } from "../security/credential-key.js";
import { setSecureKeyAsync } from "../security/secure-keys.js";
import {
  _resetInflightRefreshes,
  _resetRefreshBreakers,
} from "../security/token-manager.js";
import {
  _resetCredentialMetadataCacheForTests,
  upsertCredentialMetadata,
} from "../tools/credentials/metadata-store.js";
import { resolveOAuthConnection } from "./connection-resolver.js";
import { UserOAuthConnection } from "./user-oauth-connection.js";

// ---------------------------------------------------------------------------

const { app, connect, seedProvider } = useOAuthConnections();
let refreshes = 0;

// ---------------------------------------------------------------------------
// Mock fetch
// ---------------------------------------------------------------------------

const originalFetch = globalThis.fetch;
type FetchRequest = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;
let mockFetch: ReturnType<typeof mock<FetchRequest>>;

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  _resetCredentialMetadataCacheForTests();
  _resetRefreshBreakers();
  _resetInflightRefreshes();
  refreshes = 0;
  // Default mock fetch returning 200 JSON
  mockFetch = mock<FetchRequest>(() =>
    Promise.resolve(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ),
  );
  globalThis.fetch = fetchMock(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("oauth2.googleapis.com/token")) {
        refreshes++;
        return Response.json({
          access_token: "refreshed-access-token",
          expires_in: 3600,
        });
      }
      return mockFetch(input, init);
    },
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function setupCredential(
  service: string,
  opts?: { expiresAt?: number; grantedScopes?: string[] },
) {
  const appId = `app-${service}`;
  const connId = `conn-${service}`;
  seedProvider(
    service,
    service === "google"
      ? "https://gmail.googleapis.com/gmail/v1/users/me"
      : undefined,
  );
  app(service, appId, "test-client-id");
  connect({
    createdAt: 1,
    updatedAt: 1,
    hasRefreshToken: 1,
    id: connId,
    provider: service,
    oauthAppId: appId,
    expiresAt: opts?.expiresAt ?? Date.now() + 3600 * 1000,
    grantedScopes: JSON.stringify(opts?.grantedScopes ?? ["read", "write"]),
    accountInfo: null,
    status: "active",
  });
  // Store access token in oauth-store key format
  await setSecureKeyAsync(
    `oauth_connection/${connId}/access_token`,
    "test-access-token",
  );
  // Store refresh token and client_secret in secure keys (token-manager reads them)
  await setSecureKeyAsync(
    `oauth_connection/${connId}/refresh_token`,
    "test-refresh-token",
  );
  await setSecureKeyAsync(
    `oauth_app/${appId}/client_secret`,
    "test-client-secret",
  );
  upsertCredentialMetadata(service, "access_token", {});
}

function createConnection(service = "google"): UserOAuthConnection {
  return new UserOAuthConnection({
    id: `conn-${service}`,
    provider: service,
    baseUrl:
      service === "telegram"
        ? "https://api.telegram.org"
        : "https://gmail.googleapis.com/gmail/v1/users/me",
    accountInfo: null,
  });
}

async function setupTelegramCredential() {
  await setupCredential("telegram");
  await setSecureKeyAsync(
    credentialKey("telegram", "bot_token"),
    "telegram-test-token",
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("UserOAuthConnection", () => {
  describe("request()", () => {
    test("makes authenticated request with Bearer token", async () => {
      await setupCredential("google");
      const conn = createConnection();

      const result = await conn.request({
        method: "GET",
        path: "/messages",
      });

      expect(result.status).toBe(200);
      expect(result.body).toEqual({ ok: true });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages",
      );
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer test-access-token");
      // GET requests have no body, so Content-Type should not be set
      expect(headers.has("Content-Type")).toBe(false);
      expect(init?.method).toBe("GET");
    });

    test("follows a cross-origin redirect without the credential and returns the target's bytes", async () => {
      // Real fetch against two loopback origins: the credential goes to the
      // host the caller named, the redirect target sees no Authorization,
      // and the target's bytes come back as the response body. This is the
      // path a Slack file download takes when files.slack.com answers with a
      // 302 to its CDN.
      globalThis.fetch = originalFetch;
      await setupCredential("google");
      const bytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
      const seen: { origin?: string | null; target?: string | null } = {};

      const target = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) => {
          seen.target = req.headers.get("authorization");
          return new Response(bytes, {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        },
      });
      const origin = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) => {
          seen.origin = req.headers.get("authorization");
          return new Response(null, {
            status: 302,
            headers: { Location: `http://127.0.0.1:${target.port}/signed` },
          });
        },
      });

      try {
        const conn = new UserOAuthConnection({
          id: "conn-google",
          provider: "google",
          baseUrl: `http://127.0.0.1:${origin.port}`,
          accountInfo: null,
        });

        const result = await conn.request({
          method: "GET",
          path: "/files-pri/T0123-F0456/download/shot.png",
        });

        expect(seen.origin).toBe("Bearer test-access-token");
        expect(seen.target).toBeNull();
        expect(result.status).toBe(200);
        assert(Buffer.isBuffer(result.body));
        expect(result.body.equals(bytes)).toBe(true);
      } finally {
        origin.stop(true);
        target.stop(true);
      }
    });

    test("appends query parameters", async () => {
      await setupCredential("google");
      const conn = createConnection();

      await conn.request({
        method: "GET",
        path: "/messages",
        query: { maxResults: "10", labelIds: "INBOX" },
      });

      const [url] = mockFetch.mock.calls[0];
      assert(typeof url === "string" || url instanceof URL);
      const parsed = new URL(url);
      expect(parsed.searchParams.get("maxResults")).toBe("10");
      expect(parsed.searchParams.get("labelIds")).toBe("INBOX");
    });

    test("appends rawQuery verbatim, keeping interleaved repeated keys", async () => {
      await setupCredential("google");
      const conn = createConnection();

      await conn.request({
        method: "GET",
        path: "/messages",
        rawQuery: "?a=1&b=2&a=3",
      });

      // Rebuilding through URLSearchParams would group the two `a` values.
      expect(mockFetch.mock.calls[0][0]).toBe(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages?a=1&b=2&a=3",
      );
    });

    test("leaves %20 and a valueless flag as the caller wrote them", async () => {
      await setupCredential("google");
      const conn = createConnection();

      await conn.request({
        method: "GET",
        path: "/messages",
        rawQuery: "q=a%20b&flag",
      });

      // URLSearchParams would emit `q=a+b&flag=`, which a signed query rejects.
      expect(mockFetch.mock.calls[0][0]).toBe(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages?q=a%20b&flag",
      );
    });

    test("falls back to the parsed query when rawQuery is empty", async () => {
      await setupCredential("google");
      const conn = createConnection();

      await conn.request({
        method: "GET",
        path: "/messages",
        rawQuery: "",
        query: { maxResults: "10" },
      });

      expect(mockFetch.mock.calls[0][0]).toBe(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=10",
      );
    });

    test("prefers rawQuery over the parsed query", async () => {
      await setupCredential("google");
      const conn = createConnection();

      await conn.request({
        method: "GET",
        path: "/messages",
        rawQuery: "?signed=1",
        query: { maxResults: "10" },
      });

      expect(mockFetch.mock.calls[0][0]).toBe(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages?signed=1",
      );
    });

    test("uses per-request baseUrl override", async () => {
      await setupCredential("google");
      const conn = createConnection();

      await conn.request({
        method: "GET",
        path: "/calendars",
        baseUrl: "https://www.googleapis.com/calendar/v3",
      });

      const [url] = mockFetch.mock.calls[0];
      expect(url).toBe("https://www.googleapis.com/calendar/v3/calendars");
    });

    test("sends JSON body for POST requests", async () => {
      await setupCredential("google");
      const conn = createConnection();

      await conn.request({
        method: "POST",
        path: "/messages/send",
        body: { raw: "base64-encoded-email" },
      });

      const [, init] = mockFetch.mock.calls[0];
      expect(init?.body).toBe(JSON.stringify({ raw: "base64-encoded-email" }));
      expect(init?.method).toBe("POST");
      // POST requests with a body should include Content-Type
      const headers = new Headers(init?.headers);
      expect(headers.get("Content-Type")).toBe("application/json");
    });

    test("sends a Buffer body as raw bytes under the caller's Content-Type", async () => {
      await setupCredential("google");
      const conn = createConnection();
      const binary = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe,
      ]);

      await conn.request({
        method: "POST",
        path: "/upload/drive/v3/files",
        headers: { "Content-Type": "application/pdf" },
        body: binary,
      });

      const [, init] = mockFetch.mock.calls[0];
      const sent = init?.body;
      expect(Buffer.isBuffer(sent)).toBe(true);
      assert(sent instanceof Uint8Array);
      expect(Buffer.from(sent).equals(binary)).toBe(true);
      const headers = new Headers(init?.headers);
      expect(headers.get("Content-Type")).toBe("application/pdf");
    });

    test("joins a Gmail media upload onto the host-only Google API base", async () => {
      await setupCredential("google");
      const conn = new UserOAuthConnection({
        id: "conn-google",
        provider: "google",
        baseUrl: "https://www.googleapis.com",
        accountInfo: null,
      });
      const rfc822 =
        "From: user@example.com\r\nTo: user@example.com\r\nSubject: Draft\r\n\r\nHello\r\n";

      await conn.request({
        method: "POST",
        path: "/upload/gmail/v1/users/me/drafts",
        query: { uploadType: "media" },
        headers: { "Content-Type": "message/rfc822" },
        body: rfc822,
      });

      expect(mockFetch.mock.calls[0][0]).toBe(
        "https://www.googleapis.com/upload/gmail/v1/users/me/drafts?uploadType=media",
      );
      const [, init] = mockFetch.mock.calls[0];
      expect(init?.body).toBe(rfc822);
      const headers = new Headers(init?.headers);
      expect(headers.get("Content-Type")).toBe("message/rfc822");
    });

    test("sends a string body verbatim under the caller's Content-Type", async () => {
      await setupCredential("google");
      const conn = createConnection();
      const multipart =
        "--boundary\r\nContent-Type: application/json\r\n\r\n{}\r\n--boundary--\r\n";

      await conn.request({
        method: "POST",
        path: "/upload/drive/v3/files",
        headers: { "Content-Type": "multipart/related; boundary=boundary" },
        body: multipart,
      });

      const [, init] = mockFetch.mock.calls[0];
      expect(init?.body).toBe(multipart);
      const headers = new Headers(init?.headers);
      expect(headers.get("Content-Type")).toBe(
        "multipart/related; boundary=boundary",
      );
    });

    test("does not force a JSON Content-Type onto a string body", async () => {
      await setupCredential("google");
      const conn = createConnection();

      await conn.request({
        method: "POST",
        path: "/upload",
        body: "name=sheet&kind=grid",
      });

      const [, init] = mockFetch.mock.calls[0];
      expect(init?.body).toBe("name=sheet&kind=grid");
      const headers = new Headers(init?.headers);
      expect(headers.has("Content-Type")).toBe(false);
    });

    test("retries once on 401 response", async () => {
      await setupCredential("google");
      const conn = createConnection();

      // First call returns 401, second returns 200
      let callCount = 0;
      globalThis.fetch = fetchMock((input: RequestInfo | URL) => {
        if (String(input).includes("oauth2.googleapis.com/token")) {
          refreshes++;
          return Promise.resolve(
            Response.json({
              access_token: "refreshed-access-token",
              expires_in: 3600,
            }),
          );
        }
        callCount++;
        if (callCount === 1) {
          return Promise.resolve(new Response("Unauthorized", { status: 401 }));
        }
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true }), { status: 200 }),
        );
      });

      const result = await conn.request({
        method: "GET",
        path: "/messages",
      });

      expect(result.status).toBe(200);
      expect(result.body).toEqual({ ok: true });
      expect(callCount).toBe(2);
      // Verify refresh was called
      expect(refreshes).toBeGreaterThan(0);
    });

    test("handles empty response body", async () => {
      await setupCredential("google");
      const conn = createConnection();

      globalThis.fetch = fetchMock(
        mock(() => Promise.resolve(new Response("", { status: 204 }))),
      );

      const result = await conn.request({
        method: "DELETE",
        path: "/messages/123",
      });

      expect(result.status).toBe(204);
      expect(result.body).toBeNull();
    });

    test("handles non-JSON response body", async () => {
      await setupCredential("google");
      const conn = createConnection();

      globalThis.fetch = fetchMock(
        mock(() =>
          Promise.resolve(new Response("plain text response", { status: 200 })),
        ),
      );

      const result = await conn.request({
        method: "GET",
        path: "/raw",
      });

      expect(result.status).toBe(200);
      expect(result.body).toBe("plain text response");
    });

    test("preserves non-ASCII binary bytes for media downloads", async () => {
      await setupCredential("google");
      const conn = createConnection();
      const binary = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00,
      ]);

      globalThis.fetch = fetchMock(
        mock(() =>
          Promise.resolve(
            new Response(binary, {
              status: 200,
              headers: { "content-type": "application/octet-stream" },
            }),
          ),
        ),
      );

      const result = await conn.request({
        method: "GET",
        path: "/drive/v3/files/file-123?alt=media",
      });

      expect(result.status).toBe(200);
      expect(Buffer.isBuffer(result.body)).toBe(true);
      assert(result.body instanceof Uint8Array);
      expect(Buffer.from(result.body).equals(binary)).toBe(true);
    });

    test("returns the provider's exact bytes when rawResponseBody is set", async () => {
      await setupCredential("google");
      const conn = createConnection();
      const raw = Buffer.from(
        '{\n  "id": "pm_1",\n  "amount":   9007199254740993,\n  "id": "pm_2"\n}\n',
        "utf8",
      );

      globalThis.fetch = fetchMock(
        mock(() =>
          Promise.resolve(
            new Response(raw, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      );

      const result = await conn.request({
        method: "GET",
        path: "/payment_methods",
        rawResponseBody: true,
      });

      expect(Buffer.isBuffer(result.body)).toBe(true);
      assert(Buffer.isBuffer(result.body));
      expect(result.body.equals(raw)).toBe(true);
    });

    test("parses JSON when rawResponseBody is unset", async () => {
      await setupCredential("google");
      const conn = createConnection();
      const raw = Buffer.from(
        '{\n  "id": "pm_1",\n  "amount":   9007199254740993,\n  "id": "pm_2"\n}\n',
        "utf8",
      );

      globalThis.fetch = fetchMock(
        mock(() =>
          Promise.resolve(
            new Response(raw, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      );

      const result = await conn.request({
        method: "GET",
        path: "/payment_methods",
      });

      // The lossy path every existing caller still gets: the duplicate key
      // collapses and the oversized integer rounds.
      expect(result.body).toEqual({ id: "pm_2", amount: 9007199254740992 });
    });

    test("returns a 302 verbatim when manualRedirect is set", async () => {
      await setupCredential("google");
      const conn = createConnection();

      const redirectFetch = mock((..._args: Parameters<typeof fetch>) =>
        Promise.resolve(
          new Response("moved", {
            status: 302,
            headers: {
              location: "https://files.example.com/blob/abc",
              "content-type": "text/plain",
            },
          }),
        ),
      );
      globalThis.fetch = fetchMock(redirectFetch);

      const result = await conn.request({
        method: "POST",
        path: "/files",
        body: { name: "report" },
        manualRedirect: true,
      });

      expect(redirectFetch.mock.calls[0][1]?.redirect).toBe("manual");
      expect(result.status).toBe(302);
      expect(result.headers["location"]).toBe(
        "https://files.example.com/blob/abc",
      );
      expect(result.body).toBe("moved");
      // One upstream call: the redirect was surfaced, not walked.
      expect(redirectFetch).toHaveBeenCalledTimes(1);
    });

    test("follows redirects when manualRedirect is unset", async () => {
      await setupCredential("google");
      const conn = createConnection();

      await conn.request({ method: "GET", path: "/messages" });

      expect(mockFetch.mock.calls[0][1]?.redirect).toBe("follow");
    });

    test("returns response headers", async () => {
      await setupCredential("google");
      const conn = createConnection();

      globalThis.fetch = fetchMock(
        mock(() =>
          Promise.resolve(
            new Response(JSON.stringify({}), {
              status: 200,
              headers: {
                "x-ratelimit-remaining": "99",
                "content-type": "application/json",
              },
            }),
          ),
        ),
      );

      const result = await conn.request({
        method: "GET",
        path: "/messages",
      });

      expect(result.headers["x-ratelimit-remaining"]).toBe("99");
    });

    test("includes custom request headers", async () => {
      await setupCredential("google");
      const conn = createConnection();

      await conn.request({
        method: "GET",
        path: "/messages",
        headers: { "X-Custom-Header": "custom-value" },
      });

      const [, init] = mockFetch.mock.calls[0];
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Custom-Header")).toBe("custom-value");
      expect(headers.get("Authorization")).toBe("Bearer test-access-token");
    });

    test("sends the token in the provider's own header when one is configured", async () => {
      // Shopify's Admin API reads X-Shopify-Access-Token and ignores
      // Authorization, so a Bearer header reaches the shop unauthenticated.
      await setupCredential("google");
      const conn = new UserOAuthConnection({
        id: "conn-google",
        provider: "google",
        baseUrl: "https://example-store.myshopify.com",
        accountInfo: null,
        tokenHeader: { name: "X-Shopify-Access-Token", valuePrefix: "" },
      });

      await conn.request({
        method: "GET",
        path: "/admin/api/2026-07/shop.json",
        // A caller-supplied Authorization must not ride along.
        headers: { Authorization: "Bearer caller-supplied" },
      });

      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe(
        "https://example-store.myshopify.com/admin/api/2026-07/shop.json",
      );
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Shopify-Access-Token")).toBe("test-access-token");
      expect(headers.has("Authorization")).toBe(false);
    });

    test("keeps the value prefix from the token header template", async () => {
      await setupCredential("google");
      const conn = new UserOAuthConnection({
        id: "conn-google",
        provider: "google",
        baseUrl: "https://discord.com/api",
        accountInfo: null,
        tokenHeader: { name: "Authorization", valuePrefix: "Bot " },
      });

      await conn.request({ method: "GET", path: "/users/@me" });

      const [, init] = mockFetch.mock.calls[0];
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bot test-access-token");
    });

    test("uses Telegram Bot API token URL format without Bearer auth", async () => {
      await setupTelegramCredential();
      const conn = createConnection("telegram");

      const result = await conn.request({
        method: "GET",
        path: "/getMe",
      });

      expect(result.status).toBe(200);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe("https://api.telegram.org/bottelegram-test-token/getMe");
      const headers = new Headers(init?.headers);
      expect(headers.has("Authorization")).toBe(false);
    });

    test("does not double-prefix Telegram paths that already include bot token", async () => {
      await setupTelegramCredential();
      const conn = createConnection("telegram");

      await conn.request({
        method: "GET",
        path: "/bottelegram-test-token/getMe",
      });

      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe("https://api.telegram.org/bottelegram-test-token/getMe");
      const headers = new Headers(init?.headers);
      expect(headers.has("Authorization")).toBe(false);
    });

    test("returns Telegram 401 responses without OAuth refresh", async () => {
      await setupTelegramCredential();
      const conn = createConnection("telegram");
      const refreshCallsBefore = refreshes;

      globalThis.fetch = fetchMock(
        mock(() =>
          Promise.resolve(new Response("Unauthorized", { status: 401 })),
        ),
      );

      const result = await conn.request({
        method: "GET",
        path: "/getMe",
      });

      expect(result.status).toBe(401);
      expect(result.body).toBe("Unauthorized");
      expect(refreshes).toBe(refreshCallsBefore);
    });
  });

  describe("proactive token refresh", () => {
    test("refreshes token when near expiry (within 5-minute buffer)", async () => {
      // Set token to expire in 2 minutes (within 5-min buffer)
      await setupCredential("google", {
        expiresAt: Date.now() + 2 * 60 * 1000,
      });
      const conn = createConnection();

      await conn.request({
        method: "GET",
        path: "/messages",
      });

      // Token should have been refreshed proactively
      expect(refreshes).toBeGreaterThan(0);

      // The request should use the refreshed token
      const [, init] = mockFetch.mock.calls[0];
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe(
        "Bearer refreshed-access-token",
      );
    });
  });

  describe("withToken()", () => {
    test("provides valid token to callback", async () => {
      await setupCredential("google");
      const conn = createConnection();

      const result = await conn.withToken(async (token) => {
        return `got-${token}`;
      });

      expect(result).toBe("got-test-access-token");
    });

    test("retries callback on 401 error", async () => {
      await setupCredential("google");
      const conn = createConnection();

      let callCount = 0;
      const result = await conn.withToken(async (token) => {
        callCount++;
        if (callCount === 1) {
          throw Object.assign(new Error("Unauthorized"), { status: 401 });
        }
        return `got-${token}`;
      });

      expect(callCount).toBe(2);
      expect(result).toBe("got-refreshed-access-token");
      expect(refreshes).toBeGreaterThan(0);
    });
  });

  describe("missing credential", () => {
    test("throws when no access token exists", async () => {
      const conn = createConnection();

      await expect(
        conn.request({ method: "GET", path: "/messages" }),
      ).rejects.toThrow(/No access token found/);
    });
  });
});

describe("resolveOAuthConnection", () => {
  test("returns a UserOAuthConnection for valid credential", async () => {
    await setupCredential("google");
    const conn = await resolveOAuthConnection("google");

    expect(conn).toBeInstanceOf(UserOAuthConnection);
    expect(conn.provider).toBe("google");
  });

  test("throws when no credential metadata exists", async () => {
    await expect(resolveOAuthConnection("unknown")).rejects.toThrow(
      /No active OAuth connection found for provider "unknown"/,
    );
  });

  test("throws when no base URL configured", async () => {
    await setupCredential("custom-service");
    await expect(resolveOAuthConnection("custom-service")).rejects.toThrow(
      /OAuth provider "custom-service" has no base URL configured/,
    );
  });
});
