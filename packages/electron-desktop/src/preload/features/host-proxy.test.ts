import { beforeEach, expect, mock, test } from "bun:test";

import { electronMock } from "../../../test-setup";

import type { CadetBridge } from "@mycadet/ipc-contract";

const send = mock((_channel: string, ..._args: unknown[]) => undefined);

mock.module("electron", () =>
  electronMock({
    ipcRenderer: {
      invoke: () => Promise.resolve(),
      off: () => undefined,
      on: () => undefined,
      send,
    },
  }),
);

const { hostProxyBridge } = await import("./host-proxy");

beforeEach(() => {
  send.mockClear();
});

test("forwards host-proxy frames over the forward channel", () => {
  const bridge: Partial<CadetBridge> = { hostProxy: hostProxyBridge };
  const message = { type: "host_bash_request", requestId: "req-1" };

  bridge.hostProxy?.forward(message);

  expect(send).toHaveBeenCalledWith("cadet:hostProxy:forward", message);
});
