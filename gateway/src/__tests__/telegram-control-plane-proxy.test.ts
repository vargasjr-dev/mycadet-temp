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

let telegramConfig: GatewayConfig;

mock.module("../config.js", () => ({
  getRuntimeTimeoutMs: () => 30000,
  getAssistantRuntimeBaseUrl: () => telegramConfig?.assistantRuntimeBaseUrl ?? "http://127.0.0.1:7821",
      getTunnelBaseUrl: () => telegramConfig?.tunnelBaseUrl,
      getGatewayPort: () => telegramConfig?.port ?? 7830,
}));

const {
  handleClearTelegramConfig,
  handleGetTelegramConfig,
  handleSetTelegramCommands,
  handleSetTelegramConfig,
  handleSetupTelegram,
} = await import("../http/routes/telegram-control-plane-proxy.js");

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

describe("telegram control-plane proxy", () => {
  test("forwards telegram control-plane endpoints to the runtime", async () => {
    const captured: string[] = [];
    fetchMock = mock(async (input: string | URL | Request) => {
      captured.push(String(input));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    telegramConfig = makeConfig();

    await handleGetTelegramConfig(
      new Request("http://localhost:7830/v1/integrations/telegram/config"),
    );
    await handleSetTelegramConfig(
      new Request("http://localhost:7830/v1/integrations/telegram/config", {
        method: "POST",
      }),
    );
    await handleClearTelegramConfig(
      new Request("http://localhost:7830/v1/integrations/telegram/config", {
        method: "DELETE",
      }),
    );
    await handleSetTelegramCommands(
      new Request("http://localhost:7830/v1/integrations/telegram/commands", {
        method: "POST",
      }),
    );
    await handleSetupTelegram(
      new Request("http://localhost:7830/v1/integrations/telegram/setup", {
        method: "POST",
      }),
    );

    expect(captured).toEqual([
      "http://localhost:7821/v1/integrations/telegram/config",
      "http://localhost:7821/v1/integrations/telegram/config",
      "http://localhost:7821/v1/integrations/telegram/config",
      "http://localhost:7821/v1/integrations/telegram/commands",
      "http://localhost:7821/v1/integrations/telegram/setup",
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

    telegramConfig = makeConfig();
    const res = await handleSetupTelegram(
      new Request("http://localhost:7830/v1/integrations/telegram/setup", {
        method: "POST",
        headers: {
          authorization: "Bearer caller-token",
          "content-type": "application/json",
          host: "localhost:7830",
        },
        body: JSON.stringify({}),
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
      return new Response(
        JSON.stringify({ success: false, error: "invalid_bot_token" }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );
    });

    telegramConfig = makeConfig();
    const res = await handleSetupTelegram(
      new Request("http://localhost:7830/v1/integrations/telegram/setup", {
        method: "POST",
      }),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      success: false,
      error: "invalid_bot_token",
    });
  });

  test("returns 502 when runtime is unreachable", async () => {
    fetchMock = mock(async () => {
      throw new Error("Connection refused");
    });

    telegramConfig = makeConfig();
    const res = await handleGetTelegramConfig(
      new Request("http://localhost:7830/v1/integrations/telegram/config"),
    );

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Bad Gateway" });
  });
});
