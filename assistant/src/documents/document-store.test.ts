import assert from "node:assert/strict";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { resetDbForTesting } from "../__tests__/db-test-helpers.js";
import { createConversation } from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { ROUTES as DOCUMENT_ROUTES } from "../runtime/routes/documents-routes.js";
import { ConflictError } from "../runtime/routes/errors.js";
import type { RouteDefinition } from "../runtime/routes/types.js";
import {
  createDocument,
  DEFAULT_DOCUMENT_TITLE,
  getDocumentById,
  getDocumentsForConversation,
  listAllDocuments,
  saveDocument,
} from "./document-store.js";

await initializeDb();

const CONVERSATION_ID = "conv-doc-create";

async function create(body: Record<string, unknown>): Promise<unknown> {
  const route = DOCUMENT_ROUTES.find(
    (r: RouteDefinition) => r.operationId === "createDocument",
  )!;
  return await route.handler({ body });
}

beforeEach(() => {
  const db = getDb();
  db.run("DELETE FROM document_conversations");
  db.run("DELETE FROM documents");
  db.run("DELETE FROM conversations");
  createConversation({ id: CONVERSATION_ID });
});

afterAll(() => {
  resetDbForTesting();
});

describe("createDocument route", () => {
  test("creates an empty document under a new surface ID and returns it", async () => {
    const result = await create({
      conversationId: CONVERSATION_ID,
      title: "Trip plan",
    });

    expect(result).toMatchObject({
      success: true,
      conversationId: CONVERSATION_ID,
      title: "Trip plan",
      content: "",
      wordCount: 0,
    });
    const { surfaceId } = z
      .looseObject({ surfaceId: z.string() })
      .parse(result);
    expect(surfaceId).toMatch(/^doc-[0-9a-f-]{36}$/);
    expect(
      getDocumentsForConversation(CONVERSATION_ID).map((d) => d.surfaceId),
    ).toEqual([surfaceId]);
  });

  test("a missing or blank title falls back to the default", async () => {
    await expect(
      create({ conversationId: CONVERSATION_ID }),
    ).resolves.toMatchObject({ title: DEFAULT_DOCUMENT_TITLE });
    await expect(
      create({ conversationId: CONVERSATION_ID, title: "   " }),
    ).resolves.toMatchObject({ title: DEFAULT_DOCUMENT_TITLE });
  });

  test("each create mints a distinct document", async () => {
    const first = z
      .looseObject({ surfaceId: z.string() })
      .parse(await create({ conversationId: CONVERSATION_ID }));
    const second = z
      .looseObject({ surfaceId: z.string() })
      .parse(await create({ conversationId: CONVERSATION_ID }));

    expect(first.surfaceId).not.toBe(second.surfaceId);
    expect(getDocumentsForConversation(CONVERSATION_ID)).toHaveLength(2);
  });

  test("rejects a request without a conversation", async () => {
    await expect(create({})).rejects.toThrow(/conversationId is required/);
  });

  test("rejects a conversation that does not exist", async () => {
    await expect(create({ conversationId: "conv-missing" })).rejects.toThrow(
      /Conversation not found/,
    );
  });
});

/**
 * Every document write bumps `revision`, and `POST documents` with
 * `baseRevision` rejects a save made against a stale revision.
 */

function route(operationId: string): RouteDefinition {
  return DOCUMENT_ROUTES.find((r) => r.operationId === operationId)!;
}

async function post(body: Record<string, unknown>): Promise<unknown> {
  return await route("saveDocument").handler({ body });
}

function seed(content = "one"): string {
  const created = createDocument({
    conversationId: CONVERSATION_ID,
    title: "Doc",
    content,
  });
  if (!created.success) {
    throw new Error(created.error);
  }
  return created.surfaceId;
}

function revisionOf(surfaceId: string): number {
  return getDocumentById(surfaceId)!.revision;
}

function save(surfaceId: string, content: string, baseRevision?: number): void {
  const result = saveDocument({
    surfaceId,
    conversationId: CONVERSATION_ID,
    title: "Doc",
    content,
    wordCount: content.split(/\s+/).filter(Boolean).length,
    baseRevision,
  });
  if (!result.success) {
    throw new Error(result.error);
  }
}

describe("revision counter", () => {
  test("a new document starts at revision 1", () => {
    expect(revisionOf(seed())).toBe(1);
  });

  test("every write path bumps the revision by one", () => {
    const surfaceId = seed("alpha");

    save(surfaceId, "beta");
    expect(revisionOf(surfaceId)).toBe(2);

    save(surfaceId, "gamma");
    expect(revisionOf(surfaceId)).toBe(3);

    const restored = saveDocument({
      surfaceId,
      conversationId: CONVERSATION_ID,
      title: "Doc",
      content: "delta",
      wordCount: 1,
    });
    expect(restored).toMatchObject({ success: true, revision: 4 });
    expect(getDocumentById(surfaceId)?.content).toBe("delta");
  });

  test("list and read projections carry the revision", () => {
    const surfaceId = seed();
    save(surfaceId, "two");

    expect(getDocumentsForConversation(CONVERSATION_ID)[0]?.revision).toBe(2);
    expect(listAllDocuments()[0]?.revision).toBe(2);
  });
});

describe("conditional save", () => {
  test("writes when baseRevision matches", () => {
    const surfaceId = seed("alpha");

    const result = saveDocument({
      surfaceId,
      conversationId: CONVERSATION_ID,
      title: "Doc",
      content: "beta",
      wordCount: 1,
      baseRevision: 1,
    });

    expect(result).toEqual({ success: true, surfaceId, revision: 2 });
    expect(getDocumentById(surfaceId)?.content).toBe("beta");
  });

  test("rejects a stale baseRevision without writing", () => {
    const surfaceId = seed("alpha");
    save(surfaceId, "assistant edit");

    const result = saveDocument({
      surfaceId,
      conversationId: CONVERSATION_ID,
      title: "Stale title",
      content: "stale body",
      wordCount: 2,
      baseRevision: 1,
    });

    expect(result).toMatchObject({
      success: false,
      conflict: { revision: 2, title: "Doc", content: "assistant edit" },
    });
    expect(getDocumentById(surfaceId)).toMatchObject({
      title: "Doc",
      content: "assistant edit",
      revision: 2,
    });
  });

  test("creates a document that does not exist yet", () => {
    const result = saveDocument({
      surfaceId: "doc-new",
      conversationId: CONVERSATION_ID,
      title: "New",
      content: "body",
      wordCount: 1,
      baseRevision: 0,
    });

    expect(result).toEqual({
      success: true,
      surfaceId: "doc-new",
      revision: 1,
    });
  });
});

describe("POST documents", () => {
  test("without baseRevision the write is unconditional", async () => {
    const surfaceId = seed("alpha");
    save(surfaceId, "assistant edit");

    const result = await post({
      surfaceId,
      conversationId: CONVERSATION_ID,
      title: "Doc",
      content: "legacy client body",
      wordCount: 3,
    });

    expect(result).toEqual({ success: true, surfaceId, revision: 3 });
    expect(getDocumentById(surfaceId)?.content).toBe("legacy client body");
  });

  test("a null baseRevision is treated as omitted", async () => {
    const surfaceId = seed("alpha");
    save(surfaceId, "assistant edit");

    await expect(
      post({
        surfaceId,
        conversationId: CONVERSATION_ID,
        title: "Doc",
        content: "body",
        wordCount: 1,
        baseRevision: null,
      }),
    ).resolves.toMatchObject({ success: true, revision: 3 });
  });

  test("a matching baseRevision saves and returns the new revision", async () => {
    const surfaceId = seed("alpha");

    await expect(
      post({
        surfaceId,
        conversationId: CONVERSATION_ID,
        title: "Doc",
        content: "beta",
        wordCount: 1,
        baseRevision: 1,
      }),
    ).resolves.toEqual({ success: true, surfaceId, revision: 2 });
  });

  test("a stale baseRevision is a 409 carrying the current state", async () => {
    const surfaceId = seed("alpha");
    save(surfaceId, "assistant edit");

    const error = await post({
      surfaceId,
      conversationId: CONVERSATION_ID,
      title: "Doc",
      content: "stale",
      wordCount: 1,
      baseRevision: 1,
    }).catch((err: unknown) => err);

    assert(error instanceof ConflictError, "Expected ConflictError");
    expect(error.statusCode).toBe(409);
    expect(error.details).toEqual({
      revision: 2,
      title: "Doc",
      content: "assistant edit",
    });
    expect(getDocumentById(surfaceId)?.content).toBe("assistant edit");
  });

  test("rejects a malformed baseRevision", async () => {
    const surfaceId = seed();
    for (const baseRevision of [-1, 1.5, "1"]) {
      await expect(
        post({
          surfaceId,
          conversationId: CONVERSATION_ID,
          title: "Doc",
          content: "x",
          wordCount: 1,
          baseRevision,
        }),
      ).rejects.toThrow(/baseRevision must be a non-negative integer/);
    }
  });

  test("GET documents/:id includes the revision", async () => {
    const surfaceId = seed();
    expect(
      await route("getDocument").handler({ pathParams: { id: surfaceId } }),
    ).toMatchObject({ surfaceId, revision: 1 });
  });

  test("list items include the revision", async () => {
    const surfaceId = seed();
    const result = z
      .looseObject({
        documents: z.array(
          z.looseObject({ surfaceId: z.string(), revision: z.number() }),
        ),
      })
      .parse(await route("listDocuments").handler({}));
    expect(result.documents).toEqual([
      expect.objectContaining({ surfaceId, revision: 1 }),
    ]);
  });
});
