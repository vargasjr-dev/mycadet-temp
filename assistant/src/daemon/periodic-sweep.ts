import type { StopTask } from "@mycadet/shared/lifecycle";

import { getLogger } from "../util/logger.js";

const log = getLogger("periodic-sweep");

// Skip ticks while a previous pass is running. Stopping the timer leaves
// any active work to its owner (a channel retry can be an entire agent turn).
export function startPeriodicSweep(
  intervalMs: number,
  run: () => unknown,
): StopTask {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) {
      return;
    }
    busy = true;
    try {
      await run();
    } catch (err) {
      log.error({ err, sweep: run.name }, "Periodic sweep failed");
    } finally {
      busy = false;
    }
  }, intervalMs);
  return () => clearInterval(timer);
}
