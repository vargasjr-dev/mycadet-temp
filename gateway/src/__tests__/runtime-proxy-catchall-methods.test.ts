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
import type { GatewayConfig } from "../config.js";

import "./test-preload.js";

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
  getConfig: () => proxyConfig,
}));

const { dispatchRoute } = await import("../http/router.js");

function makeConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    assistantRuntimeBaseUrl: "http://localhost:7821",
    routingEntries: [],
    port: 7830,
    runtimeProxyRequireAuth: false,
    runtimeTimeoutMs: 30000,
    trustProxy: false,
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
        body: JSON.stringify({ conversationId: "conv-1" }),
        headers: { "content-type": "application/json" },
      }),
      url,
      () => "203.0.113.9",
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
      new Request(url, { method: "DELETE" }),
      url,
      () => "203.0.113.9",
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
      new Request(url, { method: "GET" }),
      url,
      () => "203.0.113.9",
      serverStub(),
    );

    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(capturedUrl).toBe(
      "http://localhost:7821/v1/messages?conversationId=conv-1",
    );
  });
});

describe("the runtime-proxy catch-all and a client that goes away", () => {
  test("cancels the forwarded request and answers 499, not 502", async () => {
    proxyConfig = makeConfig();
    let upstreamSignal: AbortSignal | undefined;
    // An upstream that answers only when its request is cancelled.
    fetchMock = mock(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          upstreamSignal = init?.signal ?? undefined;
          upstreamSignal?.addEventListener("abort", () =>
            reject(upstreamSignal?.reason),
          );
        }),
    );
    const client = new AbortController();
    const url = new URL(
      "http://gateway.local/v1/assistants/clear-bat-gzpuwp/messages?conversationId=conv-1",
    );

    const pending = dispatchRoute(
      new Request(url, { method: "GET", signal: client.signal }),
      url,
      () => "203.0.113.9",
      serverStub(),
    );
    // Let the proxy reach the upstream fetch before the client leaves.
    await new Promise((resolve) => setTimeout(resolve, 10));
    client.abort();
    const response = await pending;

    expect(upstreamSignal?.aborted).toBe(true);
    expect(response!.status).toBe(499);
  });

  test("an upstream that cannot be reached still answers 502", async () => {
    proxyConfig = makeConfig();
    fetchMock = mock(async () => {
      throw new Error("ECONNREFUSED");
    });
    const url = new URL(
      "http://gateway.local/v1/assistants/clear-bat-gzpuwp/messages?conversationId=conv-1",
    );

    const response = await dispatchRoute(
      new Request(url, { method: "GET" }),
      url,
      () => "203.0.113.9",
      serverStub(),
    );

    expect(response!.status).toBe(502);
  });
});

/** The router now requires the Bun server; tests don't exercise peer IPs. */
const serverStub = () => ({ requestIP: () => null }) as never;
