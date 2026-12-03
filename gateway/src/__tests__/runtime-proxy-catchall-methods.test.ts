/**
 * Pins the runtime-proxy catch-all's verb coverage at the ROUTER level.
 *
 * The row is the gateway's fall-through for every daemon surface it doesn't
 * specifically mirror, and daemon traffic is mostly POST (sends, steering,
 * deletes) — a method restriction on the row strands every non-GET dial on
 * the router's 404 while GETs sail through. The #751 routes-table refactor
 * briefly did exactly that; this file keeps the row method-agnostic.
 */

import { describe, expect, test, mock, afterEach } from "bun:test";

import "./test-preload.js";
import { setTestSigningKey } from "./helpers/signing-key.js";
import { initSigningKey, mintToken } from "../auth/token-service.js";
import { CURRENT_POLICY_EPOCH } from "../auth/policy.js";
type GatewayConfig = {
  assistantRuntimeBaseUrl?: string;
  tunnelBaseUrl?: string;
  port?: number;
};

setTestSigningKey();
initSigningKey();
const TOKEN = mintToken({
  aud: "cadet-gateway",
  sub: "actor:test-assistant:test-user",
  scope_profile: "actor_client_v1",
  policy_epoch: CURRENT_POLICY_EPOCH,
  ttlSeconds: 300,
});

type FetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;
let fetchMock: ReturnType<typeof mock<FetchFn>> = mock(
  async () => new Response(),
);

const actualFetch = await import("../fetch.js");
mock.module("../fetch.js", () => ({
  ...actualFetch,
  fetchImpl: (...args: Parameters<FetchFn>) => fetchMock(...args),
}));

let proxyConfig: GatewayConfig;

const actualConfig = await import("../config.js");
mock.module("../config.js", () => ({
  ...actualConfig,
  getAssistantRuntimeBaseUrl: () => proxyConfig?.assistantRuntimeBaseUrl ?? "http://127.0.0.1:7821",
      getTunnelBaseUrl: () => proxyConfig?.tunnelBaseUrl,
      getGatewayPort: () => proxyConfig?.port ?? 7830,
}));

const { dispatchRoute } = await import("../http/router.js");

function makeConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    assistantRuntimeBaseUrl: "http://localhost:7821",
    port: 7830,
    ...overrides,
  };
}

let capturedUrl: string | null = null;

afterEach(() => {
  fetchMock = mock(async () => new Response());
  capturedUrl = null;
});

describe("the runtime-proxy catch-all serves every verb", () => {
  test("a POST the table doesn't mirror forwards to the daemon's flat path", async () => {
    proxyConfig = makeConfig();
    fetchMock = mock(async (input) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const url = new URL(
      "http://gateway.local/v1/assistants/clear-bat-gzpuwp/messages",
    );
    const response = await dispatchRoute(
      new Request(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ conversationId: "conv-1" }),
      }),
      url,
      serverStub(),
    );

    // The dispatch reached the proxy (not the router's 404 miss) and the
    // assistant-scoped spelling flattened onto the daemon's flat surface.
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(capturedUrl).toBe("http://localhost:7821/v1/messages");
  });

  test("a DELETE falls through the same way", async () => {
    proxyConfig = makeConfig();
    fetchMock = mock(async (input) => {
      capturedUrl = String(input);
      return new Response(null, { status: 204 });
    });

    const url = new URL(
      "http://gateway.local/v1/assistants/clear-bat-gzpuwp/messages/queued/q-1",
    );
    const response = await dispatchRoute(
      new Request(url, {
        method: "DELETE",
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
      url,
      serverStub(),
    );

    expect(response).not.toBeNull();
    expect(response!.status).toBe(204);
    expect(capturedUrl).toBe("http://localhost:7821/v1/messages/queued/q-1");
  });

  test("a GET keeps falling through (the spelling the web has always used)", async () => {
    proxyConfig = makeConfig();
    fetchMock = mock(async (input) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    });

    const url = new URL(
      "http://gateway.local/v1/assistants/clear-bat-gzpuwp/messages?conversationId=conv-1",
    );
    const response = await dispatchRoute(
      new Request(url, {
        method: "GET",
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
      url,
      serverStub(),
    );

    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(capturedUrl).toBe(
      "http://localhost:7821/v1/messages?conversationId=conv-1",
    );
  });
});

/** The router now requires the Bun server; tests don't exercise peer IPs. */
const serverStub = () => ({ requestIP: () => null }) as never;
