import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { type BunSQLiteDatabase, drizzle } from "drizzle-orm/bun-sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { getDataDir } from "../util/layout.js";
import type { PendingInteraction } from "./pending-interactions.js";
import {
  type StoredInteraction,
  storedInteractionSchema,
} from "./plugin-interaction.js";

// Pending state belongs to the workspace, not the lifetime of a
// daemon connection. Keep prompts and answers out of the diagnostic SELECT.
const PENDING_DATABASE = "pending-interactions.sqlite";
const interactions = sqliteTable("interactions", {
  requestId: text("requestId").primaryKey(),
  conversationId: text("conversationId"),
  kind: text("kind").$type<PendingInteraction["kind"]>().notNull(),
  resolverPid: integer("owner").notNull(),
  toolName: text("toolName"),
  riskLevel: text("riskLevel"),
  prompt: text("prompt", { mode: "json" }).$type<StoredInteraction>(),
  answer: text("answer", { enum: ["accepted", "dismissed"] }),
});
let connection:
  | { path: string; sqlite: Database; db: BunSQLiteDatabase }
  | undefined;
function database() {
  const path = join(getDataDir(), PENDING_DATABASE);
  if (connection?.path === path) {
    return connection.db;
  }
  connection?.sqlite.close();
  mkdirSync(getDataDir(), { recursive: true });
  const sqlite = new Database(path, { create: true });
  sqlite.exec(`PRAGMA busy_timeout=2000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS interactions (
      requestId TEXT PRIMARY KEY, conversationId TEXT, kind TEXT NOT NULL,
      owner INTEGER NOT NULL, toolName TEXT, riskLevel TEXT,
      prompt TEXT, answer TEXT
    );
    CREATE INDEX IF NOT EXISTS pending_conversation ON interactions(conversationId, kind);`);
  const db = drizzle(sqlite);
  connection = { path, sqlite, db };
  return db;
}

const ownedLive = and(
  eq(interactions.resolverPid, process.pid),
  ne(interactions.kind, "plugin"),
);

export function insertPending(requestId: string, entry: PendingInteraction) {
  const confirmation =
    entry.kind === "confirmation" || entry.kind === "acp_confirmation"
      ? entry.confirmationDetails
      : undefined;
  const fields = {
    conversationId: entry.conversationId ?? null,
    kind: entry.kind,
    toolName: confirmation?.toolName ?? null,
    riskLevel: confirmation?.riskLevel ?? null,
  };
  const plugin = entry.kind === "plugin" ? entry.pluginDetails : null;
  const insert = database()
    .insert(interactions)
    .values({
      requestId,
      ...fields,
      resolverPid: plugin ? 0 : process.pid,
      prompt: plugin,
    });
  const upsert = plugin
    ? insert.onConflictDoNothing()
    : insert.onConflictDoUpdate({
        target: interactions.requestId,
        set: fields,
        setWhere: ownedLive,
      });
  if (!upsert.returning({ requestId: interactions.requestId }).get()) {
    throw new Error("Duplicate pending interaction");
  }
}

export function forgetPending(requestId: string) {
  database()
    .delete(interactions)
    .where(and(ownedLive, eq(interactions.requestId, requestId)))
    .run();
}

export function clearOwnedPending() {
  database().delete(interactions).where(ownedLive).run();
}

function alive(pid: number) {
  if (pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function listPending() {
  const { requestId, conversationId, kind, resolverPid, toolName, riskLevel } =
    interactions;
  const rows = database()
    .select({
      requestId,
      conversationId,
      kind,
      resolverPid,
      toolName,
      riskLevel,
    })
    .from(interactions)
    .orderBy(sql`rowid`)
    .all();
  const live = new Map<number, boolean>();
  return rows.flatMap(
    ({ resolverPid, requestId, conversationId, kind, toolName, riskLevel }) => {
      if (kind !== "plugin" && !live.has(resolverPid)) {
        live.set(resolverPid, alive(resolverPid));
      }
      return kind === "plugin" || live.get(resolverPid)
        ? [
            {
              requestId,
              conversationId: conversationId ?? undefined,
              kind,
              toolName: toolName ?? undefined,
              riskLevel: riskLevel ?? undefined,
            },
          ]
        : [];
    },
  );
}

export function pluginRequests(conversationId?: string, requestId?: string) {
  const rows = database()
    .select({
      requestId: interactions.requestId,
      conversationId: interactions.conversationId,
      prompt: interactions.prompt,
    })
    .from(interactions)
    .where(
      and(
        eq(interactions.kind, "plugin"),
        conversationId === undefined
          ? undefined
          : eq(interactions.conversationId, conversationId),
        requestId === undefined
          ? undefined
          : eq(interactions.requestId, requestId),
      ),
    )
    .orderBy(sql`rowid`)
    .all();
  return rows.map((row) => {
    if (!row.conversationId) {
      throw new Error("Missing interaction conversation");
    }
    return {
      requestId: row.requestId,
      conversationId: row.conversationId,
      kind: "plugin" as const,
      pluginDetails: storedInteractionSchema.parse(row.prompt),
    };
  });
}

// Claim through callback delivery and transcript persistence. A dead resolver's
// claim can be recovered by the next Guardian submission.
export function claimPlugin(requestId: string, conversationId: string) {
  const db = database();
  const target = and(
    eq(interactions.requestId, requestId),
    eq(interactions.conversationId, conversationId),
    eq(interactions.kind, "plugin"),
  );
  const row = db
    .select({
      resolverPid: interactions.resolverPid,
      answer: interactions.answer,
    })
    .from(interactions)
    .where(target)
    .get();
  if (!row || (row.resolverPid !== 0 && alive(row.resolverPid))) {
    return false;
  }
  // Compare both values so a concurrent delivery followed by release can't
  // turn a stale read into a second callback.
  const claimed = db
    .update(interactions)
    .set({ resolverPid: process.pid })
    .where(
      and(
        target,
        eq(interactions.resolverPid, row.resolverPid),
        row.answer === null
          ? isNull(interactions.answer)
          : eq(interactions.answer, row.answer),
      ),
    )
    .returning({ delivered: interactions.answer })
    .get();
  return claimed ?? false;
}

function claimedPlugin(requestId: string) {
  return and(
    eq(interactions.requestId, requestId),
    eq(interactions.resolverPid, process.pid),
    eq(interactions.kind, "plugin"),
  );
}

// The submitted text belongs to the plugin. Store just enough to resume
// the transcript write without repeating the callback.
export function recordPluginDelivery(requestId: string, accepted: boolean) {
  const result = database()
    .update(interactions)
    .set({ answer: accepted ? "accepted" : "dismissed" })
    .where(and(claimedPlugin(requestId), isNull(interactions.answer)))
    .returning({ requestId: interactions.requestId })
    .get();
  if (!result) {
    throw new Error("Lost interaction claim");
  }
}

export function finishPlugin(requestId: string, success: boolean) {
  const db = database();
  if (success) {
    db.delete(interactions).where(claimedPlugin(requestId)).run();
  } else {
    db.update(interactions)
      .set({ resolverPid: 0 })
      .where(claimedPlugin(requestId))
      .run();
  }
}
