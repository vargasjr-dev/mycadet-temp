import { describe, test, expect, mock, afterEach } from "bun:test";
import { initSigningKey } from "../auth/token-service.js";
import { setTestSigningKey } from "./helpers/signing-key.js";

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

const {
  handleCancelVerificationSession,
  handleCreateVerificationSession,
  handleGetVerificationStatus,
  handleResendVerificationSession,
} = await import("../http/routes/channel-verification-session-proxy.js");

afterEach(() => {
  fetchMock = mock(async () => new Response());
  delete process.env.RUNTIME_TIMEOUT_MS;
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
      "http://127.0.0.1:7821/v1/channel-verification-sessions",
      "http://127.0.0.1:7821/v1/channel-verification-sessions/status?channel=phone",
      "http://127.0.0.1:7821/v1/channel-verification-sessions",
      "http://127.0.0.1:7821/v1/channel-verification-sessions/resend",
      "http://127.0.0.1:7821/v1/channel-verification-sessions",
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

    const prevTimeout = process.env.RUNTIME_TIMEOUT_MS;
    process.env.RUNTIME_TIMEOUT_MS = "100";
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

    const res = await handleGetVerificationStatus(
      new Request(
        "http://localhost:7830/v1/channel-verification-sessions/status?channel=phone",
      ),
    );

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Bad Gateway" });
  });
});
