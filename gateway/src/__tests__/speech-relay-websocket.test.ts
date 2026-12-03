import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  test,
  expect,
  mock,
} from "bun:test";
import { mintToken } from "../auth/token-service.js";
import { CURRENT_POLICY_EPOCH } from "../auth/policy.js";
import type { CredentialCache } from "../credential-cache.js";
import {
  closeSpeechRelayWebsocket,
  handleSpeechRelaySttWs,
  handleSpeechRelaySttV2Ws,
  handleSpeechRelayTtsWs,
  messageSpeechRelayWebsocket,
  openSpeechRelayWebsocket,
  tunnelOriginForPlatformHost,
  type SpeechRelaySocketData,
} from "../http/routes/speech-relay-websocket.js";
import { TUNNEL_FORWARDED_HEADER } from "../tunnel/bridge-utils.js";
import {
  makeFakeServer,
  mintEdgeToken,
  upgradedData,
} from "./runtime-stream-test-utils.js";
type GatewayConfig = {
  assistantRuntimeBaseUrl?: string;
  tunnelBaseUrl?: string;
  port?: number;
};

/** The daemon's self-minted service token — the only accepted principal. */
function mintDaemonServiceToken(): string {
  return mintToken({
    aud: "cadet-gateway",
    sub: "svc:daemon:self",
    scope_profile: "speech_relay_v1",
    policy_epoch: CURRENT_POLICY_EPOCH,
    ttlSeconds: 300,
  });
}

/**
 * A daemon-sub token with the broad service profile, the over-scoped shape
 * ATL-1033 removed. The relay must reject it: only speech_relay_v1 carries
 * the speech.relay scope.
 */
function mintOverScopedDaemonToken(): string {
  return mintToken({
    aud: "cadet-gateway",
    sub: "svc:daemon:self",
    scope_profile: "gateway_service_v1",
    policy_epoch: CURRENT_POLICY_EPOCH,
    ttlSeconds: 300,
  });
}

/** The relay dials an explicit tunnel origin; the derivation tests unset it. */
function makeConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    assistantRuntimeBaseUrl: "http://localhost:7821",
    port: 7830,
    tunnelBaseUrl: "https://tunnel.test",
    ...overrides,
  };
}

function makeCredentials(apiKey: string | undefined): CredentialCache {
  return {
    get: mock(async () => apiKey),
  } as unknown as CredentialCache;
}

// The handlers read config and the credential cache at call time; the tests
// swap both through module-level holders.
let testConfig = makeConfig();
let testCredentials = makeCredentials("vk-1");
mock.module("../config.js", () => ({
  getRuntimeTimeoutMs: () => 30000,
  getAssistantRuntimeBaseUrl: () => testConfig?.assistantRuntimeBaseUrl ?? "http://127.0.0.1:7821",
      getTunnelBaseUrl: () => testConfig?.tunnelBaseUrl,
      getGatewayPort: () => testConfig?.port ?? 7830,
}));
mock.module("../credential-cache.js", () => ({
  getCredentials: () => testCredentials,
}));

async function bodyOf(
  res: Response,
): Promise<{ code: string; detail: string }> {
  return (await res.json()) as { code: string; detail: string };
}

const TOKEN = mintDaemonServiceToken();

function makeKeyedCredentials(
  values: Record<string, string | undefined>,
): CredentialCache {
  return {
    get: mock(async (key: string) => values[key]),
  } as unknown as CredentialCache;
}

describe("tunnel origin derivation", () => {
  // getCloudBaseUrl falls back to this env var; pin it absent so the
  // missing-credential cases below are deterministic on dev machines.
  const savedCloudUrl = process.env.CADET_CLOUD_URL;
  beforeAll(() => {
    delete process.env.CADET_CLOUD_URL;
  });
  afterAll(() => {
    if (savedCloudUrl !== undefined) {
      process.env.CADET_CLOUD_URL = savedCloudUrl;
    }
  });

  test("tunnelOriginForPlatformHost follows the deployment naming convention", () => {
    expect(tunnelOriginForPlatformHost("cloud.mycadet.ai")).toBe(
      "https://tunnel.mycadet.ai",
    );
    expect(tunnelOriginForPlatformHost("staging-cloud.mycadet.ai")).toBe(
      "https://staging-tunnel.mycadet.ai",
    );
    expect(tunnelOriginForPlatformHost("dev-cloud.mycadet.ai")).toBe(
      "https://dev-tunnel.mycadet.ai",
    );
    expect(tunnelOriginForPlatformHost("mycadet.ai")).toBeNull();
    expect(tunnelOriginForPlatformHost("localhost")).toBeNull();
    expect(tunnelOriginForPlatformHost("example.com")).toBeNull();
    expect(
      tunnelOriginForPlatformHost("staging-cloud.mycadet.ai.evil.com"),
    ).toBeNull();
  });

  test("derives the tunnel origin from CADET_CLOUD_URL when TUNNEL_BASE_URL is unset", async () => {
    const server = makeFakeServer();
    process.env.CADET_CLOUD_URL = "https://staging-cloud.mycadet.ai";
    testConfig = makeConfig({ tunnelBaseUrl: undefined });
    testCredentials = makeKeyedCredentials({
      "credential/cadet/assistant_api_key": "vk-1",
    });
    const handler = handleSpeechRelaySttWs;
    const req = new Request(
      `http://127.0.0.1:7830/v1/speech/stt/stream?key=${TOKEN}`,
      { headers: { upgrade: "websocket" } },
    );

    expect(await handler(req, server)).toBeUndefined();
    const data = upgradedData<SpeechRelaySocketData>(server);
    expect(new URL(data.upstreamWsUrl).origin).toBe(
      "wss://staging-tunnel.mycadet.ai",
    );
    expect(new URL(data.upstreamHttpUrl).origin).toBe(
      "https://staging-tunnel.mycadet.ai",
    );
  });

  test("falls back to prod tunnel for an off-convention or missing platform base URL", async () => {
    for (const cloudBaseUrl of [
      "http://localhost:8000",
      "not a url",
      undefined,
    ]) {
      const server = makeFakeServer();
      if (cloudBaseUrl === undefined) {
        delete process.env.CADET_CLOUD_URL;
      } else {
        process.env.CADET_CLOUD_URL = cloudBaseUrl;
      }
      testConfig = makeConfig({ tunnelBaseUrl: undefined });
      testCredentials = makeKeyedCredentials({
        "credential/cadet/assistant_api_key": "vk-1",
      });
      const handler = handleSpeechRelaySttWs;
      const req = new Request(
        `http://127.0.0.1:7830/v1/speech/stt/stream?key=${TOKEN}`,
        { headers: { upgrade: "websocket" } },
      );

      expect(await handler(req, server)).toBeUndefined();
      const data = upgradedData<SpeechRelaySocketData>(server);
      expect(new URL(data.upstreamWsUrl).origin).toBe(
        "wss://tunnel.mycadet.ai",
      );
    }
  });

  test("an explicit TUNNEL_BASE_URL wins over CADET_CLOUD_URL", async () => {
    const server = makeFakeServer();
    process.env.CADET_CLOUD_URL = "https://staging-cloud.mycadet.ai";
    testConfig = makeConfig();
    testCredentials = makeKeyedCredentials({
      "credential/cadet/assistant_api_key": "vk-1",
    });
    const handler = handleSpeechRelaySttWs;
    const req = new Request(
      `http://127.0.0.1:7830/v1/speech/stt/stream?key=${TOKEN}`,
      { headers: { upgrade: "websocket" } },
    );

    expect(await handler(req, server)).toBeUndefined();
    const data = upgradedData<SpeechRelaySocketData>(server);
    expect(new URL(data.upstreamWsUrl).origin).toBe("wss://tunnel.test");
  });
});

describe("speech relay upgrades — gate", () => {
  test("upgrades a daemon service connection and strips the key param", async () => {
    const server = makeFakeServer();
    testConfig = makeConfig();
    testCredentials = makeCredentials("vk-1");
    const handler = handleSpeechRelaySttWs;
    const req = new Request(
      `http://127.0.0.1:7830/v1/speech/stt/stream?key=${TOKEN}&encoding=linear16&sample_rate=16000&channels=1`,
      { headers: { upgrade: "websocket" } },
    );

    expect(await handler(req, server)).toBeUndefined();
    expect(server.upgrade).toHaveBeenCalledTimes(1);
    const data = upgradedData<SpeechRelaySocketData>(server);
    const upstream = new URL(data.upstreamWsUrl);
    expect(upstream.origin).toBe("wss://tunnel.test");
    expect(upstream.pathname).toBe("/v1/speech/stt/stream");
    expect(upstream.searchParams.get("encoding")).toBe("linear16");
    expect(upstream.searchParams.get("sample_rate")).toBe("16000");
    // The daemon's gateway token must never be forwarded to tunnel.
    expect(upstream.searchParams.has("key")).toBe(false);
  });

  test("routes managed STT v2 to tunnel's v2 path with the Flux params", async () => {
    const server = makeFakeServer();
    testConfig = makeConfig();
    testCredentials = makeCredentials("vk-1");
    const handler = handleSpeechRelaySttV2Ws;
    const req = new Request(
      `http://127.0.0.1:7830/v2/speech/stt/stream?key=${TOKEN}&encoding=linear16&sample_rate=16000&language=multi&contract=flux&eot_threshold=0.7&eager_eot_threshold=0.5&eot_timeout_ms=5000`,
      { headers: { upgrade: "websocket" } },
    );

    expect(await handler(req, server)).toBeUndefined();
    const data = upgradedData<SpeechRelaySocketData>(server);
    const upstream = new URL(data.upstreamWsUrl);
    expect(upstream.pathname).toBe("/v2/speech/stt/stream");
    expect(upstream.searchParams.get("contract")).toBe("flux");
    // Without eager_eot_threshold reaching Deepgram there are no eager turn
    // ends at all, which is the point of the native contract.
    expect(upstream.searchParams.get("eager_eot_threshold")).toBe("0.5");
    expect(upstream.searchParams.get("eot_threshold")).toBe("0.7");
    expect(upstream.searchParams.get("eot_timeout_ms")).toBe("5000");
    expect(upstream.searchParams.get("language")).toBe("multi");
    expect(upstream.searchParams.has("key")).toBe(false);
  });

  test("v1 STT still rejects the Flux-only params", async () => {
    // A nova-3 session must not be able to forward params its upstream does
    // not accept.
    testConfig = makeConfig();
    testCredentials = makeCredentials("vk-1");
    const handler = handleSpeechRelaySttWs;
    for (const param of ["contract=flux", "eager_eot_threshold=0.5"]) {
      const req = new Request(
        `http://127.0.0.1:7830/v1/speech/stt/stream?key=${TOKEN}&${param}`,
        { headers: { upgrade: "websocket" } },
      );
      const res = (await handler(req, makeFakeServer()))!;
      expect(res.status).toBe(400);
      expect((await bodyOf(res)).code).toBe("invalid_request");
    }
  });

  test("routes the tts operation to tunnel's tts path", async () => {
    const server = makeFakeServer();
    testConfig = makeConfig();
    testCredentials = makeCredentials("vk-1");
    const handler = handleSpeechRelayTtsWs;
    const req = new Request(
      `http://127.0.0.1:7830/v1/speech/tts/stream?key=${TOKEN}&encoding=linear16`,
      { headers: { upgrade: "websocket" } },
    );

    expect(await handler(req, server)).toBeUndefined();
    const data = upgradedData<SpeechRelaySocketData>(server);
    expect(new URL(data.upstreamWsUrl).pathname).toBe("/v1/speech/tts/stream");
  });

  test("forwards the tts voice model to tunnel", async () => {
    // Regression: the daemon sends the selected cloud voice as `model`;
    // a gateway that rejects it silently breaks voice selection (the
    // daemon's synthesis fails before tunnel ever sees the session).
    const server = makeFakeServer();
    testConfig = makeConfig();
    testCredentials = makeCredentials("vk-1");
    const handler = handleSpeechRelayTtsWs;
    const req = new Request(
      `http://127.0.0.1:7830/v1/speech/tts/stream?key=${TOKEN}&encoding=linear16&sample_rate=16000&container=none&model=cjVigY5qzO86Huf0OWal`,
      { headers: { upgrade: "websocket" } },
    );

    expect(await handler(req, server)).toBeUndefined();
    const data = upgradedData<SpeechRelaySocketData>(server);
    const upstream = new URL(data.upstreamWsUrl);
    expect(upstream.searchParams.get("model")).toBe("cjVigY5qzO86Huf0OWal");
  });

  test("rejects a missing token", async () => {
    testConfig = makeConfig();
    testCredentials = makeCredentials("vk-1");
    const handler = handleSpeechRelaySttWs;
    const req = new Request("http://127.0.0.1:7830/v1/speech/stt/stream", {
      headers: { upgrade: "websocket" },
    });

    const res = (await handler(req, makeFakeServer()))!;
    expect(res.status).toBe(401);
    expect((await bodyOf(res)).code).toBe("invalid_token");
  });

  test("rejects an actor token — daemon service principal only", async () => {
    testConfig = makeConfig();
    testCredentials = makeCredentials("vk-1");
    const handler = handleSpeechRelaySttWs;
    const req = new Request(
      `http://127.0.0.1:7830/v1/speech/stt/stream?key=${mintEdgeToken()}`,
      { headers: { upgrade: "websocket" } },
    );

    const res = (await handler(req, makeFakeServer()))!;
    expect(res.status).toBe(401);
    expect((await bodyOf(res)).code).toBe("invalid_token");
  });

  test("rejects a daemon token with the broad gateway_service_v1 profile (ATL-1033)", async () => {
    testConfig = makeConfig();
    testCredentials = makeCredentials("vk-1");
    const handler = handleSpeechRelaySttWs;
    const req = new Request(
      `http://127.0.0.1:7830/v1/speech/stt/stream?key=${mintOverScopedDaemonToken()}`,
      { headers: { upgrade: "websocket" } },
    );

    const res = (await handler(req, makeFakeServer()))!;
    expect(res.status).toBe(401);
    expect((await bodyOf(res)).code).toBe("invalid_token");
  });

  test("rejects non-allowlisted query parameters at the gateway boundary", async () => {
    testConfig = makeConfig();
    testCredentials = makeCredentials("vk-1");
    const handler = handleSpeechRelaySttWs;
    const req = new Request(
      `http://127.0.0.1:7830/v1/speech/stt/stream?key=${TOKEN}&encoding=linear16&model=nova-3`,
      { headers: { upgrade: "websocket" } },
    );

    const res = (await handler(req, makeFakeServer()))!;
    expect(res.status).toBe(400);
    expect(await bodyOf(res)).toEqual({
      code: "invalid_request",
      detail: "unsupported query parameter: model",
    });
  });

  test("rejects tunnel-forwarded requests regardless of token", async () => {
    testConfig = makeConfig();
    testCredentials = makeCredentials("vk-1");
    const handler = handleSpeechRelaySttWs;
    const req = new Request(
      `http://127.0.0.1:7830/v1/speech/stt/stream?key=${TOKEN}`,
      { headers: { upgrade: "websocket", [TUNNEL_FORWARDED_HEADER]: "1" } },
    );

    const res = (await handler(req, makeFakeServer()))!;
    expect(res.status).toBe(403);
    expect((await bodyOf(res)).code).toBe("forbidden");
  });
});

describe("speech relay upgrades — probe (non-upgrade GET)", () => {
  // The upgrade handler probes through the global fetch; stub it here and
  // restore after each test.
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("returns missing_platform_connection without a stored API key", async () => {
    testConfig = makeConfig();
    testCredentials = makeCredentials(undefined);
    const handler = handleSpeechRelaySttWs;
    const req = new Request(
      `http://127.0.0.1:7830/v1/speech/stt/stream?key=${TOKEN}`,
    );

    const res = (await handler(req, makeFakeServer()))!;
    expect(res.status).toBe(401);
    expect((await bodyOf(res)).code).toBe("missing_platform_connection");
  });

  test("forwards tunnel's JSON rejection with its status", async () => {
    const fetchImpl = mock(
      async () =>
        new Response(
          JSON.stringify({ code: "insufficient_balance", detail: "empty" }),
          { status: 402 },
        ),
    ) as unknown as typeof fetch;
    globalThis.fetch = fetchImpl;
    testConfig = makeConfig();
    testCredentials = makeCredentials("vk-1");
    const handler = handleSpeechRelaySttWs;
    const req = new Request(
      `http://127.0.0.1:7830/v1/speech/stt/stream?key=${TOKEN}&encoding=linear16`,
    );

    const res = (await handler(req, makeFakeServer()))!;
    expect(res.status).toBe(402);
    expect(await bodyOf(res)).toEqual({
      code: "insufficient_balance",
      detail: "empty",
    });
    // The probe authenticates to tunnel with the assistant API key.
    const probeCall = (fetchImpl as unknown as { mock: { calls: unknown[][] } })
      .mock.calls[0]!;
    expect(String(probeCall[0])).toContain(
      "https://tunnel.test/v1/speech/stt/stream",
    );
    expect(
      (probeCall[1] as { headers: Record<string, string> }).headers
        .Authorization,
    ).toBe("Api-Key vk-1");
  });

  test("returns upgrade_required when the gate passes", async () => {
    const fetchImpl = mock(
      async () => new Response("Upgrade Required", { status: 426 }),
    ) as unknown as typeof fetch;
    globalThis.fetch = fetchImpl;
    testConfig = makeConfig();
    testCredentials = makeCredentials("vk-1");
    const handler = handleSpeechRelaySttWs;
    const req = new Request(
      `http://127.0.0.1:7830/v1/speech/stt/stream?key=${TOKEN}`,
    );

    const res = (await handler(req, makeFakeServer()))!;
    expect(res.status).toBe(426);
    expect((await bodyOf(res)).code).toBe("upgrade_required");
  });
});

// ---------------------------------------------------------------------------
// Websocket handlers — tunnel dial + frame pipe
// ---------------------------------------------------------------------------

type WsListener = (ev?: unknown) => void;

class FakeUpstreamWebSocket {
  static instances: FakeUpstreamWebSocket[] = [];
  readyState = 0; // CONNECTING
  binaryType = "";
  sent: (string | ArrayBuffer | Uint8Array)[] = [];
  closeCalled: { code?: number; reason?: string } | null = null;

  constructor(
    readonly url: string,
    readonly options?: { headers?: Record<string, string> },
  ) {
    FakeUpstreamWebSocket.instances.push(this);
  }

  private listeners = new Map<string, WsListener[]>();

  addEventListener(type: string, listener: WsListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalled = { code, reason };
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = 1;
    for (const l of this.listeners.get("open") ?? []) l();
  }

  emitMessage(data: string): void {
    for (const l of this.listeners.get("message") ?? []) l({ data });
  }

  emitClose(code: number, reason = ""): void {
    this.readyState = 3;
    for (const l of this.listeners.get("close") ?? []) l({ code, reason });
  }

  emitError(): void {
    for (const l of this.listeners.get("error") ?? []) l({});
  }
}

class FakeDownstreamSocket {
  sent: (string | Uint8Array)[] = [];
  closeCalled: { code?: number; reason?: string } | null = null;
  data: SpeechRelaySocketData;

  constructor(data: SpeechRelaySocketData) {
    this.data = data;
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalled = { code, reason };
  }
}

function makeSocketData(
  overrides: Partial<SpeechRelaySocketData> = {},
): SpeechRelaySocketData {
  return {
    wsType: "speech-relay",
    operation: "stt",
    upstreamWsUrl: "wss://tunnel.test/v1/speech/stt/stream?encoding=linear16",
    upstreamHttpUrl:
      "https://tunnel.test/v1/speech/stt/stream?encoding=linear16",
    deps: {
      credentials: makeCredentials("vk-1"),
      webSocketConstructor:
        FakeUpstreamWebSocket as unknown as SpeechRelaySocketData["deps"]["webSocketConstructor"],
    },
    ...overrides,
  };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe("getSpeechRelayWebsocketHandlers", () => {
  test("dials tunnel with the Api-Key header and pipes frames both ways", async () => {
    FakeUpstreamWebSocket.instances = [];
    const ws = new FakeDownstreamSocket(makeSocketData());

    await openSpeechRelayWebsocket(ws as never);
    const upstream = FakeUpstreamWebSocket.instances[0]!;
    expect(upstream.url).toBe(
      "wss://tunnel.test/v1/speech/stt/stream?encoding=linear16",
    );
    expect(upstream.options?.headers?.Authorization).toBe("Api-Key vk-1");

    // Frames sent before upstream opens are buffered, then flushed.
    messageSpeechRelayWebsocket(ws as never, "early-audio");
    expect(upstream.sent).toHaveLength(0);
    upstream.emitOpen();
    expect(upstream.sent).toEqual(["early-audio"]);

    messageSpeechRelayWebsocket(ws as never, "more-audio");
    expect(upstream.sent).toEqual(["early-audio", "more-audio"]);

    upstream.emitMessage('{"type":"Results"}');
    expect(ws.sent).toEqual(['{"type":"Results"}']);
  });

  test("closes downstream with 1008 when pre-open buffered bytes exceed the cap", async () => {
    FakeUpstreamWebSocket.instances = [];
    const ws = new FakeDownstreamSocket(makeSocketData());
    await openSpeechRelayWebsocket(ws as never);

    // The tunnel leg never opens; pump binary frames up to the 1 MiB cap.
    const frame = new Uint8Array(64 * 1024);
    for (let i = 0; i < 16; i++) {
      messageSpeechRelayWebsocket(ws as never, frame);
    }
    expect(ws.closeCalled).toBeNull();

    // The next frame exceeds the cap.
    messageSpeechRelayWebsocket(ws as never, frame);
    expect(ws.closeCalled).toEqual({ code: 1008, reason: "Buffer overflow" });
  });

  test("forwards upstream close codes and reasons to the daemon", async () => {
    FakeUpstreamWebSocket.instances = [];
    const ws = new FakeDownstreamSocket(makeSocketData());

    await openSpeechRelayWebsocket(ws as never);
    const upstream = FakeUpstreamWebSocket.instances[0]!;
    upstream.emitOpen();
    upstream.emitMessage(
      '{"type":"tunnel_error","code":"session_duration_exceeded","detail":""}',
    );
    upstream.emitClose(1000, "session_duration_exceeded");

    // The tunnel_error frame passes through untouched, then the close.
    expect(ws.sent[0]).toContain("session_duration_exceeded");
    expect(ws.closeCalled).toEqual({
      code: 1000,
      reason: "session_duration_exceeded",
    });
  });

  test("sets arraybuffer binary mode on the upstream socket", async () => {
    FakeUpstreamWebSocket.instances = [];
    const ws = new FakeDownstreamSocket(makeSocketData());

    await openSpeechRelayWebsocket(ws as never);
    expect(FakeUpstreamWebSocket.instances[0]!.binaryType).toBe("arraybuffer");
  });

  test("a pre-open close waits for the probe's tunnel_error before closing", async () => {
    // A rejected handshake can emit close (or error+close) before the async
    // probe resolves; the raw close must not beat the synthesized frame.
    FakeUpstreamWebSocket.instances = [];
    const fetchImpl = mock(
      async () =>
        new Response(
          JSON.stringify({ code: "insufficient_balance", detail: "empty" }),
          { status: 402 },
        ),
    ) as unknown as typeof fetch;
    const data = makeSocketData();
    data.deps.fetchImpl = fetchImpl;
    const ws = new FakeDownstreamSocket(data);

    await openSpeechRelayWebsocket(ws as never);
    const upstream = FakeUpstreamWebSocket.instances[0]!;
    upstream.emitError();
    upstream.emitClose(1006);
    await tick();

    // One synthesized frame, one close — the double-fire is coalesced.
    expect(ws.sent).toHaveLength(1);
    expect(JSON.parse(ws.sent[0] as string).code).toBe("insufficient_balance");
    expect(ws.closeCalled?.code).toBe(1011);
    expect(
      (fetchImpl as unknown as { mock: { calls: unknown[] } }).mock.calls,
    ).toHaveLength(1);
  });

  test("a failed tunnel dial synthesizes a tunnel_error from the HTTP probe", async () => {
    FakeUpstreamWebSocket.instances = [];
    const fetchImpl = mock(
      async () =>
        new Response(JSON.stringify({ code: "invalid_key", detail: "bad" }), {
          status: 401,
        }),
    ) as unknown as typeof fetch;
    const data = makeSocketData();
    data.deps.fetchImpl = fetchImpl;
    const ws = new FakeDownstreamSocket(data);

    await openSpeechRelayWebsocket(ws as never);
    FakeUpstreamWebSocket.instances[0]!.emitError();
    await tick();

    expect(ws.sent).toHaveLength(1);
    expect(JSON.parse(ws.sent[0] as string)).toEqual({
      type: "tunnel_error",
      code: "invalid_key",
      detail: "bad",
    });
    expect(ws.closeCalled?.code).toBe(1011);
  });

  test("missing API key closes with a synthesized tunnel_error, no dial", async () => {
    FakeUpstreamWebSocket.instances = [];
    const data = makeSocketData();
    data.deps.credentials = makeCredentials(undefined);
    const ws = new FakeDownstreamSocket(data);

    await openSpeechRelayWebsocket(ws as never);

    expect(FakeUpstreamWebSocket.instances).toHaveLength(0);
    expect(JSON.parse(ws.sent[0] as string).code).toBe(
      "missing_platform_connection",
    );
    expect(ws.closeCalled?.code).toBe(1011);
  });

  test("a ws:// relay base still yields a fetchable probe URL", async () => {
    const server = makeFakeServer();
    testConfig = makeConfig({ tunnelBaseUrl: "wss://tunnel.test" } as never);
    testCredentials = makeCredentials("vk-1");
    const handler = handleSpeechRelaySttWs;
    const req = new Request(
      `http://127.0.0.1:7830/v1/speech/stt/stream?key=${TOKEN}&encoding=linear16`,
      { headers: { upgrade: "websocket" } },
    );

    expect(await handler(req, server)).toBeUndefined();
    const data = upgradedData<SpeechRelaySocketData>(server);
    expect(data.upstreamWsUrl.startsWith("wss://tunnel.test/")).toBe(true);
    expect(data.upstreamHttpUrl.startsWith("https://tunnel.test/")).toBe(true);
  });

  test("a daemon close during the credential read prevents the tunnel dial", async () => {
    FakeUpstreamWebSocket.instances = [];
    let releaseRead: (v: string) => void = () => {};
    const data = makeSocketData();
    data.deps.credentials = {
      get: () => new Promise<string>((r) => (releaseRead = r)),
    } as unknown as CredentialCache;
    const ws = new FakeDownstreamSocket(data);

    const opening = openSpeechRelayWebsocket(ws as never);
    // The daemon hangs up while the CES/keychain read is still pending.
    closeSpeechRelayWebsocket(ws as never, 1001, "going away");
    releaseRead("vk-1");
    await opening;

    // No upstream session was dialed — nothing left to close would have
    // torn it down.
    expect(FakeUpstreamWebSocket.instances).toHaveLength(0);
  });

  test("daemon close is forwarded to tunnel", async () => {
    FakeUpstreamWebSocket.instances = [];
    const ws = new FakeDownstreamSocket(makeSocketData());

    await openSpeechRelayWebsocket(ws as never);
    const upstream = FakeUpstreamWebSocket.instances[0]!;
    upstream.emitOpen();

    closeSpeechRelayWebsocket(ws as never, 1000, "client done");
    expect(upstream.closeCalled).toEqual({ code: 1000, reason: "client done" });
  });
});
