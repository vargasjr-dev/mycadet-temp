import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import pino from "pino";

import * as logger from "../util/logger.js";
import * as guard from "./disk-pressure-guard.js";

const lifecycleLogger = pino({ enabled: false });
const loggerSpy = spyOn(logger, "getLogger").mockReturnValue(lifecycleLogger);
const {
  startDiskPressureGuardForLifecycle,
  stopDiskPressureGuardForLifecycle,
} = await import("./disk-pressure-guard-lifecycle.js");
loggerSpy.mockRestore();
const start = spyOn(guard, "startDiskPressureGuard");
const stop = spyOn(guard, "stopDiskPressureGuard");
const evaluate = spyOn(guard, "evaluateDiskPressureNow");
const warn = spyOn(lifecycleLogger, "warn");

async function flushStartupSample(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  start
    .mockReset()
    .mockReturnValue({ ...guard.getDiskPressureStatus(), enabled: true });
  stop.mockReset().mockImplementation(() => {});
  evaluate
    .mockReset()
    .mockResolvedValue({ ...guard.getDiskPressureStatus(), error: null });
  warn.mockClear();
});

afterEach(() => {
  stopDiskPressureGuardForLifecycle();
});

afterAll(() => {
  start.mockRestore();
  stop.mockRestore();
  evaluate.mockRestore();
  warn.mockRestore();
});

describe("disk pressure guard lifecycle", () => {
  test("starts once and evaluates off the startup path when enabled", async () => {
    startDiskPressureGuardForLifecycle();

    expect(start).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledTimes(0);

    startDiskPressureGuardForLifecycle();
    expect(start).toHaveBeenCalledTimes(2);
    expect(evaluate).toHaveBeenCalledTimes(0);

    await flushStartupSample();

    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  test("stays inert when the feature flag is disabled", async () => {
    start.mockReturnValue({ ...guard.getDiskPressureStatus(), enabled: false });

    startDiskPressureGuardForLifecycle();
    await flushStartupSample();

    expect(start).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledTimes(0);
  });

  test("logs sample failures and leaves startup unlocked", async () => {
    evaluate.mockResolvedValue({
      ...guard.getDiskPressureStatus(),
      error: "sample failed",
    });

    expect(() => startDiskPressureGuardForLifecycle()).not.toThrow();
    expect(evaluate).toHaveBeenCalledTimes(0);

    await flushStartupSample();

    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("stop clears pending startup sample and stops the guard", async () => {
    startDiskPressureGuardForLifecycle();

    stopDiskPressureGuardForLifecycle();
    await flushStartupSample();

    expect(evaluate).toHaveBeenCalledTimes(0);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
