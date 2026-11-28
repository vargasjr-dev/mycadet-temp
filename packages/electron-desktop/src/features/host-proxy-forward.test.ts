import { afterEach, beforeEach, expect, mock, test } from "bun:test";

import { electronMock } from "../../test-setup";

mock.module("electron", () => electronMock());

mock.module("electron-log/main", () => {
  const noop = () => {};
  return {
    default: {
      info: noop,
      warn: noop,
      error: noop,
      debug: noop,
      initialize: noop,
      transports: {
        file: {
          maxSize: 0,
          fileName: "",
          format: "",
          getFile: () => ({ path: "" }),
        },
      },
    },
  };
});

const localModeMocks: Record<string, unknown> = {};
mock.module("@mycadet/local-mode", () => ({
  readLockfile: (...args: unknown[]) => localModeMocks.readLockfile?.(...args),
  getGatewayUrl: (...args: unknown[]) =>
    localModeMocks.getGatewayUrl?.(...args),
  getGuardianAccessToken: (...args: unknown[]) =>
    localModeMocks.getGuardianAccessToken?.(...args),
}));

const dispatchCalls: Array<{
  message: { type: string };
  poster: unknown;
}> = [];
mock.module("../host-proxy/router", () => ({
  dispatchMessage: (message: { type: string }, poster: unknown): void => {
    dispatchCalls.push({ message, poster });
  },
}));

const { createHostProxyForwarder } = await import("./host-proxy-forward");

const runtime = {
  posterClientHeaders: () => ({ "x-test-client": "1" }),
} as never;

const frame = {
  type: "host_bash_request",
  requestId: "req-1",
  conversationId: "conv-1",
  command: "echo hi",
};

const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  dispatchCalls.length = 0;
  delete localModeMocks.readLockfile;
  delete localModeMocks.getGatewayUrl;
  delete localModeMocks.getGuardianAccessToken;
});

afterEach(() => {
  mock.restore();
});

test("dispatches a forwarded frame through a poster bound to the active assistant's gateway", async () => {
  localModeMocks.readLockfile = () => ({
    activeAssistant: "asst_1",
    assistants: [{ assistantId: "asst_1", port: 7821 }],
  });
  localModeMocks.getGatewayUrl = () => "http://127.0.0.1:7821";
  localModeMocks.getGuardianAccessToken = async () => ({
    ok: true,
    accessToken: "tok",
  });

  const forward = createHostProxyForwarder(runtime);
  forward(frame);

  await flush();
  expect(dispatchCalls).toHaveLength(1);
  expect(dispatchCalls[0]!.message).toBe(frame);
  expect(dispatchCalls[0]!.poster).toBeDefined();
});

test("drops the frame when the lockfile has no active assistant", () => {
  localModeMocks.readLockfile = () => ({
    activeAssistant: null,
    assistants: [],
  });

  const forward = createHostProxyForwarder(runtime);
  forward(frame);

  expect(dispatchCalls).toHaveLength(0);
});

test("drops the frame when no credential can be minted", async () => {
  localModeMocks.readLockfile = () => ({
    activeAssistant: "asst_1",
    assistants: [{ assistantId: "asst_1", port: 7821 }],
  });
  localModeMocks.getGuardianAccessToken = async () => ({
    ok: false,
    status: 404,
    error: "Guardian token not found",
  });

  const forward = createHostProxyForwarder(runtime);
  forward(frame);

  // The mint is async; the drop happens after it resolves.
  await flush();
  expect(dispatchCalls).toHaveLength(0);
});
