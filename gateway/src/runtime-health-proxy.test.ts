import { describe, test, expect, mock, afterEach } from "bun:test";
import { initSigningKey } from "./auth/token-service.js";
import { setTestSigningKey } from "./__tests__/helpers/signing-key.js";

afterEach(() => {
  delete process.env.RUNTIME_TIMEOUT_MS;
});

setTestSigningKey();
initSigningKey();

type FetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;
let fetchMock: ReturnType<typeof mock<FetchFn>> = mock(
  async () => new Response(),
);

mock.module("./fetch.js", () => ({
  fetchImpl: (...args: Parameters<FetchFn>) => fetchMock(...args),
}));

const { handleRuntimeHealth } =
  await import("./http/routes/runtime-health-proxy.js");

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
    const res = await handleRuntimeHealth(
      new Request("http://localhost:7830/v1/health"),
    );

    expect(res.status).toBe(200);
    expect(captured).toEqual(["http://127.0.0.1:7821/v1/health"]);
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

    process.env.RUNTIME_TIMEOUT_MS = "100";
    const res = await handleRuntimeHealth(
      new Request("http://localhost:7830/v1/health"),
    );

    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({ error: "Gateway Timeout" });
  });
});
