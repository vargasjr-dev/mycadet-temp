import { type DrizzleDb, getSqliteFrom } from "../db-connection.js";

// Older records only have the permission decision. Leave their result unknown.
export function migrateToolResultError(database: DrizzleDb): void {
  const db = getSqliteFrom(database);
  if (
    !db
      .query(
        "SELECT 1 FROM pragma_table_info('tool_invocations') WHERE name = 'is_error'",
      )
      .get()
  ) {
    db.exec("ALTER TABLE tool_invocations ADD COLUMN is_error INTEGER");
  }
}
