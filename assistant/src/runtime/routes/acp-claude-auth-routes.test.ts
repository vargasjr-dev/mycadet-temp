import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { useCredentialRecords } from "../../__tests__/helpers/credential-records.js";
import { useMemorySecureKeys } from "../../__tests__/helpers/secure-keys.js";
import { useTestEnv } from "../../__tests__/helpers/test-env.js";
/**
 * Tests for the Connect Claude OAuth routes.
 *
 * The local (loopback) path: `start` binds a real loopback via the oauth2 layer
 * (default, un-mocked) so we assert it produces a genuine Claude authorize URL
 * with a localhost `/callback` redirect and registers pending state. The
 * capture/exchange/store path is driven by overriding `prepareOAuth2Flow` with a
 * controllable completion so we can flip it to resolved (connected) or rejected
 * (error) without real network.
 *
 * The cloud (manual) path: with IS_CONTAINERIZED=true and the flag on,
 * `start` returns `mode: "manual"` with the manual redirect URI, and `exchange`
 * stores the token from a pasted `code#state` (or a raw code + state). With the
 * flag off it fails closed. `exchangeCodeForTokens` is mocked so no real network
 * is hit.
 */
// ---------------------------------------------------------------------------
// Mocks — wired BEFORE importing the module under test.
// ---------------------------------------------------------------------------
import { mockHttp } from "../../__tests__/requests-mock.js";
import {
  ACP_OAUTH_EXPIRES_AT_FIELD,
  ACP_OAUTH_REFRESH_TOKEN_FIELD,
  ACP_OAUTH_TOKEN_FIELD,
  ACP_SERVICE,
} from "../../acp/acp-credentials.js";
import { credentialKey } from "../../security/credential-key.js";
import type { RouteHandlerArgs } from "./types.js";
const actualClaudeOauth = await import("../../acp/acp-claude-oauth.js");
const { CLAUDE_MANUAL_REDIRECT_URI, CLAUDE_OAUTH_CONFIG } = actualClaudeOauth;
useCredentialRecords();
const accessKey = credentialKey(ACP_SERVICE, ACP_OAUTH_TOKEN_FIELD);
let keys: Record<string, string>;
const {
  ROUTES,
  claudeAuthStartResponseSchema,
  claudeAuthStatusResponseSchema,
} = await import("./acp-claude-auth-routes.js");

const startHandler = ROUTES.find(
  (r) => r.operationId === "acp_claude_auth_start",
)!.handler;
const statusHandler = ROUTES.find(
  (r) => r.operationId === "acp_claude_auth_status",
)!.handler;
const exchangeHandler = ROUTES.find(
  (r) => r.operationId === "acp_claude_auth_exchange",
)!.handler;
const connectedHandler = ROUTES.find(
  (r) => r.operationId === "acp_claude_auth_connected",
)!.handler;

const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

type StatusResult = z.infer<typeof claudeAuthStatusResponseSchema>;

async function startAuth(args: RouteHandlerArgs = {}) {
  return claudeAuthStartResponseSchema.parse(await startHandler(args));
}

function getStatus(state: string): StatusResult {
  return claudeAuthStatusResponseSchema.parse(
    statusHandler({ pathParams: { state } }),
  );
}

/** Poll the status handler until it reaches `target` (or give up). */
async function waitForStatus(
  state: string,
  target: StatusResult["status"],
): Promise<StatusResult> {
  for (let i = 0; i < 40; i++) {
    const status = getStatus(state);
    if (status.status === target) {
      return status;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`status for ${state} never reached ${target}`);
}

useTestEnv("IS_CONTAINERIZED");
const browserFetch = globalThis.fetch;
let rejectExchange = false;
const exchanges = () =>
  mockHttp()
    .calls()
    .filter((c) => c.url === CLAUDE_OAUTH_CONFIG.tokenExchangeUrl);
async function redirect(state: string, authUrl: string, code: string) {
  const callback = new URL(new URL(authUrl).searchParams.get("redirect_uri")!);
  callback.searchParams.set("state", state);
  callback.searchParams.set("code", code);
  await browserFetch(callback).catch(() =>
    browserFetch(callback.href.replace("//localhost:", "//[::1]:")),
  );
}

beforeEach(() => {
  rejectExchange = false;
  mockHttp().on(CLAUDE_OAUTH_CONFIG.tokenExchangeUrl, ({ body }) => {
    if (rejectExchange) {
      return Response.json(
        { error: "invalid_grant", error_description: "token exchange failed" },
        { status: 400 },
      );
    }
    const manual =
      z.object({ redirect_uri: z.string() }).parse(body).redirect_uri ===
      CLAUDE_MANUAL_REDIRECT_URI;
    return {
      access_token: manual ? "sk-ant-oat-manual" : "sk-ant-oat-access",
      refresh_token: manual ? "refresh-manual" : "refresh-xyz",
      expires_in: 3600,
      scope: "user:inference",
      token_type: "Bearer",
    };
  });
  keys = useMemorySecureKeys();
});

// ---------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------

describe("acp_claude_auth_start", () => {
  test("returns a well-formed Claude authorize URL with a localhost /callback redirect and registers pending state", async () => {
    // Uses the real prepareOAuth2Flow (binds an ephemeral loopback port).
    const result = await startAuth();

    const url = new URL(result.authorize_url);
    expect(`${url.origin}${url.pathname}`).toBe(
      CLAUDE_OAUTH_CONFIG.authorizeUrl,
    );
    expect(url.searchParams.get("client_id")).toBe(CLAUDE_CLIENT_ID);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");

    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    expect(redirectUri).toMatch(/^http:\/\/localhost:\d+\/callback$/);

    // The loopback flow performs a REAL redirect to the localhost callback;
    // `code=true` (render the code on the page) belongs to the manual flow
    // only and must not leak into this URL.
    expect(url.searchParams.get("code")).toBeNull();

    expect(result.state).toBeTruthy();
    expect(url.searchParams.get("state")).toBe(result.state);

    // The flow is now tracked as pending.
    expect(getStatus(result.state)).toEqual({ status: "pending" });

    // Close the real loopback server this flow bound: left alone it lingers
    // until the oauth2 helper's multi-minute callback timeout, keeping this
    // file's event loop alive and slowing CI. Driving the callback with an
    // `error` settles + closes the server without any token exchange; awaiting
    // the errored status guarantees cleanup ran before the test returns.
    await browserFetch(
      `${redirectUri}?state=${encodeURIComponent(result.state)}&error=connect_test_cleanup`,
    );
    await waitForStatus(result.state, "error");
  });

  test("client `preferManual` forces the manual path on a non-containerized host", async () => {
    // A browser remote from a self-hosted (non-containerized) assistant can't
    // reach its loopback, so it opts into the manual paste flow.

    const result = await startAuth({
      body: { preferManual: true },
    });

    expect(result.mode).toBe("manual");
    expect(new URL(result.authorize_url).searchParams.get("redirect_uri")).toBe(
      CLAUDE_MANUAL_REDIRECT_URI,
    );
    // Manual path never binds a loopback.
    expect(exchanges()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// capture -> connected
// ---------------------------------------------------------------------------

describe("loopback capture", () => {
  test("stores the token and flips status pending -> connected", async () => {
    const { state, authorize_url } = await startAuth();
    // Before the redirect is captured, the flow is pending.
    expect(getStatus(state).status).toBe("pending");

    await redirect(state, authorize_url, "abc");

    const status = await waitForStatus(state, "connected");
    expect(status).toEqual({ status: "connected" });

    expect(keys[accessKey]).toBe("sk-ant-oat-access");
    expect(
      keys[credentialKey(ACP_SERVICE, ACP_OAUTH_REFRESH_TOKEN_FIELD)],
    ).toBe("refresh-xyz");
    expect(
      Number(keys[credentialKey(ACP_SERVICE, ACP_OAUTH_EXPIRES_AT_FIELD)]),
    ).toBeGreaterThan(Date.now());
  });

  test("flips status to error when the exchange fails", async () => {
    rejectExchange = true;
    const { state, authorize_url } = await startAuth();
    await redirect(state, authorize_url, "bad");

    const status = await waitForStatus(state, "error");
    expect(status.status).toBe("error");
    expect(status.error).toContain("token exchange failed");
    expect(keys[accessKey]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

describe("acp_claude_auth_connected", () => {
  test("reports connected:true when a token is present", async () => {
    keys[accessKey] = "sk-ant-oat-test";
    expect(await connectedHandler({})).toEqual({ connected: true });
  });

  test("reports connected:false when no token is stored", async () => {
    expect(await connectedHandler({})).toEqual({ connected: false });
  });
});

describe("acp_claude_auth_status", () => {
  test("unknown state yields a 404 error, not a 500", () => {
    let thrown: unknown;
    try {
      getStatus("no-such-state");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toHaveProperty("statusCode", 404);
  });
});

// ---------------------------------------------------------------------------
// start — cloud/manual branch
// ---------------------------------------------------------------------------

describe("acp_claude_auth_start (cloud/manual)", () => {
  test("containerized host returns mode:manual with the manual redirect URI", async () => {
    process.env.IS_CONTAINERIZED = "true";

    const result = await startAuth();

    expect(result.mode).toBe("manual");
    const url = new URL(result.authorize_url);
    expect(`${url.origin}${url.pathname}`).toBe(
      CLAUDE_OAUTH_CONFIG.authorizeUrl,
    );
    expect(url.searchParams.get("redirect_uri")).toBe(
      CLAUDE_MANUAL_REDIRECT_URI,
    );
    expect(url.searchParams.get("client_id")).toBe(CLAUDE_CLIENT_ID);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe(result.state);
    // Manual flow requires `code=true` so the callback page renders the
    // `code#state` string to paste back.
    expect(url.searchParams.get("code")).toBe("true");

    // The manual path must not bind a loopback.
    expect(exchanges()).toHaveLength(0);
    // Tracked as pending so a subsequent status poll doesn't 404.
    expect(getStatus(result.state).status).toBe("pending");
  });
});

// ---------------------------------------------------------------------------
// exchange — cloud/manual branch
// ---------------------------------------------------------------------------

describe("acp_claude_auth_exchange", () => {
  /** Start a manual flow and return its state. */
  async function startManual(): Promise<string> {
    process.env.IS_CONTAINERIZED = "true";
    const result = await startAuth();
    return result.state;
  }

  test("valid `code#state` paste stores the token and returns ok", async () => {
    const state = await startManual();

    const res = await exchangeHandler({
      body: { code: `auth-code-123#${state}`, state: "" },
    });

    expect(res).toHaveProperty("ok", true);
    expect(exchanges()).toHaveLength(1);
    const call = z.looseObject({ code: z.string() }).parse(exchanges()[0].body);
    // Exchanged with the code portion + the manual redirect URI.
    expect(call.code).toBe("auth-code-123");
    expect(call.redirect_uri).toBe(CLAUDE_MANUAL_REDIRECT_URI);
    expect(call.code_verifier).toBeTruthy(); // PKCE verifier from the start call
    expect(keys[accessKey]).toBe("sk-ant-oat-manual");
    expect(
      keys[credentialKey(ACP_SERVICE, ACP_OAUTH_REFRESH_TOKEN_FIELD)],
    ).toBe("refresh-manual");
    expect(
      Number(keys[credentialKey(ACP_SERVICE, ACP_OAUTH_EXPIRES_AT_FIELD)]),
    ).toBeGreaterThan(Date.now());

    // The pending entry is consumed — a second exchange fails.
    await expect(
      exchangeHandler({ body: { code: `x#${state}`, state: "" } }),
    ).rejects.toThrow(/invalid or expired/i);
  });

  test("raw code + separate state stores the token and returns ok", async () => {
    const state = await startManual();

    const res = await exchangeHandler({
      body: { code: "raw-code-xyz", state },
    });

    expect(res).toHaveProperty("ok", true);
    const call = z.looseObject({ code: z.string() }).parse(exchanges()[0].body);
    expect(call.code).toBe("raw-code-xyz");
    expect(keys[accessKey]).toBe("sk-ant-oat-manual");
    expect(
      keys[credentialKey(ACP_SERVICE, ACP_OAUTH_REFRESH_TOKEN_FIELD)],
    ).toBe("refresh-manual");
    expect(
      Number(keys[credentialKey(ACP_SERVICE, ACP_OAUTH_EXPIRES_AT_FIELD)]),
    ).toBeGreaterThan(Date.now());
  });

  test("malformed paste (no `#`, no state) is rejected", async () => {
    await startManual();

    await expect(
      exchangeHandler({ body: { code: "no-hash-no-state", state: "" } }),
    ).rejects.toThrow(/code#state|malformed/i);
    expect(exchanges()).toHaveLength(0);
  });

  test("unknown state is rejected cleanly", async () => {
    await expect(
      exchangeHandler({ body: { code: "some-code#never-started", state: "" } }),
    ).rejects.toThrow(/invalid or expired/i);
    expect(exchanges()).toHaveLength(0);
  });

  test("expired state is rejected cleanly", async () => {
    const state = await startManual();

    const realNow = Date.now;
    Date.now = () => realNow() + 11 * 60 * 1000; // past the 10-minute TTL
    try {
      await expect(
        exchangeHandler({ body: { code: `c#${state}`, state: "" } }),
      ).rejects.toThrow(/expired/i);
    } finally {
      Date.now = realNow;
    }
    expect(exchanges()).toHaveLength(0);
  });

  test("exchange failure yields a 400 (not 500) and the flow is not left pending", async () => {
    const state = await startManual();
    rejectExchange = true;

    let thrown: unknown;
    try {
      await exchangeHandler({ body: { code: `bad#${state}`, state: "" } });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toHaveProperty("statusCode", 400);

    // The flow is marked errored (not left pending) and the token is not stored.
    expect(getStatus(state).status).toBe("error");
    expect(keys[accessKey]).toBeUndefined();
  });
});
