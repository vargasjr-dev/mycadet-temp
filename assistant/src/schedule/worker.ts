/**
 * Standalone entry point for the schedule worker as its own OS process.
 *
 * Spawned by the daemon at startup. Loads config, writes a PID file, and
 * claims + executes due schedules (all modes) on a fixed tick until
 * SIGTERM/SIGINT. This process is the sole runner of schedule execution; the
 * daemon's own scheduler tick runs only watchers and sequences.
 *
 * Running as a separate process — off the assistant's main event loop — is
 * the point: expensive scheduled jobs execute here without competing with
 * user-facing traffic, and keep running during a main-thread freeze in the
 * daemon.
 */
import { watch, writeFileSync } from "node:fs";

import { ensureCloudIdentityIds } from "../config/cloud-identity.js";
import { getConfig } from "../config/loader.js";
import { startConversationEvictor } from "../daemon/conversation-evictor.js";
import { finishMigrations } from "../daemon/daemon-readiness.js";
import { stopMcpServerManager } from "../mcp/manager.js";
import { MCP_RELOAD_SIGNAL_FILE } from "../mcp/reload-signal.js";
import { resetDb } from "../persistence/db-connection.js";
import { registerWorkerPluginSurface } from "../plugins/worker-plugin-surface.js";
import { disableStreamSeqStamping } from "../runtime/assistant-stream-state.js";
import { getScheduleWorkerPidPath, getSignalsDir } from "../util/layout.js";
import { getLogger } from "../util/logger.js";
import {
  cleanupWorkerPidFile,
  startWorkerPidFileGuard,
} from "../util/worker-process.js";
import { reconcilePluginSchedules } from "./plugin-schedule-reconciler.js";
import { recoverStaleSchedules } from "./schedule-recovery.js";
import { runDueSchedulesOnce } from "./scheduler.js";
import {
  bootstrapScheduleWorkerMcp,
  reloadScheduleWorkerMcp,
} from "./worker-mcp.js";

const log = getLogger("schedule-worker-process");

/** Same cadence as the daemon scheduler's tick. */
const TICK_INTERVAL_MS = 15_000;

/**
 * Rebuild this process's MCP connections whenever the daemon reports a reload.
 *
 * Watches the signals directory rather than config.json: a reload also follows
 * an OAuth reauthentication and a plugin install, neither of which edits that
 * file, and the daemon already funnels all of them through one reload that
 * writes this signal. Restarts are serialized and coalesced, so a burst of
 * writes (an editor saving config.json, several servers reauthenticating)
 * rebuilds once rather than once per event.
 *
 * Never throws: a signals directory that cannot be watched leaves this process
 * on the servers it connected at startup, which is where it already was.
 */
function watchForMcpReload(): void {
  const signalsDir = getSignalsDir();
  let restarting: Promise<unknown> | null = null;
  let restartQueued = false;

  const restart = (): void => {
    if (restarting) {
      // A reload landed mid-rebuild, so the rebuild in flight may have read
      // the config as it stood before. Run once more after it, not once per
      // event that arrived while it ran.
      restartQueued = true;
      return;
    }
    restarting = reloadScheduleWorkerMcp()
      .catch((err: unknown) => {
        log.warn({ err }, "MCP reload failed in schedule worker");
      })
      .finally(() => {
        restarting = null;
        if (restartQueued) {
          restartQueued = false;
          restart();
        }
      });
  };

  try {
    const watcher = watch(signalsDir, (_eventType, filename) => {
      if (String(filename ?? "") === MCP_RELOAD_SIGNAL_FILE) {
        restart();
      }
    });
    watcher.on("error", (err) => {
      log.warn({ err, signalsDir }, "MCP reload watcher failed");
    });
    watcher.unref();
    log.info({ dir: signalsDir }, "Watching for MCP reload signals");
  } catch (err) {
    log.warn(
      { err, signalsDir },
      "Failed to watch for MCP reload signals; MCP servers stay as connected at startup",
    );
  }
}

async function main(): Promise<void> {
  // The daemon spawns us after migrations succeed. Readiness is process-local,
  // so plugin reconciliation and scheduled turns need that result here too.
  finishMigrations();
  // Only the daemon stamps SSE seqs and writes the shared reservation file.
  disableStreamSeqStamping();
  // Load config up front so a broken config fails the spawn (before the PID
  // file is written) instead of surfacing on the first tick.
  getConfig();
  const pidPath = getScheduleWorkerPidPath();

  // Write PID file so `status` and `stop` can find us.
  writeFileSync(pidPath, String(process.pid), { flag: "w" });
  log.info({ pid: process.pid, pidPath }, "Schedule worker process started");

  // Rehydrate the cloud base URL and IDs from the credential store before
  // the first tick. The daemon does this in main.ts before providers
  // initialize; this standalone process must do it itself so
  // resolveCloudBaseUrl() resolves to the persisted platform environment
  // instead of the CADET_ENVIRONMENT
  // default — otherwise valid credentials are sent to the wrong platform and
  // rejected for inference requests.
  await ensureCloudIdentityIds();

  // This process is the sole runner of schedule execution and hosts real agent
  // conversations (wake, execute, and workflow modes), so it needs the default
  // plugins' hooks and injectors just like the daemon.
  registerWorkerPluginSurface();

  // Recover schedules left `running` by a crashed predecessor. This process
  // owns schedule execution, so the recovery belongs here rather than in the
  // daemon's boot. Best-effort, as it was there.
  try {
    await recoverStaleSchedules();
  } catch (err) {
    log.error({ err }, "Schedule recovery failed — continuing startup");
  }

  // Converge plugin-declared schedules into cron_jobs rows before the first
  // tick claims them. The reconciler contains its own failures and checks DB
  // migration readiness itself; the catch is startup insurance.
  try {
    await reconcilePluginSchedules();
  } catch (err) {
    log.error({ err }, "Plugin schedule reconcile failed — continuing startup");
  }

  await bootstrapScheduleWorkerMcp();

  // React to an MCP reload in the daemon. The server set belongs to the config
  // and the daemon owns the watcher that notices it change; this process holds
  // its own connections to the same servers, so without this it keeps serving
  // whatever was configured when it started, including servers since disabled
  // or removed. Best-effort: a signals directory that cannot be watched leaves
  // this process on its startup connections until it restarts.
  watchForMcpReload();

  // Sweep idle conversations out of the in-memory pool. The daemon starts
  // this at startup; this process hosts conversations too, so without it
  // every scheduled run's conversation is retained for the process lifetime.
  startConversationEvictor();

  let stopped = false;
  let tickRunning = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposePidGuard: (() => void) | null = null;
  const shutdown = (signal: string) => {
    log.info({ signal }, "Schedule worker process shutting down");
    stopped = true;
    if (timer != null) {
      clearInterval(timer);
    }
    disposePidGuard?.();
    // Best-effort, deliberately not awaited: this process exits immediately on
    // a signal by design, and the exit is what everything else here relies on.
    // Starting the close still lets a stdio server see its stdin shut rather
    // than only noticing when the pipe breaks.
    void stopMcpServerManager().catch((err) => {
      log.warn({ err }, "MCP server shutdown failed (non-fatal)");
    });
    cleanupWorkerPidFile(pidPath);
    process.exit(0);
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // Arm the identity guard before the first tick. Its on-arm check runs
  // synchronously, so a worker superseded during startup runs shutdown() —
  // which calls process.exit — here, before it can execute any schedule work.
  disposePidGuard = startWorkerPidFileGuard(pidPath, {
    onEvicted: (reason) => {
      log.warn(
        { reason },
        "Evicted — the PID file no longer names this worker",
      );
      shutdown("pid-file-eviction");
    },
  });

  const tick = async () => {
    if (stopped || tickRunning) {
      return;
    }
    tickRunning = true;
    try {
      const result = await runDueSchedulesOnce();
      const processed = result.completed + result.failed + result.skipped;
      if (processed > 0) {
        log.info({ processed }, "Schedule worker tick complete");
      }
    } catch (err) {
      log.error({ err }, "Schedule worker tick failed");
    } finally {
      tickRunning = false;
    }
  };

  // Deliberately ref'd (unlike the daemon scheduler's timer): this interval
  // is what keeps the standalone process alive between ticks.
  timer = setInterval(() => {
    void tick();
  }, TICK_INTERVAL_MS);
  void tick();

  process.on("SIGUSR1", () => {
    log.info("Received SIGUSR1 — refreshing database connections");
    resetDb();
  });

  // Catch stray exceptions that escape the tick loop so they produce a clean
  // pino-formatted log entry (and PID-file cleanup) instead of a raw stack
  // trace on stderr. The stderr fd is already piped to the log file by the
  // spawner, so even without these handlers the trace would be captured —
  // but this gives us structured logging and graceful shutdown.
  process.on("uncaughtException", (err) => {
    log.error({ err }, "Uncaught exception in schedule worker process");
    cleanupWorkerPidFile(getScheduleWorkerPidPath());
    process.exit(1);
  });

  process.on("unhandledRejection", (reason) => {
    log.error({ reason }, "Unhandled rejection in schedule worker process");
    cleanupWorkerPidFile(getScheduleWorkerPidPath());
    process.exit(1);
  });

  // Clean up if the process exits unexpectedly through any other path.
  process.on("exit", () => {
    stopped = true;
    if (timer != null) {
      clearInterval(timer);
    }
    cleanupWorkerPidFile(getScheduleWorkerPidPath());
  });
}

void main().catch((err) => {
  log.error({ err }, "Schedule worker process failed to start");
  cleanupWorkerPidFile(getScheduleWorkerPidPath());
  process.exit(1);
});
