import { finishMigrations } from "../../daemon/daemon-readiness.js";
import { canRunDatabaseStartupTasks } from "../../persistence/db-startup.js";
import { getWorkspaceDir } from "../../util/layout.js";
import { getLogger } from "../../util/logger.js";
import { WORKSPACE_MIGRATIONS } from "./registry.js";
import { applyWorkspaceMigrations } from "./runner.js";

const log = getLogger("workspace-migrations");

export async function startWorkspaceMigrations(): Promise<void> {
  if (!canRunDatabaseStartupTasks()) {
    return;
  }
  const summary = await applyWorkspaceMigrations(
    getWorkspaceDir(),
    WORKSPACE_MIGRATIONS,
  );
  log.info(summary, "Assistant startup: workspace migrations complete");
  finishMigrations();
}
