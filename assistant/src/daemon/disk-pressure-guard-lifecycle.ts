/**
 * Disk-pressure guard wiring for the daemon lifecycle.
 *
 * Starts the guard at boot and defers the first full sample onto a macrotask so
 * it never blocks startup, and stops the guard (cancelling any pending deferred
 * sample) on shutdown.
 */
import { getLogger } from "../util/logger.js";
import {
  evaluateDiskPressureNow,
  startDiskPressureGuard,
  stopDiskPressureGuard,
} from "./disk-pressure-guard.js";

const log = getLogger("disk-pressure-guard-lifecycle");

async function runDeferredDiskPressureStartupSample(): Promise<void> {
  try {
    const status = await evaluateDiskPressureNow();
    if (status.error) {
      log.warn(
        { error: status.error },
        "Disk pressure guard sample failed during startup — continuing unlocked",
      );
    }
  } catch (err) {
    log.warn(
      { err },
      "Disk pressure guard failed during startup — continuing unlocked",
    );
  }
}

export function startDiskPressureGuardForLifecycle(): () => void {
  let sample: ReturnType<typeof setTimeout> | undefined;
  try {
    if (startDiskPressureGuard().enabled) {
      sample = setTimeout(runDeferredDiskPressureStartupSample, 0);
      sample.unref();
    }
  } catch (err) {
    log.warn(
      { err },
      "Disk pressure guard failed during startup — continuing unlocked",
    );
  }
  return () => {
    if (sample) {
      clearTimeout(sample);
    }
    stopDiskPressureGuard();
  };
}
