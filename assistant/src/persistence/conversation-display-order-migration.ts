/**
 * Runtime migration for display_order and is_pinned columns on the
 * conversations table. Extracted into its own module to avoid circular
 * dependencies between conversation-crud.ts and conversation-queries.ts
 * (which needs the migration to run before ORDER BY display_order).
 */

import type { Database } from "bun:sqlite";

import { getLogger } from "../util/logger.js";
import { getSqlite } from "./db-connection.js";
import { rawRun } from "./raw-query.js";
const log = getLogger("conversation-store");

function isDuplicateColumnError(err: unknown): boolean {
  return err instanceof Error && /duplicate column name:/i.test(err.message);
}

function ensureDisplayOrderColumns(): void {
  try {
    rawRun(
      "conversation:migrateDisplayOrder",
      "ALTER TABLE conversations ADD COLUMN display_order INTEGER",
    );
  } catch (err) {
    if (!isDuplicateColumnError(err)) {
      log.error({ err }, "Failed to add display_order column");
      throw err;
    }
  }
  try {
    rawRun(
      "conversation:migrateIsPinned",
      "ALTER TABLE conversations ADD COLUMN is_pinned INTEGER DEFAULT 0",
    );
  } catch (err) {
    if (!isDuplicateColumnError(err)) {
      log.error({ err }, "Failed to add is_pinned column");
      throw err;
    }
  }
}

const migrated = new WeakSet<Database>();

export function ensureDisplayOrderMigration(): void {
  const db = getSqlite();
  if (!migrated.has(db)) {
    ensureDisplayOrderColumns();
    migrated.add(db);
  }
}
