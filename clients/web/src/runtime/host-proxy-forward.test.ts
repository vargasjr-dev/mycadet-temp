import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { publish } from "@/lib/event-bus";
import type {
  AssistantEvent,
  AssistantEventEnvelope,
} from "@mycadet/assistant-api";

// Control the host branch directly so each case exercises one transport.
let runningInElectron = false;
mock.module("@/runtime/is-electron", () => ({
  isElectron: () => runningInElectron,
}));

const { subscribeHostProxyForwardSource } =
  await import("./host-proxy-forward");

const envelope = (message: AssistantEvent): AssistantEventEnvelope => ({
  id: "evt-1",
  emittedAt: new Date().toISOString(),
  message,
});

let forward = mock((_message: Record<string, unknown>) => {});

beforeEach(() => {
  forward = mock((_message: Record<string, unknown>) => {});
  (window as { cadet?: unknown }).cadet = {
    hostProxy: { forward },
  };
});

afterEach(() => {
  runningInElectron = false;
  delete (window as { cadet?: unknown }).cadet;
});

describe("subscribeHostProxyForwardSource", () => {
  test("forwards host request and cancel frames over the bridge", () => {
    runningInElectron = true;
    const unsubscribe = subscribeHostProxyForwardSource();

    publish(
      "sse.event",
      envelope({
        type: "host_bash_request",
        requestId: "req-1",
        conversationId: "conv-1",
        command: "echo hi",
      }),
    );
    publish(
      "sse.event",
      envelope({
        type: "host_file_cancel",
        requestId: "req-2",
        conversationId: "conv-1",
      }),
    );

    expect(forward).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  test("ignores non-host frames", () => {
    runningInElectron = true;
    const unsubscribe = subscribeHostProxyForwardSource();

    publish("sse.event", envelope({ type: "assistant_status" }));

    expect(forward).not.toHaveBeenCalled();
    unsubscribe();
  });

  test("no-ops off Electron — no bridge, no forward", () => {
    const unsubscribe = subscribeHostProxyForwardSource();

    publish(
      "sse.event",
      envelope({
        type: "host_bash_request",
        requestId: "req-1",
        conversationId: "conv-1",
        command: "echo hi",
      }),
    );

    expect(forward).not.toHaveBeenCalled();
    unsubscribe();
  });
});
