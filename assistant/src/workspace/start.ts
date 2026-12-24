import type { StopTask } from "@mycadet/shared/lifecycle";

import {
  finishMigrations,
  setDbMigrating,
  setDbMigrationFailed,
} from "../daemon/daemon-readiness.js";
import { startOAuthProviders } from "../oauth/start.js";
import { getMaxPersistedConversationSeq } from "../persistence/conversation-crud.js";
import {
  runAsyncSqlite,
  spawnDetachedWalCheckpoint,
} from "../persistence/db-async-query.js";
import { getSqlite, isDbOpen, resetDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { clearLifecycleQuiesce } from "../persistence/lifecycle-quiesce.js";
import { ensurePromptFiles } from "../prompts/system-prompt.js";
import { floorSeqAbove } from "../runtime/assistant-stream-state.js";
import { ensureDataDir, getWorkspaceDir } from "../util/layout.js";
import { getLogger } from "../util/logger.js";
import { WORKSPACE_MIGRATIONS } from "./migrations/registry.js";
import { applyWorkspaceMigrations } from "./migrations/runner.js";

const log = getLogger("workspace");
let forcingExit = false;

// A detached checkpoint survives an immediate exit during boot or a stuck drain.
export function checkpointDatabaseBeforeExit(): void {
  forcingExit = true;
  if (isDbOpen() && !spawnDetachedWalCheckpoint()) {
    log.warn("No sqlite3 CLI on host, WAL left at high-water mark on exit");
  }
}

export async function startWorkspaceMigrations(): Promise<StopTask> {
  ensureDataDir();
  ensurePromptFiles();
  setDbMigrating();
  try {
    const initResult = await initializeDb();
    // Clear the previous boot's lease before yielding to HTTP.
    clearLifecycleQuiesce();
    // Never reuse a sequence number already served to a client. The anchor
    // column may be unavailable after a failed migration.
    try {
      floorSeqAbove(getMaxPersistedConversationSeq());
    } catch (err) {
      log.warn(
        { err },
        "stream seq floor from persisted anchors failed — continuing startup",
      );
    }
    if (initResult.migrationsOk) {
      log.info("Assistant startup: DB initialized");
    } else {
      setDbMigrationFailed(undefined, initResult);
      log.error(initResult, "Assistant startup: DB migrations failed");
    }
  } catch (err) {
    setDbMigrationFailed(err);
    log.error(
      { err },
      "DB initialization failed — continuing startup in degraded mode",
    );
    return stopDatabase;
  }
  // Historical workspace migrations 041 and 042 read the Google provider.
  try {
    startOAuthProviders();
  } catch (err) {
    log.warn({ err }, "OAuth provider seeding failed. Continuing startup.");
  }

  const summary = await applyWorkspaceMigrations(
    getWorkspaceDir(),
    WORKSPACE_MIGRATIONS,
  );
  log.info(summary, "Assistant startup: workspace migrations complete");
  finishMigrations();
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
