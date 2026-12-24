/**
 * Resource-pressure guard wiring for the daemon lifecycle.
 *
 * Starts the guard at boot and defers the first sample onto a macrotask so it
 * never blocks startup, and stops the guard (cancelling any pending deferred
 * sample) on shutdown. When the guard is disabled (non-cloud), no deferred
 * sample is scheduled.
 */
import { getLogger } from "../util/logger.js";
import {
  evaluateResourcePressureNow,
  startResourcePressureGuard,
  stopResourcePressureGuard,
} from "./resource-pressure-guard.js";

const log = getLogger("resource-pressure-guard-lifecycle");

function runDeferredResourcePressureStartupSample(): void {
  try {
    const status = evaluateResourcePressureNow();
    if (status.error) {
      log.warn(
        { error: status.error },
        "Resource pressure guard sample failed during startup, continuing",
      );
    }
  } catch (err) {
    log.warn(
      { err },
      "Resource pressure guard failed during startup, continuing",
    );
  }
}

export function startResourcePressureGuardForLifecycle(): () => void {
  let sample: ReturnType<typeof setTimeout> | undefined;
  try {
    if (startResourcePressureGuard().enabled) {
      sample = setTimeout(runDeferredResourcePressureStartupSample, 0);
      sample.unref();
    }
  } catch (err) {
    log.warn(
      { err },
      "Resource pressure guard failed during startup, continuing",
    );
  }
  return () => {
    if (sample) {
      clearTimeout(sample);
    }
    stopResourcePressureGuard();
  };
}
