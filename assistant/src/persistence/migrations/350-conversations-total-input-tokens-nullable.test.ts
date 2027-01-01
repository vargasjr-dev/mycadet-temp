/**
 * Tests for migration 350 — dropping NOT NULL from
 * conversations.total_input_tokens via table rebuild.
 *
 * `initializeDb()` runs the full chain: 000 creates the column NOT NULL and
 * 350 rebuilds the table without the constraint, so these tests exercise the
 * real rebuild path, then verify idempotency and index preservation.
 */
import { describe, expect, test } from "bun:test";

const { getDb, getSqlite } = await import("../db-connection.js");
const { initializeDb } = await import("../db-init.js");
const { migrateConversationsTotalInputTokensNullable } =
  await import("./350-conversations-total-input-tokens-nullable.js");

await initializeDb();

function columnInfo(name: string): { notnull: number; dflt_value: unknown } {
  const rows = getSqlite()
    .query<
      { name: string; notnull: number; dflt_value: unknown },
      []
    >(`PRAGMA table_info(conversations)`)
    .all();
  const col = rows.find((r) => r.name === name);
  if (!col) {
    throw new Error(`column ${name} missing`);
  }
  return col;
}

function indexNames(): string[] {
  return getSqlite()
    .query<{ name: string }, []>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'conversations' AND sql IS NOT NULL ORDER BY name`,
    )
    .all()
    .map((r) => r.name);
}

function insertNullTokenCount() {
  getSqlite()
    .query(
      `INSERT INTO conversations (id, created_at, updated_at, total_input_tokens) VALUES (?, ?, ?, NULL)`,
    )
    .run("conv-350-null", Date.now(), Date.now());
}

describe("migration 350 — nullable total_input_tokens", () => {
  test("drops NOT NULL, keeps DEFAULT 0 and sibling constraints", () => {
    expect(columnInfo("total_input_tokens").notnull).toBe(0);
    expect(columnInfo("total_input_tokens").dflt_value).toBe("0");
    expect(columnInfo("total_output_tokens").notnull).toBe(1);
    expect(columnInfo("created_at").notnull).toBe(1);
  });

  test("accepts an explicit NULL total_input_tokens", () => {
    insertNullTokenCount();
    const row = getSqlite()
      .query<
        { total_input_tokens: number | null },
        []
      >(`SELECT total_input_tokens FROM conversations WHERE id = 'conv-350-null'`)
      .get()!;
    expect(row.total_input_tokens).toBeNull();
  });

  test("preserves the conversations indexes across the rebuild", () => {
    expect(indexNames()).toContain("idx_conversations_updated_at");
    expect(indexNames()).toContain("idx_conversations_last_message_at");
    expect(indexNames()).toContain("idx_conversations_parent_conversation_id");
  });

  test("is idempotent — re-running no-ops and preserves rows", () => {
    insertNullTokenCount();
    const before = indexNames();
    migrateConversationsTotalInputTokensNullable(getDb());
    expect(indexNames()).toEqual(before);
    expect(
      getSqlite()
        .query(`SELECT 1 FROM conversations WHERE id = 'conv-350-null'`)
        .get(),
    ).not.toBeNull();
  });
});
