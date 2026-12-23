import { describe, expect, test } from "bun:test";

import { useFirstMessage } from "../__tests__/helpers/first-message.js";
import { getSqlite } from "../persistence/db-connection.js";
import { hasReceivedUserMessage } from "./pre-first-message-gate.js";

const setReceived = useFirstMessage(false);
describe("hasReceivedUserMessage", () => {
  test("ignores assistant replies, unfinished rows and background conversations", () => {
    expect(hasReceivedUserMessage()).toBe(false);
    getSqlite().exec(
      `INSERT INTO messages VALUES ('standard','user',0),('standard','assistant',1),('background','user',1)`,
    );
    expect(hasReceivedUserMessage()).toBe(false);
  });
  test("opens on the first completed standard user message and caches only a positive answer", () => {
    expect(hasReceivedUserMessage()).toBe(false);
    getSqlite().run("INSERT INTO messages VALUES ('standard','user',1)");
    expect(hasReceivedUserMessage()).toBe(true);
    getSqlite().run("DELETE FROM messages");
    expect(hasReceivedUserMessage()).toBe(true);
  });
  test("opens with an existing message", () => {
    setReceived(true);
    expect(hasReceivedUserMessage()).toBe(true);
  });
  test("stays closed when the schema is unavailable", () => {
    getSqlite().run("DROP TABLE messages");
    expect(hasReceivedUserMessage()).toBe(false);
  });
});
