import { afterEach, describe, expect, mock, test } from "bun:test";

import type { HostProxyLogger } from "../host-proxy/router";
import type { HostProxyPoster } from "../host-proxy/poster";
import type { HostProxySseMessage } from "../host-proxy/sse";

import { createHostProxyForwarder } from "./host-proxy-forward";

const quietLogger: HostProxyLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const runtime = {
  posterClientHeaders: () => ({ "x-test-client": "1" }),
} as unknown as Parameters<typeof createHostProxyForwarder>[0]["runtime"];

const localLockfile = {
  activeAssistant: "asst_1",
  assistants: [{ assistantId: "asst_1", port: 7821 }],
};

const frame: HostProxySseMessage = {
  type: "host_bash_request",
  requestId: "req-1",
  conversationId: "conv-1",
  command: "echo hi",
};

const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  mock.restore();
});

describe("createHostProxyForwarder", () => {
  test("dispatches a forwarded frame through a poster bound to the active assistant's gateway", async () => {
    const dispatched: Array<{
      message: HostProxySseMessage;
      poster: HostProxyPoster;
    }> = [];
    const forward = createHostProxyForwarder({
      runtime,
      logger: quietLogger,
      readLockfile: () => localLockfile as never,
      getGatewayUrl: () => "http://127.0.0.1:7821",
      getGuardianAccessToken: async () => ({
        ok: true,
        accessToken: "tok",
      }),
      dispatch: (message, poster) => dispatched.push({ message, poster }),
    });

    const accepted = forward(frame);
    expect(accepted).toBe(true);

    await flush();
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.message).toBe(frame);
    expect(dispatched[0]!.poster).toBeDefined();
  });

  test("drops the frame when the lockfile has no active assistant", () => {
    const dispatched: unknown[] = [];
    const forward = createHostProxyForwarder({
      runtime,
      logger: quietLogger,
      readLockfile: () => ({ activeAssistant: null, assistants: [] }) as never,
      dispatch: (message) => dispatched.push(message),
    });

    expect(forward(frame)).toBe(false);
    expect(dispatched).toHaveLength(0);
  });

  test("drops the frame when no credential can be minted", async () => {
    const dispatched: unknown[] = [];
    const forward = createHostProxyForwarder({
      runtime,
      logger: quietLogger,
      readLockfile: () => localLockfile as never,
      getGuardianAccessToken: async () => ({
        ok: false,
        status: 404,
        error: "Guardian token not found",
      }),
      dispatch: (message) => dispatched.push(message),
    });

    expect(forward(frame)).toBe(true);

    // The mint is async; the drop happens after it resolves.
    await flush();
    expect(dispatched).toHaveLength(0);
  });
});
