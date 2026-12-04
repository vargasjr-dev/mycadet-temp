import { getLogger, LOG_RETENTION_DAYS, pruneOldLogFiles } from "./logger.js";
import { getGatewayLogDir } from "./paths.js";

/** How often the background log-retention sweep runs. */
export const LOG_RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

const log = getLogger("log-retention");

/**
 * Background sweep that prunes the gateway's own log files once they pass
 * the retention window. Runs alongside the other scheduled tasks; the dir
 * and window are the logger's constants, not configuration.
 */
export function startLogRetentionSweep(): () => void {
  const interval = setInterval(() => {
    try {
      const removed = pruneOldLogFiles(getGatewayLogDir(), LOG_RETENTION_DAYS);
      if (removed > 0) {
        log.info(
          { removed, retentionDays: LOG_RETENTION_DAYS },
          "Pruned old log files",
        );
      }
    } catch (err) {
      log.warn({ err }, "Log retention sweep failed");
    }
  }, LOG_RETENTION_SWEEP_INTERVAL_MS);
  interval.unref();
  return () => clearInterval(interval);
}
