import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { getDataDir } from "../util/layout.js";
import type { PendingInteraction } from "./pending-interactions.js";
import { storedInteractionSchema } from "./plugin-interaction.js";

// Pending state belongs to the workspace, not the lifetime of a
// daemon connection. Keep prompts and answers out of the diagnostic SELECT.
const PENDING_DATABASE = "pending-interactions.sqlite";
let connection: { path: string; db: Database } | undefined;
function database() {
  const path = join(getDataDir(), PENDING_DATABASE);
  if (connection?.path === path) {
    return connection.db;
  }
  connection?.db.close();
  mkdirSync(getDataDir(), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec(`PRAGMA busy_timeout=2000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS interactions (
      requestId TEXT PRIMARY KEY, conversationId TEXT, kind TEXT NOT NULL,
      owner INTEGER NOT NULL, toolName TEXT, riskLevel TEXT,
      prompt TEXT, answer TEXT, expiresAt INTEGER
    );
    CREATE INDEX IF NOT EXISTS pending_conversation ON interactions(conversationId, kind);`);
  connection = { path, db };
  return db;
}

export function insertPending(requestId: string, entry: PendingInteraction) {
  const db = database();
  db.query("DELETE FROM interactions WHERE expiresAt <= ?").run(Date.now());
  const confirmation =
    entry.kind === "confirmation" || entry.kind === "acp_confirmation"
      ? entry.confirmationDetails
      : undefined;
  const plugin = entry.kind === "plugin" ? entry.pluginDetails : undefined;
  const inserted = db
    .query(
      `INSERT INTO interactions
    (requestId, conversationId, kind, owner, toolName, riskLevel, prompt, expiresAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(requestId) DO UPDATE SET conversationId=excluded.conversationId,
    kind=excluded.kind, toolName=excluded.toolName, riskLevel=excluded.riskLevel
    WHERE owner=excluded.owner AND kind!='plugin' AND excluded.kind!='plugin'`,
    )
    .run(
      requestId,
      entry.conversationId ?? null,
      entry.kind,
      plugin ? 0 : process.pid,
      confirmation?.toolName ?? null,
      confirmation?.riskLevel ?? null,
      plugin ? JSON.stringify(plugin) : null,
      null,
    );
  if (!inserted.changes) {
    throw new Error("Duplicate pending interaction");
  }
}

export function forgetPending(requestId: string) {
  database()
    .query(
      "DELETE FROM interactions WHERE requestId=? AND owner=? AND kind!='plugin'",
    )
    .run(requestId, process.pid);
}

export function clearOwnedPending() {
  database()
    .query("DELETE FROM interactions WHERE owner=? AND kind!='plugin'")
    .run(process.pid);
}

type Summary = {
  requestId: string;
  conversationId: string | null;
  kind: PendingInteraction["kind"];
  owner: number;
  toolName: string | null;
  riskLevel: string | null;
};
// A delivered decision awaiting a transcript write is still retryable.
// Legacy timed rows are excluded, including their old free-text answers.
const pending =
  "expiresAt IS NULL AND (answer IS NULL OR (kind='plugin' AND answer IN ('accepted','dismissed')))";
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
  const rows = database()
    .query<
      Summary,
      []
    >(`SELECT requestId, conversationId, kind, owner, toolName, riskLevel FROM interactions WHERE ${pending} ORDER BY rowid`)
    .all();
  const live = new Map<number, boolean>();
  return rows.flatMap(
    ({ owner, requestId, conversationId, kind, toolName, riskLevel }) => {
      if (kind !== "plugin" && !live.has(owner)) {
        live.set(owner, alive(owner));
      }
      return kind === "plugin" || live.get(owner)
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
    .query<
      {
        requestId: string;
        conversationId: string;
        prompt: string;
      },
      [string | null, string | null, string | null, string | null]
    >(
      `SELECT requestId,conversationId,prompt FROM interactions
      WHERE kind='plugin' AND ${pending} AND (? IS NULL OR conversationId=?) AND (? IS NULL OR requestId=?) ORDER BY rowid`,
    )
    .all(
      conversationId ?? null,
      conversationId ?? null,
      requestId ?? null,
      requestId ?? null,
    );
  return rows.map((row) => ({
    requestId: row.requestId,
    conversationId: row.conversationId,
    kind: "plugin" as const,
    pluginDetails: storedInteractionSchema.parse(JSON.parse(row.prompt)),
  }));
}

// Durable requests start unowned. Claim only while invoking the handler.
// A dead resolver's claim can be recovered by the next Guardian submission.
export function claimPlugin(requestId: string, conversationId: string) {
  const db = database();
  const row = db
    .query<
      { owner: number; answer: string | null },
      [string, string]
    >("SELECT owner, answer FROM interactions WHERE requestId=? AND conversationId=? AND kind='plugin' AND expiresAt IS NULL")
    .get(requestId, conversationId);
  if (!row || (row.owner !== 0 && alive(row.owner))) {
    return false;
  }
  const claimed = db
    .query(
      "UPDATE interactions SET owner=? WHERE requestId=? AND conversationId=? AND kind='plugin' AND owner=? AND answer IS ?",
    )
    .run(process.pid, requestId, conversationId, row.owner, row.answer);
  return claimed.changes === 1 ? { delivered: row.answer } : false;
}

// Never store the submitted text. A retry after a successful CLI execution
// only has to finish the corresponding transcript write.
export function recordPluginDelivery(requestId: string, accepted: boolean) {
  const result = database()
    .query(
      "UPDATE interactions SET answer=? WHERE requestId=? AND owner=? AND kind='plugin' AND answer IS NULL",
    )
    .run(accepted ? "accepted" : "dismissed", requestId, process.pid);
  if (!result.changes) {
    throw new Error("Lost interaction claim");
  }
}

export function finishPlugin(requestId: string, success: boolean) {
  const operation = success
    ? "DELETE FROM interactions"
    : "UPDATE interactions SET owner=0";
  database()
    .query(`${operation} WHERE requestId=? AND owner=? AND kind='plugin'`)
    .run(requestId, process.pid);
}
