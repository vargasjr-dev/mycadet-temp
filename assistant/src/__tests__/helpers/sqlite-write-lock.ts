import { Database } from "bun:sqlite";

import {
  getSqlite,
  SQLITE_BUSY_TIMEOUT_MS,
} from "../../persistence/db-connection.js";
let writer: Database | undefined;
export function lockWrites() {
  const sqlite = getSqlite();
  writer = new Database(sqlite.filename, { readwrite: true });
  writer.exec("BEGIN IMMEDIATE");
  sqlite.exec("PRAGMA busy_timeout=0");
}
export function unlock() {
  if (writer) {
    writer.close();
    writer = undefined;
    getSqlite().exec("PRAGMA busy_timeout=" + SQLITE_BUSY_TIMEOUT_MS);
  }
}
