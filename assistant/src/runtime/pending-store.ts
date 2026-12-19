import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { getDataDir } from "../util/layout.js";
import type { PendingInteraction } from "./pending-interactions.js";
import { interactionSchema } from "./plugin-interaction.js";

// This short-lived state belongs to the workspace, not the lifetime of a
// daemon connection. Keep prompts and answers out of the diagnostic SELECT.
export const PENDING_DATABASE = "pending-interactions.sqlite";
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
      process.pid,
      confirmation?.toolName ?? null,
      confirmation?.riskLevel ?? null,
      plugin ? JSON.stringify(plugin.request) : null,
      plugin?.expiresAt ?? null,
    );
  if (!inserted.changes) {
    throw new Error("Duplicate pending interaction");
  }
}

export function forgetPending(requestId: string) {
  database()
    .query("DELETE FROM interactions WHERE requestId=? AND owner=?")
    .run(requestId, process.pid);
}

export function clearOwnedPending() {
  database().query("DELETE FROM interactions WHERE owner=?").run(process.pid);
}

type Summary = {
  requestId: string;
  conversationId: string | null;
  kind: PendingInteraction["kind"];
  owner: number;
  toolName: string | null;
  riskLevel: string | null;
};
const pending = "answer IS NULL AND (expiresAt IS NULL OR expiresAt > ?)";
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
      [number]
    >(`SELECT requestId, conversationId, kind, owner, toolName, riskLevel FROM interactions WHERE ${pending} ORDER BY rowid`)
    .all(Date.now());
  const live = new Map<number, boolean>();
  return rows.flatMap(
    ({ owner, requestId, conversationId, kind, toolName, riskLevel }) => {
      if (!live.has(owner)) {
        live.set(owner, alive(owner));
      }
      return live.get(owner)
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
        owner: number;
        prompt: string;
        expiresAt: number;
      },
      [number, string | null, string | null, string | null, string | null]
    >(
      `SELECT requestId,conversationId,owner,prompt,expiresAt FROM interactions
      WHERE kind='plugin' AND ${pending} AND (? IS NULL OR conversationId=?) AND (? IS NULL OR requestId=?) ORDER BY rowid`,
    )
    .all(
      Date.now(),
      conversationId ?? null,
      conversationId ?? null,
      requestId ?? null,
      requestId ?? null,
    );
  return rows
    .filter((row) => alive(row.owner))
    .map((row) => ({
      requestId: row.requestId,
      conversationId: row.conversationId,
      kind: "plugin" as const,
      pluginDetails: {
        request: interactionSchema.parse(JSON.parse(row.prompt)),
        expiresAt: row.expiresAt,
      },
    }));
}

// Only the first response for the correct conversation can settle a live row.
export function settlePlugin(
  requestId: string,
  conversationId: string,
  text: string | null,
) {
  return (
    database()
      .query(
        `UPDATE interactions SET answer=?, prompt=NULL
    WHERE requestId=? AND conversationId=? AND kind='plugin' AND ${pending}`,
      )
      .run(JSON.stringify(text), requestId, conversationId, Date.now())
      .changes === 1
  );
}

export function readPluginAnswer(requestId: string) {
  return database()
    .query<
      { answer: string | null },
      [string, number]
    >("SELECT answer FROM interactions WHERE requestId=? AND owner=? AND kind='plugin'")
    .get(requestId, process.pid);
}

// Match the first visible request returned by GET /pending-interactions.
// Watcher snapshots never need to load the plugin's text.
export function visiblePluginRequests() {
  const rows = database()
    .query<
      {
        conversationId: string;
        requestId: string;
        expiresAt: number;
        owner: number;
      },
      [number]
    >(
      `SELECT conversationId, requestId, expiresAt, owner FROM interactions
      WHERE kind='plugin' AND ${pending} ORDER BY rowid`,
    )
    .all(Date.now());
  const visible = new Map<string, string>();
  let expiresAt = Infinity;
  for (const row of rows) {
    if (!visible.has(row.conversationId) && alive(row.owner)) {
      visible.set(row.conversationId, row.requestId);
      expiresAt = Math.min(expiresAt, row.expiresAt);
    }
  }
  return { visible, expiresAt };
}
