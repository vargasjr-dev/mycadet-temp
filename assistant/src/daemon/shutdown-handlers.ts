import { type StopTask } from "@mycadet/shared/lifecycle";

import { resetDb } from "../persistence/db-connection.js";
import { checkpointDatabaseBeforeExit } from "../persistence/db-shutdown.js";
import { getLogger } from "../util/logger.js";
import { cleanupPidFileIfOwner } from "./daemon-control.js";
import {
  beginShutdown,
  isShuttingDown,
  isStartupComplete,
} from "./daemon-readiness.js";
import { drainStopTasks } from "./stop-tasks.js";

const log = getLogger("lifecycle");

let shutdownTasks: StopTask[] = [];

function reportStopError(err: unknown): void {
  exitCode = 1;
  log.error({ err }, "Shutdown task failed");
}

// Shared so a fatal error (unhandledRejection / uncaughtException) arriving
// mid-drain can upgrade the exit code of an already-running graceful shutdown
// from 0 to 1, ensuring supervisors and CI still see the failure.
let exitCode = 0;

async function shutdown(): Promise<void> {
  if (isShuttingDown()) {
    return;
  }
  beginShutdown();

  // Force exit if graceful shutdown takes too long.
  // Set this BEFORE awaiting heartbeat stop so it covers all
  // potentially-blocking async shutdown work.
  //
  // 30s budget: 15s reserved for Meet session teardown
  // (`MeetSessionManager.shutdownAll`), up to
  // `EMBEDDING_SHUTDOWN_BUDGET_MS` for reaping the embedding worker
  // subprocesses, plus ~5s for the remaining Assistant work (workspace commits,
  // server drain, enrichment, telemetry, mcp, qdrant, sqlite checkpoint).
  // Without a live Meet session the rest of the shutdown routinely completes
  // in under a second, so this only changes behavior for the stuck-shutdown
  // path. Forcing the exit before the embedding reap finishes would orphan the
  // worker this shutdown exists to collect.
  // Keep the timer referenced even if a pending stop owns no active handles.
  const forceTimer = setTimeout(() => {
    log.warn("Graceful shutdown timed out, forcing exit");
    checkpointDatabaseBeforeExit();
    void drainStopTasks(shutdownTasks, "forced", reportStopError);
    process.exit(1);
  }, 30_000);

  await drainStopTasks(shutdownTasks, "graceful", reportStopError);
  clearTimeout(forceTimer);
  process.exit(exitCode);
}

/**
 * Minimal exit for signals and fatal errors that land before startup
 * completes. The graceful `shutdown()` path assumes started subsystems and
 * would interleave its teardown with the still-running startup sequence, so
 * this path does only the work that matters mid-boot: fold the WAL when the
 * DB is already open (detached, so the fold survives the exit) and remove
 * the PID file when this process wrote it — ownership-checked so a duplicate
 * Assistant process exiting early never deletes the live Assistant's PID file.
 */
export function exitDuringStartup(code: number): void {
  checkpointDatabaseBeforeExit();
  cleanupPidFileIfOwner(process.pid);
  process.exit(code);
}

function handleShutdownSignal(signal: string, message: string): void {
  log.warn({ signal, pid: process.pid, uptime: process.uptime() }, message);
  if (!isStartupComplete()) {
    log.warn(
      { signal },
      "Signal arrived before startup completed — exiting without graceful shutdown",
    );
    exitDuringStartup(0);
    return;
  }
  void shutdown();
}

function handleFatalError(err: unknown, message: string): void {
  log.error({ err }, message);
  exitCode = 1;
  if (!isStartupComplete()) {
    exitDuringStartup(1);
    return;
  }
  void shutdown();
}

/**
 * Install signal and fatal-error handlers. Runs before any blocking startup
 * work — a boot that inherits a large WAL can spend minutes in DB init, and
 * without handlers a SIGTERM in that window is the default hard kill (no WAL
 * fold, no PID cleanup). Handlers stay in the minimal `exitDuringStartup`
 * mode until `setStartupComplete()` marks the Assistant ready; from then on
 * signals run the full graceful `shutdown()`.
 */
export function installShutdownHandlers(shutdownTasksRef: StopTask[]): void {
  shutdownTasks = shutdownTasksRef;
  process.on("SIGTERM", () => {
    handleShutdownSignal(
      "SIGTERM",
      "Received SIGTERM — process termination requested",
    );
  });

  process.on("SIGINT", () => {
    handleShutdownSignal("SIGINT", "Received SIGINT — user interrupt");
  });

  process.on("SIGHUP", () => {
    handleShutdownSignal("SIGHUP", "Received SIGHUP — terminal hangup");
  });

  process.on("SIGUSR1", () => {
    log.info("Received SIGUSR1 — refreshing database connections");
    resetDb();
  });

  process.on("unhandledRejection", (reason) => {
    handleFatalError(
      reason,
      "Unhandled promise rejection — initiating shutdown",
    );
  });

  process.on("uncaughtException", (err) => {
    handleFatalError(err, "Uncaught exception — initiating shutdown");
  });
}
