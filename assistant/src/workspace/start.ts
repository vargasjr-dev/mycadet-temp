import type { StopTask } from "@mycadet/shared/lifecycle";

import {
  runAsyncSqlite,
  spawnDetachedWalCheckpoint,
} from "../persistence/db-async-query.js";
import { getSqlite, isDbOpen, resetDb } from "../persistence/db-connection.js";
import { ensureDataDir } from "../util/layout.js";
import { getLogger } from "../util/logger.js";

const log = getLogger("workspace");
let forcingExit = false;

// A detached checkpoint survives an immediate exit during boot or a stuck drain.
export function checkpointDatabaseBeforeExit(): void {
  forcingExit = true;
  if (isDbOpen() && !spawnDetachedWalCheckpoint()) {
    log.warn("No sqlite3 CLI on host, WAL left at high-water mark on exit");
  }
}

// Own SQLite teardown before any service can open it. Migrations run later
// so HTTP can serve health probes and will drain before SQLite closes.
export function startWorkspace(): StopTask {
  ensureDataDir();
  return stopDatabase;
}

async function stopDatabase(): Promise<void> {
  // Immediate exit already requested a detached checkpoint. Never start a
  // competing checkpoint or block forced exit on a synchronous SQLite call.
  if (forcingExit) {
    return;
  }

  // Optimize query planner statistics before closing so they persist for
  // the next session. Checkpoint WAL and close SQLite so no writes are
  // lost on exit. Each step is in its own try block so later steps still
  // run if an earlier one throws (e.g. SQLITE_BUSY). Skipped entirely when
  // the DB was never opened: there is nothing to persist, fold, or close,
  // and the lazy `getSqlite()` accessor would open the database just to
  // tear it down.
  if (isDbOpen()) {
    try {
      getSqlite().exec("PRAGMA optimize");
    } catch (err) {
      log.warn({ err }, "PRAGMA optimize at shutdown failed (non-fatal)");
    }
    // Fold the WAL back into the main database so the next boot opens a
    // small WAL instead of paying a multi-minute recovery (see
    // `checkpointWalBeforeOpen` in db-init.ts). Runs through `runAsyncSqlite`
    // (sqlite3 subprocess when available) because a synchronous checkpoint
    // of a WAL at its high-water mark blocks the event loop, which keeps the
    // force-exit timer from ever firing. Off the loop, the timer stays
    // armed — and if it fires mid-checkpoint, the subprocess survives
    // `process.exit` and finishes the fold in the background.
    try {
      const checkpointResult = await runAsyncSqlite(
        "PRAGMA wal_checkpoint(TRUNCATE)",
        "shutdown:wal-checkpoint-truncate",
      );
      if (checkpointResult.ok) {
        log.info(
          {
            backend: checkpointResult.backend,
            elapsedMs: checkpointResult.elapsedMs,
          },
          "Shutdown WAL checkpoint complete",
        );
      } else {
        log.warn(
          { error: checkpointResult.error, backend: checkpointResult.backend },
          "WAL checkpoint failed (non-fatal)",
        );
      }
    } catch (err) {
      log.warn({ err }, "WAL checkpoint failed (non-fatal)");
    }
    try {
      resetDb();
    } catch (err) {
      log.warn({ err }, "Database close failed (non-fatal)");
    }
  }
}
