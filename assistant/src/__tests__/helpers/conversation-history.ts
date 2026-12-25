import { eq, sql } from "drizzle-orm";

import { getDb } from "../../persistence/db-connection.js";
import {
  conversations,
  messages,
} from "../../persistence/schema/conversations.js";

export function seedHistory(
  id: string,
  rows: Array<{
    id: string;
    role: string;
    content: unknown;
    createdAt?: number;
    metadata?: string | null;
  }>,
  summary?: { contextSummary: string; contextCompactedMessageCount: number },
) {
  const db = getDb();
  const now = Date.now();
  db.delete(conversations).where(eq(conversations.id, id)).run();
  db.insert(conversations)
    .values({ id, createdAt: now, updatedAt: now, ...summary })
    .run();
  for (const [i, row] of rows.entries()) {
    appendHistoryRow(id, i, row);
  }
}
export function appendHistoryRow(
  id: string,
  i: number,
  row: {
    id: string;
    role: string;
    content: unknown;
    createdAt?: number;
    metadata?: string | null;
  },
) {
  const db = getDb();
  const now = Date.now();
  db.run(
    sql`INSERT INTO messages (id,conversation_id,role,content,created_at,metadata) VALUES (${row.id},${id},${row.role},${typeof row.content === "string" ? row.content : JSON.stringify(row.content)},${row.createdAt ?? now + i},${row.metadata ?? null})`,
  );
}

export function seedSecret(value: string) {
  seedHistory("secret-test", [
    {
      id: "sensitive",
      role: "user",
      content: [{ type: "text", text: "My token is " + value }],
    },
  ]);
  return () => {
    const row = getDb()
      .select()
      .from(messages)
      .where(eq(messages.id, "sensitive"))
      .get();
    if (!row) {
      throw new Error("Missing transcript");
    }
    return row.content;
  };
}

export function persistSurface(conversationId: string, surfaceId: string) {
  seedHistory(conversationId, [
    {
      id: crypto.randomUUID(),
      role: "assistant",
      content: [
        {
          type: "ui_surface",
          surfaceId,
          surfaceType: "skill_card",
          display: "inline",
          title: "Saved",
          data: {},
        },
      ],
    },
  ]);
}
