import { afterEach, describe, test, expect, mock } from "bun:test";
import type { DesktopStreamSocketData } from "../http/routes/desktop-stream-websocket.js";
import {
  GUARDIAN_PRINCIPAL,
  createFakeDownstreamWs,
  makeConfig,
  makeFakeServer,
  mintEdgeToken,
  settle,
  startFakeRuntime,
  upgradedData,
  waitFor,
  type FakeRuntime,
} from "./runtime-stream-test-utils.js";

// The pin itself is covered in `guardian-pin.test.ts`; the binding is mocked
// here only so the route can be shown to wire it in.
mock.module("../auth/guardian-bootstrap.js", () => ({
  findCadetGuardian: async () => ({ principalId: GUARDIAN_PRINCIPAL }),
}));

let testConfig = makeConfig();
mock.module("../config.js", () => ({
  getRuntimeTimeoutMs: () => 30000,
  getAssistantRuntimeBaseUrl: () =>
    testConfig?.assistantRuntimeBaseUrl ?? "http://127.0.0.1:7821",
  getTunnelBaseUrl: () => testConfig?.tunnelBaseUrl,
  getGatewayPort: () => testConfig?.port ?? 7830,
}));

const {
  closeDesktopStreamWebsocket,
  handleDesktopStreamWs,
  messageDesktopStreamWebsocket,
  openDesktopStreamWebsocket,
} = await import("../http/routes/desktop-stream-websocket.js");

// ---------------------------------------------------------------------------
// handleDesktopStreamWs: upgrade handler tests
// ---------------------------------------------------------------------------

describe("handleDesktopStreamWs", () => {
  const upgrade = async (token: string, upgradeResult = true) => {
    const server = makeFakeServer(upgradeResult);
    const req = new Request(
      `http://localhost:7830/v1/desktop/stream?token=${token}`,
      { headers: { upgrade: "websocket" } },
    );
    return { res: await handleDesktopStreamWs(req, server), server };
  };

  test("upgrades the bound guardian", async () => {
    const { res, server } = await upgrade(mintEdgeToken(GUARDIAN_PRINCIPAL));

    expect(res).toBeUndefined();
    expect(server.upgrade).toHaveBeenCalledTimes(1);
    expect(upgradedData<DesktopStreamSocketData>(server)).toMatchObject({
      wsType: "desktop-stream",
    });
  });

  /**
   * The proxy replaces the caller's identity upstream, so whoever this upgrade
   * admits gets the pod's desktop. The route has to opt into the pin.
   */
  test("refuses a non-guardian actor", async () => {
    const { res, server } = await upgrade(mintEdgeToken("someone-else"));

    expect(res!.status).toBe(403);
    expect(server.upgrade).not.toHaveBeenCalled();
  });

  test("returns 500 when the Bun upgrade fails", async () => {
    const { res } = await upgrade(mintEdgeToken(GUARDIAN_PRINCIPAL), false);

    expect(res!.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// getDesktopStreamWebsocketHandlers: the byte pipe, against a real upstream
// ---------------------------------------------------------------------------

/**
 * RFB is a binary protocol, and noVNC reads the socket as RFB and nothing
 * else, so these run the pump against a real loopback WebSocket server posing
 * as the runtime: bytes have to arrive byte-identical in both directions, and
 * the runtime's close code has to arrive as itself.
 */
describe("getDesktopStreamWebsocketHandlers", () => {
  /** A viewer socket whose pump dials `runtime`. */
  function makeViewerWs(runtime: FakeRuntime, sendStatus?: number) {
    testConfig = makeConfig({
      assistantRuntimeBaseUrl: `http://127.0.0.1:${runtime.server.port}`,
    });
    return createFakeDownstreamWs<DesktopStreamSocketData>(
      {
        wsType: "desktop-stream",
      },
      { sendStatus },
    );
  }

  /** The RFB version banner, the first thing a VNC server sends. */
  const RFB_BANNER = new TextEncoder().encode("RFB 003.008\n");

  let runtime: FakeRuntime;
  afterEach(() => {
    runtime?.server.stop(true);
  });

  test("dials the runtime's /v1/desktop/stream with forwarded identity and no token param", async () => {
    runtime = startFakeRuntime();
    const ws = makeViewerWs(runtime);

    openDesktopStreamWebsocket(ws as never);
    await runtime.connected;

    const url = runtime.upgradeUrl()!;
    expect(url.pathname).toBe("/v1/desktop/stream");
    // The socket data rides the dial as string query params; no token ever
    // does — identity rides the headers.
    expect(url.searchParams.get("wsType")).toBe("desktop-stream");
    expect(url.searchParams.get("token")).toBeNull();
    // Identity rides the upgrade request's headers, not the URL.
    const dialHeaders = runtime.upgradeHeaders()!;
    expect(dialHeaders.get("x-cadet-subject")).toBe("svc:gateway:self");
    expect(dialHeaders.get("x-cadet-principal-type")).toBe("svc_gateway");
  });

  test("delivers the runtime's bytes downstream byte-identical", async () => {
    runtime = startFakeRuntime(RFB_BANNER);
    const ws = makeViewerWs(runtime);

    openDesktopStreamWebsocket(ws as never);
    await waitFor(() => ws.sent.length > 0);

    const frame = ws.sent[0]!;
    expect(typeof frame).not.toBe("string");
    expect(Array.from(frame as Uint8Array)).toEqual(Array.from(RFB_BANNER));
    expect(ws.closes).toEqual([]);
  });

  /**
   * Past Bun's backpressure limit a send is dropped, and a missing frame
   * corrupts an ordered RFB stream: the viewer cannot resync, so both sides
   * are closed instead.
   */
  test("closes both sides when a downstream send is dropped", async () => {
    runtime = startFakeRuntime(RFB_BANNER);
    const ws = makeViewerWs(runtime, 0);

    openDesktopStreamWebsocket(ws as never);
    const upstreamClose = mock(ws.data.upstream!.close.bind(ws.data.upstream));
    ws.data.upstream!.close = upstreamClose;
    await waitFor(() => ws.closes.length > 0);

    expect(ws.closes[0]).toEqual({ code: 1011, reason: "Viewer too slow" });
    expect(upstreamClose).toHaveBeenCalledWith(1011, "Viewer too slow");
  });

  /**
   * Bun reports a byte count, so an empty frame writes zero bytes without
   * having been dropped. Reading that as a drop would tear down a healthy
   * session.
   */
  test("does not treat an empty frame as a dropped one", async () => {
    runtime = startFakeRuntime(new Uint8Array(0));
    const ws = makeViewerWs(runtime, 0);

    openDesktopStreamWebsocket(ws as never);
    await waitFor(() => ws.sent.length > 0);
    await settle();

    expect(ws.closes).toEqual([]);
  });

  test("delivers the viewer's bytes upstream byte-identical, including frames sent before the dial completes", async () => {
    runtime = startFakeRuntime();
    const ws = makeViewerWs(runtime);
    // Every byte value, so a text-vs-binary or encoding slip cannot hide.
    const early = new Uint8Array(256).map((_, i) => i);
    const late = new Uint8Array([0xff, 0x00, 0x7f, 0x80]);

    openDesktopStreamWebsocket(ws as never);
    messageDesktopStreamWebsocket(ws as never, early);
    await runtime.connected;
    await waitFor(() => runtime.received.length === 1);
    messageDesktopStreamWebsocket(ws as never, late);
    await waitFor(() => runtime.received.length === 2);

    expect(Array.from(runtime.received[0]!)).toEqual(Array.from(early));
    expect(Array.from(runtime.received[1]!)).toEqual(Array.from(late));
  });

  test("propagates the runtime's close code downstream verbatim", async () => {
    runtime = startFakeRuntime();
    const ws = makeViewerWs(runtime);

    openDesktopStreamWebsocket(ws as never);
    const upstream = await runtime.connected;
    upstream.close(4013, "desktop busy");
    await waitFor(() => ws.closes.length > 0);

    expect(ws.closes[0]).toEqual({ code: 4013, reason: "desktop busy" });
  });

  test("propagates the viewer's close code upstream verbatim", async () => {
    runtime = startFakeRuntime();
    const ws = makeViewerWs(runtime);

    openDesktopStreamWebsocket(ws as never);
    await runtime.connected;
    const upstreamClose = mock(ws.data.upstream!.close.bind(ws.data.upstream));
    ws.data.upstream!.close = upstreamClose;

    closeDesktopStreamWebsocket(ws as never, 4001, "viewer left");

    expect(upstreamClose).toHaveBeenCalledWith(4001, "viewer left");
    expect(ws.data.pendingMessages).toBeUndefined();
  });
});
