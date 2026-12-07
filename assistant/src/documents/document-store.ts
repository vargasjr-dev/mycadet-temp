/**
 * Shared document persistence service.
 *
 * Extracted from documents-routes.ts so that both HTTP route handlers and
 * background jobs (e.g. proactive artifact generation) can persist documents
 * without going through the HTTP layer.
 */
import { randomUUID } from "node:crypto";

import { desc, eq } from "drizzle-orm";

import { getDb, getSqlite } from "../persistence/db-connection.js";
import { rawChanges, rawGet } from "../persistence/raw-query.js";
import {
  documentConversations,
  documents,
} from "../persistence/schema/documents.js";
import { getLogger } from "../util/logger.js";
import {
  type DocumentRevisionAuthor,
  type DocumentSnapshotSource,
  getDocumentRevision,
  recordDocumentSnapshot,
  shouldSnapshotBeforeUserSave,
} from "./document-revisions-store.js";

const log = getLogger("document-store");

/** A document record with camelCase field names, mapped from the SQLite row. */
export interface DocumentRecord {
  surfaceId: string;
  conversationId: string;
  title: string;
  content: string;
  wordCount: number;
  createdAt: number;
  updatedAt: number;
  /** Bumped by one on every write. */
  revision: number;
}

/**
 * The listing projection: everything but the body, which the list and search
 * queries deliberately leave out of their SELECTs.
 */
export type DocumentSummary = Omit<DocumentRecord, "content">;

/** Words in a markdown body, the count the `word_count` column stores. */
function countWords(content: string): number {
  return content.split(/\s+/).filter((word) => word.length > 0).length;
}

/** Insert a document–conversation association (idempotent via conflict ignore). */
export function addDocumentConversation(
  surfaceId: string,
  conversationId: string,
): void {
  getDb()
    .insert(documentConversations)
    .values({ surfaceId, conversationId, createdAt: Date.now() })
    .onConflictDoNothing()
    .run();
}

/**
 * Structural row shape every document read feeds the mappers: the listing
 * projection with camelCase names (drizzle maps columns to their model props).
 */
interface DocumentListRow {
  surfaceId: string;
  conversationId: string;
  title: string;
  wordCount: number;
  createdAt: number;
  updatedAt: number;
  revision: number;
}

function mapRowToSummary(row: DocumentListRow): DocumentSummary {
  return {
    surfaceId: row.surfaceId,
    conversationId: row.conversationId,
    title: row.title,
    wordCount: row.wordCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    revision: row.revision,
  };
}

function mapRowToRecord(
  row: DocumentListRow & { content: string },
): DocumentRecord {
  return { ...mapRowToSummary(row), content: row.content };
}

/** Look up a single document by surface ID. Returns `null` when not found. */
export function getDocumentById(surfaceId: string): DocumentRecord | null {
  try {
    const row = getDb()
      .select({
        surfaceId: documents.surfaceId,
        conversationId: documents.conversationId,
        title: documents.title,
        content: documents.content,
        wordCount: documents.wordCount,
        createdAt: documents.createdAt,
        updatedAt: documents.updatedAt,
        revision: documents.revision,
      })
      .from(documents)
      .where(eq(documents.surfaceId, surfaceId))
      .get();

    if (!row) {
      log.info({ surfaceId }, "Document not found");
      return null;
    }

    log.info({ surfaceId }, "Loaded document");
    return mapRowToRecord(row);
  } catch (error) {
    log.error({ err: error, surfaceId }, "Load error");
    return null;
  }
}

/**
 * List documents for a given conversation (via the junction table).
 * Returns an empty array when the conversation has no documents or on error.
 */
export function getDocumentsForConversation(
  conversationId: string,
): DocumentSummary[] {
  try {
    const rows = getDb()
      .select({
        surfaceId: documents.surfaceId,
        conversationId: documentConversations.conversationId,
        title: documents.title,
        wordCount: documents.wordCount,
        createdAt: documents.createdAt,
        updatedAt: documents.updatedAt,
        revision: documents.revision,
      })
      .from(documents)
      .innerJoin(
        documentConversations,
        eq(documentConversations.surfaceId, documents.surfaceId),
      )
      .where(eq(documentConversations.conversationId, conversationId))
      .orderBy(desc(documents.updatedAt))
      .all();

    log.info(
      { conversationId, count: rows.length },
      "Listed documents for conversation",
    );
    return rows.map(mapRowToSummary);
  } catch (error) {
    log.error({ err: error, conversationId }, "List error");
    return [];
  }
}

/**
 * List every document, most recently updated first.
 * Returns an empty array on error.
 */
export function listAllDocuments(): DocumentSummary[] {
  try {
    const rows = getDb()
      .select({
        surfaceId: documents.surfaceId,
        conversationId: documents.conversationId,
        title: documents.title,
        wordCount: documents.wordCount,
        createdAt: documents.createdAt,
        updatedAt: documents.updatedAt,
        revision: documents.revision,
      })
      .from(documents)
      .orderBy(desc(documents.updatedAt))
      .all();

    log.info({ count: rows.length }, "Listed documents");
    return rows.map(mapRowToSummary);
  } catch (error) {
    log.error({ err: error }, "List error");
    return [];
  }
}

/**
 * Delete a document and its conversation associations.
 * Returns `true` if the document existed and was deleted, `false` otherwise.
 */
export function deleteDocument(surfaceId: string): boolean {
  try {
    getDb().delete(documents).where(eq(documents.surfaceId, surfaceId)).run();
    const existed = rawChanges() > 0;
    getDb()
      .delete(documentConversations)
      .where(eq(documentConversations.surfaceId, surfaceId))
      .run();
    log.info({ surfaceId, existed }, "Deleted document");
    return existed;
  } catch (error) {
    log.error({ err: error, surfaceId }, "Delete error");
    return false;
  }
}

/** The document state a conditional save lost to. */
export interface DocumentRevisionConflict {
  revision: number;
  title: string;
  content: string;
}

export type SaveDocumentResult =
  | { success: true; surfaceId: string; revision: number }
  | { success: false; error: string; conflict?: DocumentRevisionConflict };

function readDocumentState(surfaceId: string): DocumentSnapshotSource | null {
  const row = rawGet<{
    revision: number;
    title: string;
    content: string;
    word_count: number;
  }>(
    "documents:readDocumentState",
    /*sql*/ `SELECT revision, title, content, word_count FROM documents WHERE surface_id = ?`,
    surfaceId,
  );
  return row
    ? {
        surfaceId,
        revision: row.revision,
        title: row.title,
        content: row.content,
        wordCount: row.word_count,
      }
    : null;
}

/**
 * Snapshot the state a user save is about to replace, when the save will land
 * and changes something and {@link shouldSnapshotBeforeUserSave} allows it.
 * Runs inside the save's transaction.
 */
function snapshotBeforeUserSave(params: {
  surfaceId: string;
  title: string;
  content: string;
  baseRevision?: number;
}): void {
  const current = readDocumentState(params.surfaceId);
  if (
    !current ||
    (params.baseRevision !== undefined &&
      current.revision !== params.baseRevision) ||
    (current.title === params.title && current.content === params.content)
  ) {
    return;
  }
  if (shouldSnapshotBeforeUserSave(params.surfaceId)) {
    recordDocumentSnapshot(current, "user");
  }
}

/**
 * Write a document's title and body, creating the row when it does not exist.
 *
 * Without `baseRevision` the write is unconditional. With it, an existing row
 * is only overwritten when its revision still equals `baseRevision`; otherwise
 * nothing is written and the result carries the row's current state. A row
 * that does not exist yet is created either way.
 */
function writeDocument(params: {
  surfaceId: string;
  conversationId: string;
  title: string;
  content: string;
  wordCount: number;
  baseRevision?: number;
}): { revision: number } | { conflict: DocumentRevisionConflict } {
  const now = Date.now();
  if (params.baseRevision === undefined) {
    const row = rawGet<{ revision: number }>(
      "documents:saveDocument",
      /*sql*/ `INSERT INTO documents (surface_id, conversation_id, title, content, word_count, created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(surface_id) DO UPDATE SET
         title = excluded.title,
         content = excluded.content,
         word_count = excluded.word_count,
         updated_at = excluded.updated_at,
         revision = documents.revision + 1
       RETURNING revision`,
      params.surfaceId,
      params.conversationId,
      params.title,
      params.content,
      params.wordCount,
      now,
      now,
    );
    return { revision: row!.revision };
  }

  const updated = rawGet<{ revision: number }>(
    "documents:saveDocument:conditional",
    /*sql*/ `UPDATE documents
     SET title = ?, content = ?, word_count = ?, updated_at = ?, revision = revision + 1
     WHERE surface_id = ? AND revision = ?
     RETURNING revision`,
    params.title,
    params.content,
    params.wordCount,
    now,
    params.surfaceId,
    params.baseRevision,
  );
  if (updated) {
    return updated;
  }
  const inserted = rawGet<{ revision: number }>(
    "documents:saveDocument:insertIfMissing",
    /*sql*/ `INSERT INTO documents (surface_id, conversation_id, title, content, word_count, created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)
     ON CONFLICT(surface_id) DO NOTHING
     RETURNING revision`,
    params.surfaceId,
    params.conversationId,
    params.title,
    params.content,
    params.wordCount,
    now,
    now,
  );
  if (inserted) {
    return inserted;
  }
  const current = readDocumentState(params.surfaceId);
  if (!current) {
    throw new Error("Document disappeared during a conditional save");
  }
  return {
    conflict: {
      revision: current.revision,
      title: current.title,
      content: current.content,
    },
  };
}

/**
 * Snapshot the state an assistant save is about to replace, when the save will
 * land and changes something. Assistant writes always snapshot — the interval
 * gate is a user-edit economy — and record as the assistant's edit. Runs
 * inside the save's transaction.
 */
function snapshotBeforeAssistantSave(params: {
  surfaceId: string;
  title: string;
  content: string;
  baseRevision?: number;
}): void {
  const current = readDocumentState(params.surfaceId);
  if (
    !current ||
    (params.baseRevision !== undefined &&
      current.revision !== params.baseRevision) ||
    (current.title === params.title && current.content === params.content)
  ) {
    return;
  }
  recordDocumentSnapshot(current, "assistant");
}

/**
 * Create a document, or overwrite one as a save from the editor (a user save,
 * the default) or from the document-editor skill's scripts (an assistant
 * save). An overwrite may first snapshot the replaced state into the
 * document's history: an assistant save always does, a user save when
 * {@link shouldSnapshotBeforeUserSave} allows it.
 */
export function saveDocument(params: {
  surfaceId: string;
  conversationId: string;
  title: string;
  content: string;
  wordCount: number;
  baseRevision?: number;
  author?: DocumentRevisionAuthor;
}): SaveDocumentResult {
  try {
    if (params.author === "assistant") {
      // An edit that changes nothing writes and snapshots nothing.
      const current = readDocumentState(params.surfaceId);
      if (
        current &&
        current.title === params.title &&
        current.content === params.content
      ) {
        return {
          success: true,
          surfaceId: params.surfaceId,
          revision: current.revision,
        };
      }
    }
    const written = getSqlite()
      .transaction(() => {
        if (params.author === "assistant") {
          snapshotBeforeAssistantSave(params);
        } else {
          snapshotBeforeUserSave(params);
        }
        return writeDocument(params);
      })
      .immediate();
    if ("conflict" in written) {
      log.info(
        {
          surfaceId: params.surfaceId,
          baseRevision: params.baseRevision,
          currentRevision: written.conflict.revision,
        },
        "Rejected document save against a stale revision",
      );
      return {
        success: false,
        error: "Document changed since the base revision",
        conflict: written.conflict,
      };
    }
    log.info(
      {
        surfaceId: params.surfaceId,
        title: params.title,
        revision: written.revision,
      },
      "Saved document",
    );

    // Best-effort: associate the document with the conversation.
    // Failures (e.g. migration not yet applied, table missing) must not
    // cause the save response to report failure: the document itself is
    // already persisted at this point.
    try {
      addDocumentConversation(params.surfaceId, params.conversationId);
    } catch (err) {
      log.warn(
        { err, surfaceId: params.surfaceId },
        "Failed to record document–conversation association",
      );
    }

    return {
      success: true,
      surfaceId: params.surfaceId,
      revision: written.revision,
    };
  } catch (error) {
    log.error({ err: error, surfaceId: params.surfaceId }, "Save error");
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}

/** Outcome of {@link restoreDocumentRevision}. */
export type RestoreDocumentRevisionResult =
  | { success: true; revision: number; title: string; content: string }
  | { success: false; notFound: "document" | "revision" };

/**
 * Put a snapshot's title and body back as a new revision of the document.
 * The current state is snapshotted first, so the restore is itself undoable.
 */
export function restoreDocumentRevision(
  surfaceId: string,
  revision: number,
): RestoreDocumentRevisionResult {
  return getSqlite()
    .transaction((): RestoreDocumentRevisionResult => {
      const current = readDocumentState(surfaceId);
      if (!current) {
        return { success: false, notFound: "document" };
      }
      const target = getDocumentRevision(surfaceId, revision);
      if (!target) {
        return { success: false, notFound: "revision" };
      }
      recordDocumentSnapshot(current, "user");
      const row = rawGet<{ revision: number }>(
        "documents:restoreDocumentRevision",
        /*sql*/ `UPDATE documents
         SET title = ?, content = ?, word_count = ?, updated_at = ?, revision = revision + 1
         WHERE surface_id = ?
         RETURNING revision`,
        target.title,
        target.content,
        target.wordCount,
        Date.now(),
        surfaceId,
      );
      log.info(
        { surfaceId, restoredRevision: revision, revision: row!.revision },
        "Restored document revision",
      );
      return {
        success: true,
        revision: row!.revision,
        title: target.title,
        content: target.content,
      };
    })
    .immediate();
}

export const DEFAULT_DOCUMENT_TITLE = "Untitled Document";

/**
 * Create a new document owned by `conversationId` under a freshly minted
 * surface ID. A missing or empty title falls back to `DEFAULT_DOCUMENT_TITLE`.
 */
export function createDocument(params: {
  conversationId: string;
  title?: string;
  content?: string;
}): SaveDocumentResult {
  const content = params.content ?? "";
  return saveDocument({
    surfaceId: `doc-${randomUUID()}`,
    conversationId: params.conversationId,
    title: params.title || DEFAULT_DOCUMENT_TITLE,
    content,
    wordCount: countWords(content),
  });
}
