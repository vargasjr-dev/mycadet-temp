import { afterEach, beforeEach } from "bun:test";

import { z } from "zod";

import { mockHttp } from "../requests-mock.js";
export function useDevTools(
  send: (
    method: string,
    params: unknown,
  ) =>
    | { result: unknown }
    | { error: { code: number; message: string } }
    | undefined,
  onClose: () => void = () => {},
) {
  const originalSocket = globalThis.WebSocket;
  class DevToolsSocket extends EventTarget {
    readyState = 1;
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    close() {
      if (this.readyState === 3) {
        return;
      }
      onClose();
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
    send(raw: string) {
      const { id, method, params } = z
        .object({ id: z.number(), method: z.string(), params: z.unknown() })
        .parse(JSON.parse(raw));
      const attach = method === "Target.attachToTarget";
      const response = attach ? undefined : send(method, params);
      if (!attach && response === undefined) {
        queueMicrotask(() => this.close());
        return;
      }
      const reply = attach
        ? { result: { sessionId: "test-session" } }
        : response;
      queueMicrotask(() =>
        this.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({ id, ...reply }),
          }),
        ),
      );
    }
  }
  beforeEach(() => {
    Object.defineProperty(globalThis, "WebSocket", {
      configurable: true,
      writable: true,
      value: DevToolsSocket,
    });
    const webSocketDebuggerUrl = "ws://localhost:9222/devtools/browser/test";
    mockHttp().on("/json/version", () => ({
      "Protocol-Version": "1.3",
      Browser: "Chrome/133.0",
      webSocketDebuggerUrl,
    }));
    mockHttp().on("/json/list", () => [
      {
        id: "tab",
        type: "page",
        url: "https://example.com",
        title: "Test",
        webSocketDebuggerUrl,
      },
    ]);
  });
  afterEach(() => {
    globalThis.WebSocket = originalSocket;
  });
}
