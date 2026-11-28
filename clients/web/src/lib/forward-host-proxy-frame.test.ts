import { afterEach, describe, expect, test } from "bun:test";

import { forwardHostProxyFrame } from "./forward-host-proxy-frame";

interface ForwardPayload {
  source: string;
  message: unknown;
}

const posted: ForwardPayload[] = [];
const realParent = window.parent;
const realPostMessage = realParent.postMessage.bind(realParent);

describe("forwardHostProxyFrame", () => {
  afterEach(() => {
    Object.defineProperty(window, "parent", {
      value: realParent,
      configurable: true,
    });
    realParent.postMessage = realPostMessage;
    posted.length = 0;
  });

  test("no-ops when not embedded — a standalone window has no app shell", () => {
    let called = false;
    window.parent.postMessage = () => {
      called = true;
    };

    forwardHostProxyFrame({ type: "host_bash_request", requestId: "req-1" });

    expect(called).toBe(false);
  });

  test("posts the frame up to the app shell with the contract's shape", () => {
    Object.defineProperty(window, "parent", {
      value: {
        postMessage: (payload: ForwardPayload) => {
          posted.push(payload);
        },
      },
      configurable: true,
    });

    forwardHostProxyFrame({ type: "host_bash_request", requestId: "req-1" });

    expect(posted).toHaveLength(1);
    expect(posted[0]!.source).toBe("mycadet-web-host-proxy-forward");
    expect(posted[0]!.message).toEqual({
      type: "host_bash_request",
      requestId: "req-1",
    });
  });
});
