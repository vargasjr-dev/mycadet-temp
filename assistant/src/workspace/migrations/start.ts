import {
  finishMigrations,
  setDbMigrating,
  setDbMigrationFailed,
} from "../../daemon/daemon-readiness.js";
import { startOAuthProviders } from "../../oauth/start.js";
import { getMaxPersistedConversationSeq } from "../../persistence/conversation-crud.js";
import { initializeDb } from "../../persistence/db-init.js";
import { clearLifecycleQuiesce } from "../../persistence/lifecycle-quiesce.js";
import { floorSeqAbove } from "../../runtime/assistant-stream-state.js";
import { getWorkspaceDir } from "../../util/layout.js";
import { getLogger } from "../../util/logger.js";
import { WORKSPACE_MIGRATIONS } from "./registry.js";
import { applyWorkspaceMigrations } from "./runner.js";

const log = getLogger("workspace-migrations");

export async function startWorkspaceMigrations(): Promise<void> {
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
    return;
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
}
