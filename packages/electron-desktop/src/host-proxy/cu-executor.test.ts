import { describe, expect, test } from "bun:test";
import { createCuHelperProxyExecutor, cuExecutorConfig } from "./cu-executor";

const config = (supported = true) =>
  cuExecutorConfig({
    logger: { info() {}, warn() {}, error() {} },
    resolveHelper: () => {
      throw new Error("not called");
    },
    supportsWindowCapture: supported,
  });
const build = (
  input: Record<string, unknown>,
  supported = true,
  toolName = "computer_use_observe",
) =>
  config(supported).buildParams(
    { type: "host_cu_request", toolName, input },
    "req",
  );

describe("window-scoped observations", () => {
  test("maps public ID to the existing native key without mutating input", () => {
    const input = { capture_window_id: 4211 };
    expect(build(input)).toMatchObject({
      params: { input: { captureWindowId: 4211 } },
    });
    expect(input).toEqual({ capture_window_id: 4211 });
  });
  test("leaves legacy requests unchanged", () => {
    expect(build({})).toMatchObject({ params: { input: {} } });
  });
  test("fails closed on unsupported clients", () => {
    expect(build({ capture_window_id: 1 }, false)).toHaveProperty("error");
  });
  test("rejects invalid native IDs", () => {
    for (const id of [0, -1, 1.5, "123", null, NaN, Infinity, 4294967296]) {
      expect(build({ capture_window_id: id })).toHaveProperty("error");
    }
  });
  test("rejects conflicting targets and action scope claims", () => {
    expect(build({ capture_window_id: 1, captureDisplayId: 2 })).toHaveProperty(
      "error",
    );
    expect(build({ capture_window_id: 1, captureWindowId: 2 })).toHaveProperty(
      "error",
    );
    expect(
      build({ capture_window_id: 1 }, true, "computer_use_click"),
    ).toHaveProperty("error");
  });
});

// merged from packages/electron-desktop/src/host-proxy/cu-sequence.test.ts
const cu_sequence__build = (
  supportsSequence: boolean | undefined,
  toolName = "computer_use_sequence",
) =>
  cuExecutorConfig({
    logger: { info() {}, warn() {}, error() {} },
    resolveHelper: () => {
      throw new Error("not called");
    },
    supportsSequence,
  }).buildParams(
    {
      type: "host_cu_request",
      toolName,
      input: { actions: [{ action: "key", key: "cmd+n" }], reasoning: "r" },
    },
    "req",
  );

describe("batched actions", () => {
  test("fails closed on clients built without support", () => {
    expect(cu_sequence__build(undefined)).toHaveProperty("error");
    expect(cu_sequence__build(false)).toHaveProperty("error");
  });
  test("forwards the actions unchanged on supported clients", () => {
    expect(cu_sequence__build(true)).toMatchObject({
      params: {
        toolName: "computer_use_sequence",
        input: { actions: [{ action: "key", key: "cmd+n" }] },
      },
    });
  });
  test("leaves single actions alone on clients without support", () => {
    expect(cu_sequence__build(false, "computer_use_key")).not.toHaveProperty(
      "error",
    );
  });
});

describe("cancelling a request the helper is still running", () => {
  test("tells the helper to stop, not just drops the result", async () => {
    const calls: { method: string; params: unknown }[] = [];
    const executor = createCuHelperProxyExecutor({
      logger: { info() {}, warn() {}, error() {} },
      resolveHelper: () => ({
        call: async (method: string, params?: unknown) => {
          calls.push({ method, params });
          return {};
        },
      }),
      supportsSequence: true,
    });
    executor.handleCancel(
      { type: "host_cu_cancel", requestId: "req-1" },
      {} as never,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual([
      { method: "cu.cancel", params: { requestId: "req-1" } },
    ]);
  });

  test("an older helper without cu.cancel is tolerated", async () => {
    const warnings: string[] = [];
    const executor = createCuHelperProxyExecutor({
      logger: { info() {}, warn: (m: string) => warnings.push(m), error() {} },
      resolveHelper: () => ({
        call: async () => {
          throw new Error("Method not found");
        },
      }),
    });
    executor.handleCancel(
      { type: "host_cu_cancel", requestId: "req-2" },
      {} as never,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warnings.some((w) => w.includes("cu.cancel failed"))).toBe(true);
  });
});
