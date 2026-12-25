import { beforeEach } from "bun:test";

import { useTestDatabases } from "./test-database.js";
export function useCheckpoints() {
  const open = useTestDatabases();
  let db: ReturnType<typeof open>;
  beforeEach(() => {
    db = open("main");
    db.exec(`CREATE TABLE memory_checkpoints(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at INTEGER NOT NULL);
 CREATE TABLE writes(op TEXT);
 CREATE TRIGGER writes_set BEFORE INSERT ON memory_checkpoints WHEN NEW.updated_at>0 BEGIN INSERT INTO writes VALUES ('set:'||NEW.key); END;
 CREATE TRIGGER writes_delete AFTER DELETE ON memory_checkpoints BEGIN INSERT INTO writes VALUES ('delete:'||OLD.key); END;`);
  });
  return {
    seed(key: string, value: string) {
      db.run("INSERT OR REPLACE INTO memory_checkpoints VALUES(?,?,0)", [
        key,
        value,
      ]);
    },
    writes() {
      return db
        .query<{ op: string }, []>("SELECT op FROM writes ORDER BY rowid")
        .all()
        .map((row) => row.op);
    },
    clear() {
      db.exec("DELETE FROM memory_checkpoints");
    },
    clearWrites() {
      db.exec("DELETE FROM writes");
    },
    disconnect() {
      db.exec("ALTER TABLE memory_checkpoints RENAME TO offline");
    },
    reconnect() {
      db.exec("ALTER TABLE offline RENAME TO memory_checkpoints");
    },
    rejectWrites(key: string) {
      db.exec("CREATE TABLE blocked_keys(key TEXT)");
      db.run("INSERT INTO blocked_keys VALUES(?)", [key]);
      db.exec(
        "CREATE TRIGGER blocked BEFORE INSERT ON memory_checkpoints WHEN NEW.key IN (SELECT key FROM blocked_keys) BEGIN SELECT RAISE(ABORT,'checkpoint write failed'); END;",
      );
    },
    allowWrites() {
      db.exec("DROP TRIGGER blocked");
    },
  };
}
