/**
 * Unit tests for how the IPC transport classifies binary or streaming handler
 * results.
 *
 * A `RouteResponse` (or a bare `Uint8Array` / `ReadableStream` / `Blob`)
 * wraps raw bytes that can't be carried as a JSON `result` field. Rather than
 * silently serialize the body into garbage, the server reports a structured
 * `BINARY_UNSUPPORTED_OVER_IPC` error; the gateway IPC proxy uses that signal
 * to fall back to the HTTP proxy, which streams binary responses correctly.
 */
import { describe, expect, test } from "bun:test";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { RouteResponse } from "../../runtime/routes/types.js";
import { planIpcResult } from "../assistant-server.js";

/**
 * Drive `planIpcResult` — the pure classification `sendResult` dispatches on —
 * and return the JSON envelope it would serialize over the wire.
 */
function captureSendResult(value: unknown): Record<string, unknown> {
  const plan = planIpcResult("req-1", value);
  if (plan.kind !== "json" && plan.kind !== "binary-unsupported") {
    throw new Error(`unexpected plan kind: ${plan.kind}`);
  }
  return jsonObjectSchema.parse(plan.envelope);
}

describe("AssistantIpcServer result classification", () => {
  test("a binary RouteResponse is reported as BINARY_UNSUPPORTED_OVER_IPC", () => {
    const env = captureSendResult(
      new RouteResponse(new Uint8Array([137, 80, 78, 71]), {
        "content-type": "image/png",
      }),
    );

    expect(env.id).toBe("req-1");
    expect(env.statusCode).toBe(421);
    expect(env.errorCode).toBe("BINARY_UNSUPPORTED_OVER_IPC");
    // The binary body must never be JSON-serialized into a `result` field.
    expect("result" in env).toBe(false);
  });

  test("a bare Uint8Array result is also reported as unsupported", () => {
    const env = captureSendResult(new Uint8Array([1, 2, 3]));

    expect(env.errorCode).toBe("BINARY_UNSUPPORTED_OVER_IPC");
    expect("result" in env).toBe(false);
  });

  test("a plain JSON result still serializes into `result`", () => {
    const env = captureSendResult({ ok: true, count: 2 });

    expect(env.result).toEqual({ ok: true, count: 2 });
    expect(env.errorCode).toBeUndefined();
  });

  test("streaming and binary-ok plans route to their send paths", () => {
    // The planner must still classify these for sendResult's dispatcher —
    // they are asserted for kind only; the send paths are covered by the
    // socket-level suites.
    const streaming = planIpcResult("r", {
      stream: new ReadableStream<Uint8Array>(),
      headers: { "content-type": "text/plain" },
    });
    expect(streaming.kind).toBe("streaming");
    const binary = planIpcResult("r", {
      binary: new Uint8Array([1]),
      headers: {},
    });
    expect(binary.kind).toBe("binary");
    if (binary.kind !== "binary") {
      throw new Error("expected binary plan");
    }
    expect(binary.envelope.headers?.["content-length"]).toBe("1");
  });
});
