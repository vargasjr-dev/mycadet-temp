import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { fetchMock } from "../../__tests__/helpers/fetch-mock.js";
import { clearProviderConnections } from "../../__tests__/helpers/provider-connections.js";
import { memorySecureKeyBackend } from "../../__tests__/helpers/secure-keys.js";
import { waitFor } from "../../__tests__/helpers/wait-for.js";
import { useWorkspaceDatabase } from "../../__tests__/helpers/workspace-database.js";
import {
  OPENAI_DEVICE_AUTH_TOKEN_URL,
  OPENAI_DEVICE_AUTH_USERCODE_URL,
} from "../../security/openai-device-auth.js";
import { setSecureKeyBackendForTesting } from "../../security/secure-keys.js";
useWorkspaceDatabase();
const access = "credential/chatgpt/access_token";
let mintCount = 0;
let storeGate: Promise<void> | undefined;
let storeStarted = false;
let keys: Record<string, string>;
const originalFetch = globalThis.fetch;
const polls: Array<{
  signal: AbortSignal;
  reply: (response: Response) => void;
}> = [];
let exchange: ReturnType<typeof Promise.withResolvers<Response>>;
const approve = () =>
  polls
    .at(-1)!
    .reply(
      Response.json({ authorization_code: "code", code_verifier: "verifier" }),
    );
function finish() {
  exchange.resolve(
    Response.json({
      access_token: "access-1",
      refresh_token: "refresh-1",
      expires_in: 3600,
      scope: "openid",
    }),
  );
}
let exchanging = false;
beforeEach(() => {
  clearProviderConnections();
  keys = {};
  storeStarted = false;
  storeGate = undefined;
  const backend = memorySecureKeyBackend(keys);
  setSecureKeyBackendForTesting({
    ...backend,
    async set(account, value) {
      if (account === access) {
        storeStarted = true;
        await storeGate;
      }
      return backend.set(account, value);
    },
  });
  polls.length = 0;
  exchange = Promise.withResolvers<Response>();
  exchanging = false;
  globalThis.fetch = fetchMock(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === OPENAI_DEVICE_AUTH_USERCODE_URL) {
        return Response.json({
          device_auth_id: "device-" + ++mintCount,
          user_code: "AMOO-SIISY",
          expires_at: "2099-01-01T00:00:00Z",
          interval: "5",
        });
      }
      if (url === OPENAI_DEVICE_AUTH_TOKEN_URL && init?.signal) {
        const signal = init.signal;
        return new Promise<Response>((resolve, reject) => {
          polls.push({ signal, reply: resolve });
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      }
      if (url === "https://auth.openai.com/oauth/token") {
        exchanging = true;
        return exchange.promise;
      }
      throw new Error("Unexpected URL " + url);
    },
  );
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const { ROUTES } = await import("./chatgpt-subscription-auth-routes.js");

const startDeviceAuthHandler = ROUTES.find(
  (r) => r.operationId === "inference_chatgpt_subscription_device_auth",
)!.handler;
const deviceAuthStatusHandler = ROUTES.find(
  (r) => r.operationId === "inference_chatgpt_subscription_device_auth_status",
)!.handler;
const cancelDeviceAuthHandler = ROUTES.find(
  (r) => r.operationId === "inference_chatgpt_subscription_device_auth_cancel",
)!.handler;
const startAuthHandler = ROUTES.find(
  (r) => r.operationId === "inference_chatgpt_subscription_auth",
)!.handler;

interface DeviceStartResult {
  state: string;
  user_code: string;
  verification_url: string;
  expires_at: string;
  interval_seconds: number;
}

interface StatusResult {
  status: "pending" | "connected" | "error";
  error?: string;
  error_code?: string;
}

async function startDeviceAuth(): Promise<DeviceStartResult> {
  return z
    .looseObject({
      state: z.string(),
      user_code: z.string(),
      verification_url: z.string(),
      expires_at: z.string(),
      interval_seconds: z.number(),
    })
    .parse(await startDeviceAuthHandler({}));
}

function readStatus(state: string): StatusResult {
  return z
    .looseObject({
      status: z.union([
        z.literal("pending"),
        z.literal("error"),
        z.literal("connected"),
      ]),
      error: z.string().optional(),
      error_code: z.string().optional(),
    })
    .parse(deviceAuthStatusHandler({ pathParams: { state } }));
}

function cancelDeviceAuth(state: string): { cancelled: boolean } {
  return z
    .looseObject({ cancelled: z.boolean() })
    .parse(cancelDeviceAuthHandler({ pathParams: { state } }));
}

describe("chatgpt subscription device auth routes", () => {
  test("returns the user code immediately and starts pending", async () => {
    const result = await startDeviceAuth();

    expect(result).toEqual({
      state: "device-" + mintCount,
      user_code: "AMOO-SIISY",
      verification_url: "https://auth.openai.com/codex/device",
      expires_at: "2099-01-01T00:00:00Z",
      interval_seconds: 5,
    });
    expect(polls).toHaveLength(1);
    expect(readStatus(result.state)).toEqual({ status: "pending" });
  });

  test("stores the tokens and flips to connected when the poll succeeds", async () => {
    const result = await startDeviceAuth();

    approve();
    finish();
    await waitFor(() => readStatus(result.state).status !== "pending");

    expect(keys[access]).toBe("access-1");
    expect(keys["credential/chatgpt/refresh_token"]).toBe("refresh-1");
    expect(readStatus(result.state)).toEqual({ status: "connected" });
  });

  test("reports the provider error code when the poll fails", async () => {
    const result = await startDeviceAuth();

    polls[0].reply(
      Response.json(
        {
          error: {
            message: "Device auth is off.",
            code: "deviceauth_not_enabled",
          },
        },
        { status: 400 },
      ),
    );
    await Bun.sleep(0);

    expect(storeStarted).toBe(false);
    expect(readStatus(result.state)).toEqual({
      status: "error",
      error: "Device auth is off.",
      error_code: "deviceauth_not_enabled",
    });
  });

  test("falls back to a generic code for a non-device-auth failure", async () => {
    const result = await startDeviceAuth();

    approve();
    exchange.resolve(
      Response.json({ error: "invalid_grant" }, { status: 400 }),
    );
    await Bun.sleep(0);

    expect(readStatus(result.state)).toEqual({
      status: "error",
      error: expect.stringContaining("invalid_grant"),
      error_code: "device_auth_failed",
    });
  });

  test("404s an unknown state", async () => {
    expect(() => readStatus("deviceauth_missing")).toThrow(
      /No active ChatGPT device sign-in/,
    );
  });
});

describe("chatgpt subscription device auth cancellation", () => {
  test("stops the poll and reports the flow aborted", async () => {
    const result = await startDeviceAuth();

    expect(cancelDeviceAuth(result.state)).toEqual({ cancelled: true });

    expect(polls[0]?.signal.aborted).toBe(true);
    const status = readStatus(result.state);
    expect(status.status).toBe("error");
    expect(status.error_code).toBe("aborted");
    await Bun.sleep(0);
    expect(readStatus(result.state).error_code).toBe("aborted");
  });

  test("leaves a flow that already settled alone", async () => {
    const result = await startDeviceAuth();

    approve();
    finish();
    await waitFor(() => readStatus(result.state).status !== "pending");

    expect(cancelDeviceAuth(result.state)).toEqual({ cancelled: false });
    expect(readStatus(result.state)).toEqual({ status: "connected" });
  });

  test("starting a flow aborts the one before it", async () => {
    const first = await startDeviceAuth();
    const second = await startDeviceAuth();
    await Bun.sleep(0);

    expect(second.state).not.toBe(first.state);
    expect(polls[0]?.signal.aborted).toBe(true);
    expect(polls[1]?.signal.aborted).toBe(false);

    const firstStatus = readStatus(first.state);
    expect(firstStatus.status).toBe("error");
    expect(firstStatus.error_code).toBe("aborted");
    expect(readStatus(second.state)).toEqual({ status: "pending" });
  });

  test("404s an unknown state", async () => {
    expect(() => cancelDeviceAuth("deviceauth_missing")).toThrow(
      /No active ChatGPT device sign-in/,
    );
  });

  test("discards tokens from a flow cancelled during the exchange", async () => {
    const result = await startDeviceAuth();

    approve();
    await waitFor(() => exchanging);
    expect(cancelDeviceAuth(result.state)).toEqual({ cancelled: true });
    finish();
    await Bun.sleep(0);

    expect(storeStarted).toBe(false);
    const status = readStatus(result.state);
    expect(status.status).toBe("error");
    expect(status.error_code).toBe("aborted");
  });

  test("leaves a flow cancelled mid-store marked aborted", async () => {
    let releaseStore = () => {};
    storeGate = new Promise<void>((resolve) => {
      releaseStore = resolve;
    });
    const result = await startDeviceAuth();

    approve();
    finish();
    await waitFor(() => storeStarted);

    expect(cancelDeviceAuth(result.state)).toEqual({ cancelled: true });
    releaseStore();
    await waitFor(() => !!keys[access]);

    const status = readStatus(result.state);
    expect(status.status).toBe("error");
    expect(status.error_code).toBe("aborted");
  });

  test("a superseded flow cannot store over the one that replaced it", async () => {
    const first = await startDeviceAuth();
    approve();
    await waitFor(() => exchanging);
    const second = await startDeviceAuth();

    finish();
    await Bun.sleep(0);

    expect(storeStarted).toBe(false);
    expect(readStatus(first.state).error_code).toBe("aborted");
    expect(readStatus(second.state)).toEqual({ status: "pending" });
  });
});

describe("chatgpt subscription paste flow", () => {
  test("builds a PKCE authorize URL against OpenAI's client", async () => {
    const result = z
      .looseObject({ authorize_url: z.string(), state: z.string() })
      .parse(await startAuthHandler({}));

    const url = new URL(result.authorize_url);
    expect(url.origin + url.pathname).toBe(
      "https://auth.openai.com/oauth/authorize",
    );
    expect(url.searchParams.get("client_id")).toBe(
      "app_EMoamEEZ73f0CkXaXp7hrann",
    );
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe(result.state);
    expect(url.searchParams.get("redirect_uri")).toBe(
      "http://localhost:1455/auth/callback",
    );
    expect(url.searchParams.get("id_token_add_organizations")).toBe("true");
  });
});
