import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import { Command } from "commander";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { log } from "../logger.js";

let ipcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
let mockIpcResult: {
  ok: boolean;
  result?: unknown;
  error?: string;
} = { ok: true, result: {} };
let exitFromIpcResultCalls: unknown[] = [];

mock.module("../../ipc/cli-client.js", () => ({
  cliIpcCall: async (method: string, params?: Record<string, unknown>) => {
    ipcCalls.push({ method, params });
    return mockIpcResult;
  },
  exitFromIpcResult: (result: unknown) => {
    exitFromIpcResultCalls.push(result);
    process.exitCode = 10;
    throw new Error("exitFromIpcResult called");
  },
}));

const { registerUsageCommand } = await import("./usage.js");

async function runCommand(args: string[]): Promise<{ exitCode: number }> {
  process.exitCode = 0;
  try {
    const program = new Command();
    program.exitOverride();
    program.configureOutput({
      writeErr: () => {},
      writeOut: () => {},
    });
    registerUsageCommand(program);
    await program.parseAsync(["node", "assistant", "usage", ...args]);
  } catch {
    if (process.exitCode === 0) {
      process.exitCode = 1;
    }
  }
  const exitCode = process.exitCode ?? 0;
  process.exitCode = 0;
  return { exitCode };
}

function lastQueryParams(): Record<string, unknown> {
  const call = ipcCalls.at(-1);
  return jsonObjectSchema.parse(call?.params?.queryParams ?? {});
}

describe("usage --schedule option", () => {
  beforeEach(() => {
    ipcCalls = [];
    exitFromIpcResultCalls = [];
    mockIpcResult = { ok: true, result: {} };
  });

  test("totals forwards --schedule as scheduleId", async () => {
    mockIpcResult = { ok: true, result: { buckets: [] } };
    await runCommand([
      "totals",
      "--range",
      "all",
      "--schedule",
      "sched-abc123",
    ]);
    expect(ipcCalls.at(-1)?.method).toBe("usage_totals");
    expect(lastQueryParams().scheduleId).toBe("sched-abc123");
  });

  test("totals omits scheduleId when --schedule absent", async () => {
    await runCommand(["totals", "--range", "all"]);
    expect(ipcCalls.at(-1)?.method).toBe("usage_totals");
    expect(lastQueryParams()).not.toHaveProperty("scheduleId");
  });

  test("daily forwards --schedule as scheduleId", async () => {
    mockIpcResult = { ok: true, result: { buckets: [] } };
    await runCommand(["daily", "--range", "all", "--schedule", "sched-abc123"]);
    expect(ipcCalls.at(-1)?.method).toBe("usage_daily");
    expect(lastQueryParams().scheduleId).toBe("sched-abc123");
  });

  test("daily omits scheduleId when --schedule absent", async () => {
    mockIpcResult = { ok: true, result: { buckets: [] } };
    await runCommand(["daily", "--range", "all"]);
    expect(ipcCalls.at(-1)?.method).toBe("usage_daily");
    expect(lastQueryParams()).not.toHaveProperty("scheduleId");
  });

  test("breakdown forwards --schedule as scheduleId alongside groupBy", async () => {
    mockIpcResult = { ok: true, result: { breakdown: [] } };
    await runCommand([
      "breakdown",
      "--range",
      "all",
      "--group-by",
      "provider",
      "--schedule",
      "sched-abc123",
    ]);
    expect(ipcCalls.at(-1)?.method).toBe("usage_breakdown");
    const qp = lastQueryParams();
    expect(qp.scheduleId).toBe("sched-abc123");
    expect(qp.groupBy).toBe("provider");
  });

  test("breakdown omits scheduleId when --schedule absent", async () => {
    mockIpcResult = { ok: true, result: { breakdown: [] } };
    await runCommand(["breakdown", "--range", "all", "--group-by", "provider"]);
    expect(ipcCalls.at(-1)?.method).toBe("usage_breakdown");
    expect(lastQueryParams()).not.toHaveProperty("scheduleId");
  });
});

test("rejects invalid breakdown dimensions", async () => {
  const error = spyOn(log, "error").mockImplementation(() => {});
  const exit = spyOn(process, "exit").mockImplementation((code) => {
    process.exitCode = Number(code);
    throw new Error("process.exit");
  });
  try {
    ipcCalls = [];
    const result = await runCommand(["breakdown", "--group-by", "invalid"]);
    expect(exit).toHaveBeenCalledWith(1);
    expect(result.exitCode).toBe(1);
    expect(ipcCalls).toHaveLength(0);
    const output = error.mock.calls[0]?.[0];
    expect(output).toContain("Invalid --group-by value");
    expect(output).toContain("call_site");
    expect(output).toContain("inference_profile");
  } finally {
    exit.mockRestore();
    error.mockRestore();
  }
});
