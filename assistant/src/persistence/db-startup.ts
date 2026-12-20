import { getDbMigrationReadiness } from "../daemon/daemon-readiness.js";
import { isDbOpen } from "./db-connection.js";

// Individual failed steps allow best-effort startup. An exception during
// initialization can leave a partially opened database.
export function canRunDatabaseStartupTasks(): boolean {
  const migrations = getDbMigrationReadiness();
  return (
    isDbOpen() &&
    migrations.state !== "not_started" &&
    (migrations.state !== "failed" || migrations.error === undefined)
  );
}
