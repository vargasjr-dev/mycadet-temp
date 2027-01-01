import { Database } from "bun:sqlite";
import { afterAll } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";

import {
  clearStoredDb,
  type DbSlotKey,
  setStoredDb,
} from "../../persistence/db-singleton.js";
import { schema } from "../../persistence/schema/index.js";

/** Own the SQLite handles so tests can inspect rows even after simulating an unavailable connection. */
export function useTestDatabases() {
  const handles = new Map<DbSlotKey, Database>();
  afterAll(() => {
    for (const [slot, sqlite] of handles) {
      clearStoredDb(slot);
      sqlite.close();
    }
  });
  return (slot: DbSlotKey, snapshot?: Uint8Array) => {
    clearStoredDb(slot);
    handles.get(slot)?.close();
    const sqlite = snapshot
      ? Database.deserialize(snapshot)
      : new Database(":memory:");
    handles.set(slot, sqlite);
    setStoredDb(slot, drizzle(sqlite, { schema }), () => {});
    return sqlite;
  };
}
