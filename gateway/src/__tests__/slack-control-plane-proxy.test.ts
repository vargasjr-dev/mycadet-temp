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

let slackConfig: GatewayConfig;

mock.module("../config.js", () => ({
  getRuntimeTimeoutMs: () => 30000,
  getAssistantRuntimeBaseUrl: () => slackConfig?.assistantRuntimeBaseUrl ?? "http://127.0.0.1:7821",
      getTunnelBaseUrl: () => slackConfig?.tunnelBaseUrl,
      getGatewayPort: () => slackConfig?.port ?? 7830,
}));

const { handleListSlackChannels, handleShareToSlack } =
  await import("../http/routes/slack-control-plane-proxy.js");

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

describe("slack control-plane proxy", () => {
  test("forwards slack share endpoints to the runtime", async () => {
    const captured: string[] = [];
    fetchMock = mock(async (input: string | URL | Request) => {
      captured.push(String(input));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    slackConfig = makeConfig();

    await handleListSlackChannels(
      new Request("http://localhost:7830/v1/slack/channels"),
    );
    await handleShareToSlack(
      new Request("http://localhost:7830/v1/slack/share", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: "C123", text: "hello" }),
      }),
    );

    expect(captured).toEqual([
      "http://localhost:7821/v1/slack/channels",
      "http://localhost:7821/v1/slack/share",
    ]);
  });

  test("forwards query string for channel listing", async () => {
    const captured: string[] = [];
    fetchMock = mock(async (input: string | URL | Request) => {
      captured.push(String(input));
      return new Response(JSON.stringify({ channels: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    slackConfig = makeConfig();

    await handleListSlackChannels(
      new Request("http://localhost:7830/v1/slack/channels?types=public"),
    );

    expect(captured).toEqual([
      "http://localhost:7821/v1/slack/channels?types=public",
    ]);
  });

  test("asserts the gateway service identity without a caller bearer", async () => {
    let capturedHeaders: Headers | undefined;
    fetchMock = mock(
      async (_input: string | URL | Request, init?: RequestInit) => {
        capturedHeaders = init?.headers as unknown as Headers;
        return new Response("ok", { status: 200 });
      },
    );

    slackConfig = makeConfig();
    const res = await handleShareToSlack(
      new Request("http://localhost:7830/v1/slack/share", {
        method: "POST",
        headers: {
          authorization: "Bearer caller-token",
          "content-type": "application/json",
          host: "localhost:7830",
        },
        body: JSON.stringify({ channel: "C123", text: "hello" }),
      }),
    );

    expect(res.status).toBe(200);
    // The daemon verifies no tokens — the proxy asserts the gateway's
    // service identity in x-cadet-* headers, never a bearer.
    expect(capturedHeaders?.get("authorization")).toBeNull();
    expect(capturedHeaders?.get("x-cadet-subject")).toBe("svc:gateway:self");
    expect(capturedHeaders?.get("x-cadet-scope-profile")).toBe(
      "gateway_service_v1",
    );
    expect(capturedHeaders?.has("host")).toBe(false);
  });

  test("passes through upstream client errors", async () => {
    fetchMock = mock(async () => {
      return new Response(JSON.stringify({ error: "slack_not_configured" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    });

    slackConfig = makeConfig();
    const res = await handleShareToSlack(
      new Request("http://localhost:7830/v1/slack/share", {
        method: "POST",
      }),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "slack_not_configured" });
  });

  test("returns 502 when runtime is unreachable", async () => {
    fetchMock = mock(async () => {
      throw new Error("Connection refused");
    });

    slackConfig = makeConfig();
    const res = await handleListSlackChannels(
      new Request("http://localhost:7830/v1/slack/channels"),
    );

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Bad Gateway" });
  });
});
