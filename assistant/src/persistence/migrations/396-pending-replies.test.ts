import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";

import { schema } from "../schema/index.js";
import { migratePendingInteractions } from "./393-pending-interactions.js";
import { migratePendingReplies } from "./396-pending-replies.js";

test("upgrades an existing plugin prompt without expiring or rewriting it", () => {
  const sqlite = new Database(":memory:");
  try {
    const db = drizzle(sqlite, { schema });
    migratePendingInteractions(db);
    sqlite.exec(
      "INSERT INTO pending_interactions (request_id,kind,resolver_pid,prompt,answer) VALUES ('old','plugin',0,'{}','accepted')",
    );
    migratePendingReplies(db);
    migratePendingReplies(db);
    expect(
      sqlite
        .query(
          "SELECT prompt,answer,expires_at,reply FROM pending_interactions WHERE request_id='old'",
        )
        .get(),
    ).toEqual({
      prompt: "{}",
      answer: "accepted",
      expires_at: null,
      reply: null,
    });
  } finally {
    sqlite.close();
  }
});
