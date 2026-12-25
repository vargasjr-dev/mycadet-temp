import { afterEach, beforeEach, spyOn } from "bun:test";

import {
  __resetDiskPressureGuardForTests,
  acknowledgeDiskPressureLock,
  evaluateDiskPressureNow,
} from "../../daemon/disk-pressure-guard.js";
const usage = await import("../../util/disk-usage.js");

/** Evaluate the real guard with a critical filesystem sample. */
export function useDiskPressure() {
  afterEach(__resetDiskPressureGuardForTests);
  return async () => {
    const sample = spyOn(usage, "getDiskUsageInfo").mockResolvedValue({
      path: "/",
      totalMb: 100000,
      usedMb: 98000,
      freeMb: 2000,
    });
    try {
      await evaluateDiskPressureNow();
      acknowledgeDiskPressureLock();
    } finally {
      sample.mockRestore();
    }
  };
}

export function useDiskSamples(read: typeof usage.getDiskUsageInfo) {
  let restore: () => void;
  beforeEach(() => {
    const sample = spyOn(usage, "getDiskUsageInfo").mockImplementation(read);
    restore = () => sample.mockRestore();
  });
  afterEach(() => restore());
}
