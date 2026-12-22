import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import {
  buildTunnelWsUrl,
  getTunnelWsScheme,
  TunnelWsTokenError,
  mintTunnelWsToken,
  resolveTunnelWsUrl,
} from "./connection";

// ---------------------------------------------------------------------------
// mintTunnelWsToken
// ---------------------------------------------------------------------------

interface CapturedMintRequest {
  url: string;
  init: RequestInit;
}

let captured: CapturedMintRequest | null = null;
let nextMintResponse: Response;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  captured = null;
  nextMintResponse = Response.json(
    { token: "tok-abc", expiresAt: "2026-06-01T00:05:00Z" },
    { status: 200 },
  );
  const storyFetch = mock(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = {
        url: input instanceof Request ? input.url : String(input),
        init: init ?? {},
      };
      return nextMintResponse;
    },
  );
  globalThis.fetch = Object.assign(storyFetch, {
    preconnect: () => {},
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("mintTunnelWsToken", () => {
  test("POSTs the documented mint endpoint with the assistantId body", async () => {
    await mintTunnelWsToken("assistant-1");

    expect(captured).not.toBeNull();
    expect(captured!.url).toBe("/v1/auth/live-voice-token/");
    expect(captured!.init.method).toBe("POST");
    expect(JSON.parse(captured!.init.body as string)).toEqual({
      assistantId: "assistant-1",
    });
  });

  test("returns { token, expiresAt } from the response", async () => {
    const result = await mintTunnelWsToken("assistant-1");
    expect(result).toEqual({
      token: "tok-abc",
      expiresAt: "2026-06-01T00:05:00Z",
    });
  });

  test("throws TunnelWsTokenError with the HTTP status on non-OK", async () => {
    nextMintResponse = Response.json({ detail: "forbidden" }, { status: 403 });

    try {
      await mintTunnelWsToken("assistant-1");
      throw new Error("expected mintTunnelWsToken to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(TunnelWsTokenError);
      expect((err as TunnelWsTokenError).status).toBe(403);
    }
  });

  test("throws TunnelWsTokenError(0) when the body is malformed", async () => {
    nextMintResponse = Response.json(
      { token: "tok-abc" }, // missing expiresAt
      { status: 200 },
    );

    try {
      await mintTunnelWsToken("assistant-1");
      throw new Error("expected mintTunnelWsToken to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(TunnelWsTokenError);
      expect((err as TunnelWsTokenError).status).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// buildTunnelWsUrl
// ---------------------------------------------------------------------------

describe("buildTunnelWsUrl", () => {
  const args = { assistantId: "assistant-1", routePath: "/v1/live-voice" };

  test("URL-encodes tokens containing reserved characters", () => {
    const token = "a/b+c=d e";
    const raw = buildTunnelWsUrl({ ...args, token });
    // The encoded form must round-trip back to the original token.
    expect(new URL(raw).searchParams.get("token")).toBe(token);
    // And the raw string must not carry the unencoded reserved chars.
    expect(raw).not.toContain("token=a/b+c=d e");
  });

  test("derives the tunnel host from the page's own origin, falling back to prod off-convention", () => {
    const url = new URL(buildTunnelWsUrl({ ...args, token: "tok-abc" }));
    expect(url.protocol).toBe("wss:");
    expect(url.host).toBe("tunnel.mycadet.ai");
  });
});

describe("getTunnelWsScheme", () => {
  test("uses wss for the production tunnel host", () => {
    expect(getTunnelWsScheme("tunnel.mycadet.ai")).toBe("wss");
  });

  test("uses ws for loopback hosts (local vel up tunnel)", () => {
    expect(getTunnelWsScheme("localhost:8501")).toBe("ws");
    expect(getTunnelWsScheme("127.0.0.1:8501")).toBe("ws");
    expect(getTunnelWsScheme("[::1]:8501")).toBe("ws");
  });

  test("uses wss for a non-loopback host without a scheme", () => {
    expect(getTunnelWsScheme("tunnel.staging.mycadet.ai")).toBe("wss");
  });
});

// ---------------------------------------------------------------------------
// resolveTunnelWsUrl: the routing every gateway WS shares
// ---------------------------------------------------------------------------
describe("resolveTunnelWsUrl", () => {
  const args = {
    assistantId: "asst-1",
    routePath: "/v1/desktop/stream",
  };

  test("managed: mints a tunnel token and dials tunnel with it, params included", async () => {
    const url = new URL(
      await resolveTunnelWsUrl({ ...args, params: { sampleRate: "16000" } }),
    );

    expect(JSON.parse(captured!.init.body as string)).toEqual({
      assistantId: "asst-1",
    });
    expect(url.protocol).toBe("wss:");
    expect(url.host).toBe("tunnel.mycadet.ai");
    // The `/<assistantId>` prefix selects the tunnel; tunnel strips it to
    // recover the upstream path it matches its allowlist against.
    expect(url.pathname).toBe("/asst-1/v1/desktop/stream");
    expect(url.searchParams.get("token")).toBe("tok-abc");
    expect(url.searchParams.get("sampleRate")).toBe("16000");
  });
});
