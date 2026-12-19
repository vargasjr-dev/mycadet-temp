import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  type FeedItem,
  type FeedItemGuardianRequest,
  type FeedItemStatus,
  type FeedItemUrgency,
  isPendingGuardianFeedItem,
} from "../api/responses/notification-inbox.js";
import { getSqlite } from "../persistence/db-connection.js";
import { broadcastMessage } from "../runtime/assistant-event-hub.js";
import { getDataDir } from "../util/layout.js";
import { getLogger } from "../util/logger.js";
import { parseFeedFile } from "./legacy-inbox.js";

const log = getLogger("notification-inbox");
type InboxDb = ReturnType<typeof getSqlite>;

export const LEGACY_INBOX_FILENAME = "home-feed.json";
export function getLegacyInboxPath(): string {
  return join(getDataDir(), LEGACY_INBOX_FILENAME);
}

function put(db: InboxDb, item: FeedItem): void {
  const expiry = Date.parse(item.expiresAt ?? "");
  db.query(
    `INSERT INTO notification_inbox(id, payload, expires_at) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, expires_at=excluded.expires_at`,
  ).run(item.id, JSON.stringify(item), Number.isFinite(expiry) ? expiry : null);
}

function timestamp(db: InboxDb) {
  return db
    .query<
      { updated_at: string },
      []
    >("SELECT updated_at FROM notification_inbox_state WHERE singleton=1")
    .get()?.updated_at;
}

// Import on first access, after workspace migrations normalize older files.
// The second check under the write lock prevents another worker replaying
// stale JSON over a read/dismiss action. Never update the legacy file.
function initialize(db: InboxDb): string {
  const current = timestamp(db);
  if (current !== undefined) {
    return current;
  }
  return db
    .transaction(() => {
      const existing = timestamp(db);
      if (existing !== undefined) {
        return existing;
      }
      let updatedAt = new Date(0).toISOString();
      let raw: string | undefined;
      try {
        raw = readFileSync(getLegacyInboxPath(), "utf8");
      } catch (err) {
        if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
          throw err;
        }
      }
      if (raw !== undefined) {
        let legacy;
        try {
          legacy = parseFeedFile(JSON.parse(raw));
        } catch (err) {
          log.warn(
            { err },
            "Invalid legacy inbox, preserving file and starting empty",
          );
        }
        if (legacy) {
          if (legacy.droppedCount) {
            log.warn(
              { droppedCount: legacy.droppedCount },
              "Skipped malformed legacy notifications",
            );
          }
          updatedAt = legacy.updatedAt;
          for (const item of legacy.items) {
            put(db, item);
          }
        }
      }
      db.query("INSERT INTO notification_inbox_state VALUES (1, ?)").run(
        updatedAt,
      );
      return updatedAt;
    })
    .immediate();
}

function items(db: InboxDb): FeedItem[] {
  return db
    .query<{ payload: string }, [number]>(
      "SELECT payload FROM notification_inbox WHERE expires_at IS NULL OR expires_at > ?",
    )
    .all(Date.now())
    .map((row) => JSON.parse(row.payload));
}

export function readNotificationInbox() {
  const db = getSqlite();
  initialize(db);
  return db.transaction(() => ({
    items: items(db).sort(compareFeedItems),
    updatedAt: timestamp(db)!,
  }))();
}

// SQLite serializes workers as well as concurrent callers in this process.
// Publish only after commit so readers always observe the new state.
function write<T>(apply: (db: InboxDb) => T, failure: T): T {
  let result;
  try {
    const db = getSqlite();
    initialize(db);
    result = db
      .transaction(() => {
        db.query("DELETE FROM notification_inbox WHERE expires_at <= ?").run(
          Date.now(),
        );
        const value = apply(db);
        const updatedAt = new Date().toISOString();
        db.query(
          "UPDATE notification_inbox_state SET updated_at=? WHERE singleton=1",
        ).run(updatedAt);
        const newItemCount = db
          .query<
            { n: number },
            [number]
          >(`SELECT count(*) AS n FROM notification_inbox WHERE json_extract(payload, '$.status')='new' AND (expires_at IS NULL OR expires_at > ?)`)
          .get(Date.now())!.n;
        return { value, updatedAt, newItemCount };
      })
      .immediate();
  } catch (err) {
    log.warn({ err }, "Failed to write notification inbox");
    return failure;
  }
  broadcastMessage({
    type: "home_feed_updated",
    updatedAt: result.updatedAt,
    newItemCount: result.newItemCount,
  });
  return result.value;
}

export async function appendFeedItem(item: FeedItem): Promise<void> {
  write((db) => put(db, item), undefined);
}

export async function patchFeedItemStatus(
  id: string,
  status: FeedItemStatus,
): Promise<FeedItem | null> {
  return patchFeedItemContent(id, { status });
}

export interface FeedItemContentPatch {
  title?: string;
  summary?: string;
  urgency?: FeedItemUrgency;
  /**
   * New status, or an updater applied inside the transaction so it
   * reads the item as of write time. Use the updater for a conditional
   * transition: a plain value would overwrite a status another writer
   * set before this transaction started.
   */
  status?: FeedItemStatus | ((existing: FeedItem) => FeedItemStatus);
  /**
   * Updater for the item's guardian projection, applied inside the
   * transaction so it reads the projection as of write time (a
   * plain replacement value would race concurrent patches). Only runs
   * when the item carries a `guardianRequest`; items without one are
   * left untouched.
   */
  guardianRequest?: (
    existing: FeedItemGuardianRequest,
  ) => FeedItemGuardianRequest;
}

export async function patchFeedItemContent(
  id: string,
  patch: FeedItemContentPatch,
): Promise<FeedItem | null> {
  return write((db) => {
    const row = db
      .query<
        { payload: string },
        [string]
      >("SELECT payload FROM notification_inbox WHERE id=?")
      .get(id);
    if (!row) {
      return null;
    }
    const existing: FeedItem = JSON.parse(row.payload);
    const updated: FeedItem = { ...existing };
    if (patch.title !== undefined) {
      const trimmed = patch.title.trim();
      // Blank titles are ignored: an item keeps its title once it has one.
      if (trimmed.length > 0) {
        updated.title = trimmed;
      }
    }
    if (patch.summary !== undefined) {
      updated.summary = patch.summary;
    }
    if (patch.urgency !== undefined) {
      updated.urgency = patch.urgency;
    }
    if (patch.status !== undefined) {
      updated.status =
        typeof patch.status === "function"
          ? patch.status(existing)
          : patch.status;
    }
    if (patch.guardianRequest !== undefined && existing.guardianRequest) {
      updated.guardianRequest = patch.guardianRequest(existing.guardianRequest);
    }

    put(db, updated);
    return updated;
  }, null);
}

function updateMatching(
  db: InboxDb,
  change: (item: FeedItem) => FeedItem | undefined,
): number {
  let count = 0;
  for (const item of items(db)) {
    const updated = change(item);
    if (updated) {
      put(db, updated);
      count++;
    }
  }
  return count;
}

export async function stripConversationIds(
  conversationId?: string,
): Promise<number> {
  return write(
    (db) =>
      updateMatching(db, (item) =>
        item.conversationId &&
        (conversationId === undefined || item.conversationId === conversationId)
          ? { ...item, conversationId: undefined }
          : undefined,
      ),
    0,
  );
}

export async function clearAllConversationIds(): Promise<number> {
  return stripConversationIds();
}

export async function bulkSetFeedItemStatus(
  from: readonly FeedItemStatus[],
  to: FeedItemStatus,
  ids?: readonly string[],
): Promise<number> {
  const selected = ids ? new Set(ids) : null;
  return write(
    (db) =>
      updateMatching(db, (item) => {
        if (
          item.status === to ||
          !from.includes(item.status) ||
          (selected && !selected.has(item.id)) ||
          (to === "dismissed" && isPendingGuardianFeedItem(item))
        ) {
          return undefined;
        }
        return { ...item, status: to };
      }),
    -1,
  );
}

function compareFeedItems(a: FeedItem, b: FeedItem): number {
  if (a.priority !== b.priority) {
    return b.priority - a.priority;
  }
  const aMs = Date.parse(a.createdAt);
  const bMs = Date.parse(b.createdAt);
  if (Number.isNaN(aMs) && Number.isNaN(bMs)) {
    return 0;
  }
  if (Number.isNaN(aMs)) {
    return 1;
  }
  if (Number.isNaN(bMs)) {
    return -1;
  }
  return bMs - aMs;
}
