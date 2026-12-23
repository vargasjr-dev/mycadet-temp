import { afterEach, beforeEach } from "bun:test";

import { getSqlite } from "../../persistence/db-connection.js";
import { wrapSqliteForSlowQueryLogging } from "../../persistence/slow-query-log.js";
import { _resetPreFirstMessageGateCacheForTests } from "../../runtime/pre-first-message-gate.js";
import { useTestDatabases } from "./test-database.js";

/** Give background workers an isolated message history and lifecycle lease. */
export function useFirstMessage(received = true) {
  const open = useTestDatabases();
  function setReceived(value: boolean) {
    _resetPreFirstMessageGateCacheForTests();
    const db = getSqlite();
    db.run("DELETE FROM messages");
    if (value) {
      db.run("INSERT INTO messages VALUES ('standard','user',1)");
    }
  }
  beforeEach(() => {
    const sqlite = open("main");
    wrapSqliteForSlowQueryLogging(sqlite);
    sqlite.exec(`
 CREATE TABLE conversations(id TEXT PRIMARY KEY,conversation_type TEXT);
 INSERT INTO conversations VALUES ('standard','standard'),('background','background');
 CREATE TABLE messages(conversation_id TEXT,role TEXT,finalized INTEGER);
 CREATE TABLE memory_checkpoints(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at INTEGER NOT NULL);
 `);
    setReceived(received);
  });
  afterEach(_resetPreFirstMessageGateCacheForTests);
  return setReceived;
}
