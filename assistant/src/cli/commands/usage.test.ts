import { describe, expect, spyOn, test } from "bun:test";

import { Command } from "commander";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { useCliRequests } from "../../__tests__/requests-mock.js";
import { log } from "../logger.js";
import { registerUsageCommand } from "./usage.js";

const ipc = useCliRequests();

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
  const call = ipc.lastCall();
  return jsonObjectSchema.parse(call?.params?.queryParams ?? {});
}

describe("usage --schedule option", () => {
  test("totals forwards --schedule as scheduleId", async () => {
    ipc.on("usage_totals", { buckets: [] });
    await runCommand([
      "totals",
      "--range",
      "all",
      "--schedule",
      "sched-abc123",
    ]);
    expect(ipc.lastCall()?.method).toBe("usage_totals");
    expect(lastQueryParams().scheduleId).toBe("sched-abc123");
  });

  test("totals omits scheduleId when --schedule absent", async () => {
    ipc.on("usage_totals", {});
    await runCommand(["totals", "--range", "all"]);
    expect(ipc.lastCall()?.method).toBe("usage_totals");
    expect(lastQueryParams()).not.toHaveProperty("scheduleId");
  });

  test("daily forwards --schedule as scheduleId", async () => {
    ipc.on("usage_daily", { buckets: [] });
    await runCommand(["daily", "--range", "all", "--schedule", "sched-abc123"]);
    expect(ipc.lastCall()?.method).toBe("usage_daily");
    expect(lastQueryParams().scheduleId).toBe("sched-abc123");
  });

  test("daily omits scheduleId when --schedule absent", async () => {
    ipc.on("usage_daily", { buckets: [] });
    await runCommand(["daily", "--range", "all"]);
    expect(ipc.lastCall()?.method).toBe("usage_daily");
    expect(lastQueryParams()).not.toHaveProperty("scheduleId");
  });

  test("breakdown forwards --schedule as scheduleId alongside groupBy", async () => {
    ipc.on("usage_breakdown", { breakdown: [] });
    await runCommand([
      "breakdown",
      "--range",
      "all",
      "--group-by",
      "provider",
      "--schedule",
      "sched-abc123",
    ]);
    expect(ipc.lastCall()?.method).toBe("usage_breakdown");
    const qp = lastQueryParams();
    expect(qp.scheduleId).toBe("sched-abc123");
    expect(qp.groupBy).toBe("provider");
  });

  test("breakdown omits scheduleId when --schedule absent", async () => {
    ipc.on("usage_breakdown", { breakdown: [] });
    await runCommand(["breakdown", "--range", "all", "--group-by", "provider"]);
    expect(ipc.lastCall()?.method).toBe("usage_breakdown");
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
    const result = await runCommand(["breakdown", "--group-by", "invalid"]);
    expect(exit).toHaveBeenCalledWith(1);
    expect(result.exitCode).toBe(1);
    expect(ipc.calls()).toHaveLength(0);
    const output = error.mock.calls[0]?.[0];
    expect(output).toContain("Invalid --group-by value");
    expect(output).toContain("call_site");
    expect(output).toContain("inference_profile");
  } finally {
    exit.mockRestore();
    error.mockRestore();
  }
});
