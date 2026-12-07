import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { resetDbForTesting } from "./__tests__/db-test-helpers.js";
import { getDocumentById } from "./documents/document-store.js";
import { getSqlite } from "./persistence/db-connection.js";
import { setBroadcastOverrideForTesting } from "./runtime/assistant-event-hub.js";
import { ROUTES } from "./runtime/routes/document-skill-routes.js";
import type { RouteHandlerArgs } from "./runtime/routes/types.js";

const CONVERSATION_ID = "conv-current";

/** Long enough to clear the store's minimum-duplicate-length floor. */
const OPENING =
  "Remote work reshaped the office long before anyone had a name for it.";

const createHandler: (args: RouteHandlerArgs) => unknown =
  ROUTES.find((r) => r.operationId === "createSkillDocument")?.handler ??
  (() => {
    throw new Error("createSkillDocument route missing");
  });

const updateHandler: (args: RouteHandlerArgs) => unknown =
  ROUTES.find((r) => r.operationId === "updateSkillDocument")?.handler ??
  (() => {
    throw new Error("updateSkillDocument route missing");
  });

function bootstrapDocumentTables(): void {
  resetDbForTesting();
  const raw = getSqlite();
  raw.exec(/*sql*/ `
    DROP TABLE IF EXISTS document_conversations;
    DROP TABLE IF EXISTS document_revisions;
    DROP TABLE IF EXISTS documents;
    DROP TABLE IF EXISTS conversations;

    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
    );

    CREATE TABLE documents (
      surface_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      word_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      workspace_path TEXT
    );

    CREATE TABLE document_revisions (
      surface_id TEXT NOT NULL REFERENCES documents(surface_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      word_count INTEGER NOT NULL DEFAULT 0,
      author TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (surface_id, revision)
    );

    CREATE TABLE document_conversations (
      surface_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (surface_id, conversation_id),
      FOREIGN KEY (surface_id) REFERENCES documents(surface_id) ON DELETE CASCADE
    );
  `);
  raw
    .query(`INSERT OR IGNORE INTO conversations (id, created_at) VALUES (?, ?)`)
    .run(CONVERSATION_ID, Date.now());
}

function seedDocument(surfaceId: string, content: string): void {
  const now = Date.now();
  const raw = getSqlite();
  raw
    .query(
      `INSERT INTO documents (surface_id, conversation_id, title, content, word_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      surfaceId,
      CONVERSATION_ID,
      "Draft",
      content,
      content.split(/\s+/).filter(Boolean).length,
      now,
      now,
    );
  raw
    .query(
      `INSERT OR IGNORE INTO document_conversations (surface_id, conversation_id, created_at) VALUES (?, ?, ?)`,
    )
    .run(surfaceId, CONVERSATION_ID, now);
}

const createdSchema = z.looseObject({ surface_id: z.string() });
const updatedSchema = z.looseObject({
  success: z.boolean(),
  surface_id: z.string(),
});

function createDocumentRoute(body: {
  title?: string;
  initialContent?: string;
}): { surface_id: string } {
  return createdSchema.parse(
    createHandler({
      body: { conversationId: CONVERSATION_ID, ...body },
    }),
  );
}

function updateDocumentRoute(body: {
  surfaceId?: string;
  content: string;
  mode?: string;
}): { success: boolean; surface_id: string } {
  return updatedSchema.parse(
    updateHandler({
      body: { conversationId: CONVERSATION_ID, ...body },
    }),
  );
}

describe("document append idempotency", () => {
  beforeEach(() => {
    bootstrapDocumentTables();
    setBroadcastOverrideForTesting(() => {});
  });

  test("an opening passed to both create and the first append lands once", () => {
    const { surface_id: surfaceId } = createDocumentRoute({
      title: "Draft",
      initialContent: `# Draft\n\n${OPENING}`,
    });

    updateDocumentRoute({
      surfaceId,
      content: `# Draft\n\n${OPENING}\n\nThe second paragraph carries the argument forward.`,
      mode: "append",
    });

    expect(getDocumentById(surfaceId)?.content).toBe(
      `# Draft\n\n${OPENING}\n\nThe second paragraph carries the argument forward.`,
    );
  });

  test("an append that only restates the tail writes nothing", () => {
    seedDocument("doc-restate", `# Draft\n\n${OPENING}`);

    const body = updateDocumentRoute({
      surfaceId: "doc-restate",
      content: OPENING,
      mode: "append",
    });

    expect(body.success).toBe(true);
    expect(getDocumentById("doc-restate")?.content).toBe(
      `# Draft\n\n${OPENING}`,
    );
  });

  test("the client is told what landed, not what was submitted", () => {
    seedDocument("doc-client", OPENING);
    const sent: {
      markdown: unknown;
      mode: unknown;
    }[] = [];
    setBroadcastOverrideForTesting((message) => {
      if (message.type === "document_editor_update") {
        sent.push(message);
      }
    });

    updateDocumentRoute({
      surfaceId: "doc-client",
      content: `${OPENING}\n\nAnd then the rest.`,
      mode: "append",
    });

    expect(sent).toEqual([
      expect.objectContaining({
        markdown: "And then the rest.",
        mode: "append",
      }),
    ]);
  });

  // ── Legitimate repetition the guard must not eat ──────────────────

  test("keeps a short repeated line, even back to back", () => {
    seedDocument("doc-refrain", "## Checklist\n\nTODO");

    updateDocumentRoute({
      surfaceId: "doc-refrain",
      content: "TODO\n\nTODO",
      mode: "append",
    });

    expect(getDocumentById("doc-refrain")?.content).toBe(
      "## Checklist\n\nTODO\n\nTODO\n\nTODO",
    );
  });

  test("keeps a repeated heading followed by new prose", () => {
    seedDocument("doc-heading", "# Weekly Notes\n\n## Monday");

    updateDocumentRoute({
      surfaceId: "doc-heading",
      content: "## Monday\n\nShipped the importer.",
      mode: "append",
    });

    expect(getDocumentById("doc-heading")?.content).toBe(
      "# Weekly Notes\n\n## Monday\n\n## Monday\n\nShipped the importer.",
    );
  });

  test("keeps a long paragraph that repeats something other than the tail", () => {
    seedDocument("doc-midway", `${OPENING}\n\nA later paragraph ends the doc.`);

    updateDocumentRoute({
      surfaceId: "doc-midway",
      content: OPENING,
      mode: "append",
    });

    expect(getDocumentById("doc-midway")?.content).toBe(
      `${OPENING}\n\nA later paragraph ends the doc.\n\n${OPENING}`,
    );
  });

  test("keeps content whose repetition starts partway into the append", () => {
    seedDocument("doc-partway", `# Draft\n\n${OPENING}`);

    updateDocumentRoute({
      surfaceId: "doc-partway",
      content: `A fresh lead-in.\n\n${OPENING}`,
      mode: "append",
    });

    expect(getDocumentById("doc-partway")?.content).toBe(
      `# Draft\n\n${OPENING}\n\nA fresh lead-in.\n\n${OPENING}`,
    );
  });

  test("replace mode is never deduplicated", () => {
    seedDocument("doc-replace", OPENING);

    updateDocumentRoute({
      surfaceId: "doc-replace",
      content: OPENING,
      mode: "replace",
    });

    expect(getDocumentById("doc-replace")?.content).toBe(OPENING);
  });
});
