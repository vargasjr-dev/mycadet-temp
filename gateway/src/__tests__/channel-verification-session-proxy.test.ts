import { describe, test, expect, mock, afterEach } from "bun:test";
import { initSigningKey } from "../auth/token-service.js";
import { setTestSigningKey } from "./helpers/signing-key.js";
type GatewayConfig = {
  assistantRuntimeBaseUrl?: string;
  tunnelBaseUrl?: string;
  port?: number;
};

setTestSigningKey();
initSigningKey();

type FetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;
let fetchMock: ReturnType<typeof mock<FetchFn>> = mock(
  async () => new Response(),
);

mock.module("../fetch.js", () => ({
  fetchImpl: (...args: Parameters<FetchFn>) => fetchMock(...args),
}));

let cvsConfig: GatewayConfig;
let cvsTimeoutMs = 30_000;

mock.module("../config.js", () => ({
  getRuntimeTimeoutMs: () => cvsTimeoutMs,
  getAssistantRuntimeBaseUrl: () => cvsConfig?.assistantRuntimeBaseUrl ?? "http://127.0.0.1:7821",
      getTunnelBaseUrl: () => cvsConfig?.tunnelBaseUrl,
      getGatewayPort: () => cvsConfig?.port ?? 7830,
}));

const {
  handleCancelVerificationSession,
  handleCreateVerificationSession,
  handleGetVerificationStatus,
  handleResendVerificationSession,
} = await import("../http/routes/channel-verification-session-proxy.js");

function makeConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  const merged: GatewayConfig = {
    assistantRuntimeBaseUrl: "http://localhost:7821",
    port: 7830,
    ...overrides,
  };
  return merged;
}

afterEach(() => {
  fetchMock = mock(async () => new Response());
});

describe("channel verification session proxy", () => {
  test("forwards all verification session endpoints to the runtime", async () => {
    const captured: string[] = [];
    fetchMock = mock(async (input: string | URL | Request) => {
      captured.push(String(input));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    cvsConfig = makeConfig();

    await handleCreateVerificationSession(
      new Request("http://localhost:7830/v1/channel-verification-sessions", {
        method: "POST",
      }),
    );
    await handleGetVerificationStatus(
      new Request(
        "http://localhost:7830/v1/channel-verification-sessions/status?channel=phone",
        { method: "GET" },
      ),
    );
    await handleCreateVerificationSession(
      new Request("http://localhost:7830/v1/channel-verification-sessions", {
        method: "POST",
      }),
    );
    await handleResendVerificationSession(
      new Request(
        "http://localhost:7830/v1/channel-verification-sessions/resend",
        { method: "POST" },
      ),
    );
    await handleCancelVerificationSession(
      new Request("http://localhost:7830/v1/channel-verification-sessions", {
        method: "DELETE",
      }),
    );

    expect(captured).toEqual([
      "http://localhost:7821/v1/channel-verification-sessions",
      "http://localhost:7821/v1/channel-verification-sessions/status?channel=phone",
      "http://localhost:7821/v1/channel-verification-sessions",
      "http://localhost:7821/v1/channel-verification-sessions/resend",
      "http://localhost:7821/v1/channel-verification-sessions",
    ]);
  });

  test("replaces caller auth with runtime auth", async () => {
    let capturedHeaders: Headers | undefined;
    let capturedBody = "";
    fetchMock = mock(
      async (_input: string | URL | Request, init?: RequestInit) => {
        capturedHeaders = init?.headers as unknown as Headers;
        if (init?.body) {
          capturedBody = new TextDecoder().decode(init.body as ArrayBuffer);
        }
        return new Response("ok", { status: 200 });
      },
    );

    cvsConfig = makeConfig();
    const res = await handleCreateVerificationSession(
      new Request("http://localhost:7830/v1/channel-verification-sessions", {
        method: "POST",
        headers: {
          authorization: "Bearer caller-token",
          "content-type": "application/json",
          host: "localhost:7830",
        },
        body: JSON.stringify({
          channel: "phone",
          destination: "+15551234567",
        }),
      }),
    );

    expect(res.status).toBe(200);
    expect(capturedBody).toBe(
      '{"channel":"phone","destination":"+15551234567"}',
    );
    // The daemon verifies no tokens — the gateway asserts its service
    // identity in x-cadet-* headers, never a bearer.
    expect(capturedHeaders?.get("x-cadet-subject")).toBe("svc:gateway:self");
    expect(capturedHeaders?.get("x-cadet-scope-profile")).toBe(
      "gateway_service_v1",
    );
    expect(capturedHeaders?.get("authorization")).toBeNull();
    expect(capturedHeaders?.has("host")).toBe(false);
  });

  test("passes through upstream client errors", async () => {
    fetchMock = mock(async () => {
      return new Response(
        JSON.stringify({ success: false, error: "invalid_destination" }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );
    });

    cvsConfig = makeConfig();
    const res = await handleCreateVerificationSession(
      new Request("http://localhost:7830/v1/channel-verification-sessions", {
        method: "POST",
      }),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      success: false,
      error: "invalid_destination",
    });
  });

  test("returns 504 when upstream times out", async () => {
    fetchMock = mock(async () => {
      throw new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      );
    });

    cvsTimeoutMs = 100;
    const res = await handleGetVerificationStatus(
      new Request(
        "http://localhost:7830/v1/channel-verification-sessions/status?channel=phone",
      ),
    );

    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({ error: "Gateway Timeout" });
  });

  test("returns 502 when runtime is unreachable", async () => {
    fetchMock = mock(async () => {
      throw new Error("Connection refused");
    });

    cvsConfig = makeConfig();
    const res = await handleGetVerificationStatus(
      new Request(
        "http://localhost:7830/v1/channel-verification-sessions/status?channel=phone",
      ),
    );

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Bad Gateway" });
  });
});
