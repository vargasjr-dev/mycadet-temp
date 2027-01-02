import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const pendingInteractions = sqliteTable(
  "pending_interactions",
  {
    requestId: text("request_id").primaryKey(),
    conversationId: text("conversation_id"),
    kind: text("kind").notNull(),
    resolverPid: integer("resolver_pid").notNull(),
    toolName: text("tool_name"),
    riskLevel: text("risk_level"),
    prompt: text("prompt", { mode: "json" }),
    expiresAt: integer("expires_at"),
    reply: text("reply"),
    answer: text("answer", { enum: ["accepted", "dismissed", "replied"] }),
  },
  (table) => [
    index("pending_interactions_conversation_kind").on(
      table.conversationId,
      table.kind,
    ),
  ],
);
