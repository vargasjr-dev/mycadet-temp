import assert from "node:assert/strict";

import { dispatchRoute } from "../http-router.js";
import { RuntimeHttpServer } from "../http-server.js";
import type { HttpContext } from "../http-types.js";

export const inProcessServer: HttpContext["server"] = {
  requestIP: () => null,
  upgrade: () => false,
};

/** Exercise the HTTP pipeline in process, without opening a socket. */
export async function requestRuntime(
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(new URL(path, "http://127.0.0.1"), init);
  const response = await dispatchRoute(request, inProcessServer);
  assert(response, "Expected an HTTP response");
  return response;
}

/** Only transport tests need a real listener. Let the OS allocate its port. */
export async function startTestRuntime() {
  const previous = process.env.RUNTIME_HTTP_PORT;
  process.env.RUNTIME_HTTP_PORT = "0";
  try {
    const runtime = new RuntimeHttpServer();
    const stop = await runtime.start();
    const server = runtime["server"];
    assert(stop && server?.port);
    return { runtime, port: server.port, stop };
  } finally {
    if (previous === undefined) {
      delete process.env.RUNTIME_HTTP_PORT;
    } else {
      process.env.RUNTIME_HTTP_PORT = previous;
    }
  }
}
