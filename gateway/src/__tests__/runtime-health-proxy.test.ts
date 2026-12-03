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

let healthConfig: GatewayConfig;
let healthTimeoutMs = 30_000;

mock.module("../config.js", () => ({
  getRuntimeTimeoutMs: () => healthTimeoutMs,
  getAssistantRuntimeBaseUrl: () => healthConfig?.assistantRuntimeBaseUrl ?? "http://127.0.0.1:7821",
      getTunnelBaseUrl: () => healthConfig?.tunnelBaseUrl,
      getGatewayPort: () => healthConfig?.port ?? 7830,
}));

const { handleRuntimeHealth } =
  await import("../http/routes/runtime-health-proxy.js");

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

describe("runtime health proxy", () => {
  test("forwards to runtime /v1/health", async () => {
    const captured: string[] = [];
    fetchMock = mock(async (input: string | URL | Request) => {
      captured.push(String(input));
      return new Response(JSON.stringify({ status: "healthy" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    healthConfig = makeConfig();
    const res = await handleRuntimeHealth(
      new Request("http://localhost:7830/v1/health"),
    );

    expect(res.status).toBe(200);
    expect(captured).toEqual(["http://localhost:7821/v1/health"]);
    expect(await res.json()).toEqual({ status: "healthy" });
  });

  test("replaces caller auth with the forwarded service identity", async () => {
    let capturedHeaders: Headers | undefined;
    fetchMock = mock(
      async (_input: string | URL | Request, init?: RequestInit) => {
        capturedHeaders = init?.headers as unknown as Headers;
        return new Response("ok", { status: 200 });
      },
    );

    healthConfig = makeConfig();
    const res = await handleRuntimeHealth(
      new Request("http://localhost:7830/v1/health", {
        headers: {
          authorization: "Bearer caller-token",
          host: "localhost:7830",
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(capturedHeaders?.get("x-cadet-subject")).toBe("svc:gateway:self");
    expect(capturedHeaders?.get("x-cadet-principal-type")).toBe("svc_gateway");
    expect(capturedHeaders?.has("host")).toBe(false);
  });

  test("returns 504 on timeout", async () => {
    fetchMock = mock(async () => {
      throw new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      );
    });

    healthTimeoutMs = 100;
    const res = await handleRuntimeHealth(
      new Request("http://localhost:7830/v1/health"),
    );

    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({ error: "Gateway Timeout" });
  });
});
