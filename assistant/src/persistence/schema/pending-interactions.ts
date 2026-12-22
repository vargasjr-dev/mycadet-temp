import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import type { PendingInteraction } from "../../runtime/pending-interactions.js";
import type { StoredInteraction } from "../../runtime/plugin-interaction.js";

export const pendingInteractions = sqliteTable(
  "pending_interactions",
  {
    requestId: text("request_id").primaryKey(),
    conversationId: text("conversation_id"),
    kind: text("kind").$type<PendingInteraction["kind"]>().notNull(),
    resolverPid: integer("resolver_pid").notNull(),
    toolName: text("tool_name"),
    riskLevel: text("risk_level"),
    prompt: text("prompt", { mode: "json" }).$type<StoredInteraction>(),
    answer: text("answer", { enum: ["accepted", "dismissed"] }),
  },
  (table) => [
    index("pending_interactions_conversation_kind").on(
      table.conversationId,
      table.kind,
    ),
  ],
);
