import {
  finishMigrations,
  getDbMigrationReadiness,
} from "../../daemon/daemon-readiness.js";
import { isDbOpen } from "../../persistence/db-connection.js";
import { getWorkspaceDir } from "../../util/layout.js";
import { getLogger } from "../../util/logger.js";
import { WORKSPACE_MIGRATIONS } from "./registry.js";
import { applyWorkspaceMigrations } from "./runner.js";

const log = getLogger("workspace-migrations");

export async function startWorkspaceMigrations(): Promise<void> {
  // Individual failed steps allow best-effort workspace migration. An
  // exception during initialization can leave a partially opened database.
  const migrations = getDbMigrationReadiness();
  if (
    !isDbOpen() ||
    (migrations.state === "failed" && migrations.error !== undefined)
  ) {
    return;
  }
  const summary = await applyWorkspaceMigrations(
    getWorkspaceDir(),
    WORKSPACE_MIGRATIONS,
  );
  log.info(summary, "Assistant startup: workspace migrations complete");
  finishMigrations();
}
