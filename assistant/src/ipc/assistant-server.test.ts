/**
 * `injectLocalActorHeader` resolves the IPC caller's identity. Routes that
 * elevate trust gate on `"local"`, so a gateway-proxied remote request must
 * never resolve to `local`, even when it arrives with no verified principal
 * header (e.g. `runtimeProxyRequireAuth` disabled). The
 * `x-cadet-proxy-server: ipc` marker (forwarded by the gateway, never sent by
 * a direct CLI) distinguishes the two.
 *
 * The transport verifies no subject and serves no wire-exact URL, so the two
 * fields that carry those (`x-cadet-subject`, `rawUrl`) are dropped rather
 * than passed through from a caller that can reach the socket.
 */

import { describe, expect, test } from "bun:test";

import {
  injectLocalActorHeader,
  startCliIpcServer,
} from "./assistant-server.js";
import { ensureSocketPathFree } from "./socket-cleanup.js";
import { resolveIpcSocketPath } from "./socket-path.js";

const SPOOFED_SUBJECT = "local:self:oauth-proxy.stripe_link";

describe("injectLocalActorHeader principal resolution", () => {
  test("a forwarded verified principal wins", () => {
    const out = injectLocalActorHeader({
      headers: { "x-cadet-principal-type": "actor" },
    });
    expect(out.headers?.["x-cadet-principal-type"]).toBe("actor");
  });

  test("gateway-proxied IPC with no principal resolves to svc_gateway, not local", () => {
    const out = injectLocalActorHeader({
      headers: { "x-cadet-proxy-server": "ipc" },
    });
    expect(out.headers?.["x-cadet-principal-type"]).toBe("svc_gateway");
  });

  test("a direct IPC caller (no proxy marker, no principal) defaults to local", () => {
    const out = injectLocalActorHeader({ headers: {} });
    expect(out.headers?.["x-cadet-principal-type"]).toBe("local");
  });
});

describe("injectLocalActorHeader identity sanitation", () => {
  test("drops a caller-supplied x-cadet-subject", () => {
    const out = injectLocalActorHeader({
      headers: { "x-cadet-subject": SPOOFED_SUBJECT },
    });
    expect(out.headers?.["x-cadet-subject"]).toBeUndefined();
  });

  test("drops the subject a gateway-proxied caller forwards", () => {
    const out = injectLocalActorHeader({
      headers: {
        "x-cadet-proxy-server": "ipc",
        "x-cadet-subject": SPOOFED_SUBJECT,
      },
    });
    expect(out.headers?.["x-cadet-subject"]).toBeUndefined();
  });

  test("drops a caller-supplied rawUrl", () => {
    const out = injectLocalActorHeader({
      rawUrl: { pathname: "/v1/oauth/proxy/stripe_link/v1/charges" },
    });
    expect(out.rawUrl).toBeUndefined();
  });

  test("leaves the caller's other params alone", () => {
    const out = injectLocalActorHeader({
      pathParams: { provider: "stripe_link" },
      queryParams: { limit: "1" },
    });
    expect(out.pathParams).toEqual({ provider: "stripe_link" });
    expect(out.queryParams).toEqual({ limit: "1" });
  });
});

test("CLI IPC rejects a duplicate daemon and releases its socket on task shutdown", async () => {
  const { path } = resolveIpcSocketPath("assistant");
  const stop = await startCliIpcServer();
  try {
    await expect(startCliIpcServer()).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
  } finally {
    stop();
  }
  await ensureSocketPathFree(path);
});
