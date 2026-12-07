import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { resetDbForTesting } from "./__tests__/db-test-helpers.js";
import { getDocumentById } from "./documents/document-store.js";
import { getSqlite } from "./persistence/db-connection.js";
import { setBroadcastOverrideForTesting } from "./runtime/assistant-event-hub.js";
import { ROUTES } from "./runtime/routes/document-skill-routes.js";
import type { RouteHandlerArgs } from "./runtime/routes/types.js";

const findHandler: (args: RouteHandlerArgs) => unknown =
  ROUTES.find((r) => r.operationId === "findInSkillDocument")?.handler ??
  (() => {
    throw new Error("findInSkillDocument route missing");
  });

const replaceHandler: (args: RouteHandlerArgs) => unknown =
  ROUTES.find((r) => r.operationId === "replaceInSkillDocument")?.handler ??
  (() => {
    throw new Error("replaceInSkillDocument route missing");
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
}

function seedDocument(params: {
  surfaceId: string;
  conversationId: string;
  title: string;
  content: string;
  updatedAt: number;
}): void {
  const raw = getSqlite();
  raw
    .query(`INSERT OR IGNORE INTO conversations (id, created_at) VALUES (?, ?)`)
    .run(params.conversationId, params.updatedAt);
  raw
    .query(
      `INSERT INTO documents (surface_id, conversation_id, title, content, word_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      params.surfaceId,
      params.conversationId,
      params.title,
      params.content,
      params.content.split(/\s+/).filter(Boolean).length,
      params.updatedAt,
      params.updatedAt,
    );
  raw
    .query(
      `INSERT OR IGNORE INTO document_conversations (surface_id, conversation_id, created_at) VALUES (?, ?, ?)`,
    )
    .run(params.surfaceId, params.conversationId, params.updatedAt);
}

interface FindBody {
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
}

const findResultSchema = z.looseObject({
  success: z.boolean(),
  total_matches: z.number(),
  matches: z.array(
    z.looseObject({
      line_number: z.number(),
      line_content: z.string(),
      match_start: z.number(),
      match_end: z.number(),
      match_text: z.string(),
    }),
  ),
});

function findDocumentRoute(surfaceId: string, body: FindBody) {
  return findResultSchema.parse(
    findHandler({
      pathParams: { id: surfaceId },
      body: { conversationId: "conv-current", ...body },
    }),
  );
}

interface ReplaceBody {
  find: string;
  replace?: string;
  regex?: boolean;
  caseSensitive?: boolean;
  maxReplacements?: number;
}

const replaceResultSchema = z.looseObject({
  success: z.boolean(),
  replacements_made: z.number(),
  content_changed: z.boolean(),
});

function replaceDocumentRoute(surfaceId: string, body: ReplaceBody) {
  return replaceResultSchema.parse(
    replaceHandler({
      pathParams: { id: surfaceId },
      body: { conversationId: "conv-current", ...body },
    }),
  );
}

// ---------------------------------------------------------------------------
// document_find tests
// ---------------------------------------------------------------------------

const MULTILINE_CONTENT = [
  "Hello World",
  "This is line two with some numbers 42 and 100",
  "hello again on line three",
  "HELLO UPPERCASE LINE FOUR",
  "Final line with special chars: foo-bar_baz",
].join("\n");

describe("findInSkillDocument", () => {
  beforeEach(() => {
    bootstrapDocumentTables();
    setBroadcastOverrideForTesting(() => {});
    seedDocument({
      surfaceId: "doc-find-test",
      conversationId: "conv-current",
      title: "Find Test Doc",
      content: MULTILINE_CONTENT,
      updatedAt: 1000,
    });
    seedDocument({
      surfaceId: "doc-other-conv",
      conversationId: "conv-other",
      title: "Other Conv Doc",
      content: "secret content here",
      updatedAt: 2000,
    });
  });

  test("literal search finds exact matches with correct line numbers", () => {
    const body = findDocumentRoute("doc-find-test", { query: "Hello" });

    expect(body.success).toBe(true);
    expect(body.total_matches).toBe(3);
    expect(body.matches[0].line_number).toBe(1);
    expect(body.matches[0].match_text).toBe("Hello");
    expect(body.matches[1].line_number).toBe(3);
    expect(body.matches[1].match_text).toBe("hello");
    expect(body.matches[2].line_number).toBe(4);
    expect(body.matches[2].match_text).toBe("HELLO");
  });

  test("case-insensitive search (default) matches regardless of case", () => {
    const body = findDocumentRoute("doc-find-test", { query: "hello" });

    expect(body.success).toBe(true);
    expect(body.total_matches).toBe(3);
    const lineNumbers = body.matches.map((m) => m.line_number);
    expect(lineNumbers).toEqual([1, 3, 4]);
  });

  test("case-sensitive search only matches exact case", () => {
    const body = findDocumentRoute("doc-find-test", {
      query: "Hello",
      caseSensitive: true,
    });

    expect(body.success).toBe(true);
    expect(body.total_matches).toBe(1);
    expect(body.matches[0].line_number).toBe(1);
    expect(body.matches[0].match_text).toBe("Hello");
  });

  test("regex search works", () => {
    const body = findDocumentRoute("doc-find-test", {
      query: "\\d+",
      regex: true,
    });

    expect(body.success).toBe(true);
    expect(body.total_matches).toBe(2);
    expect(body.matches[0].match_text).toBe("42");
    expect(body.matches[0].line_number).toBe(2);
    expect(body.matches[1].match_text).toBe("100");
    expect(body.matches[1].line_number).toBe(2);
  });

  test("invalid regex fails with a clean error", () => {
    expect(() =>
      findDocumentRoute("doc-find-test", { query: "[invalid", regex: true }),
    ).toThrow(/Invalid regex/);
  });

  test("no matches returns success with empty array", () => {
    const body = findDocumentRoute("doc-find-test", {
      query: "nonexistent-text-xyz",
    });

    expect(body.success).toBe(true);
    expect(body.total_matches).toBe(0);
    expect(body.matches).toEqual([]);
  });

  test("a contained principal cannot search documents outside its conversation", () => {
    expect(() =>
      findHandler({
        pathParams: { id: "doc-other-conv" },
        body: { conversationId: "conv-current", query: "secret" },
        headers: {},
      }),
    ).toThrow(/Document not found/);
  });

  test("a local principal searches across conversations", () => {
    const result = findHandler({
      pathParams: { id: "doc-other-conv" },
      body: { conversationId: "conv-current", query: "secret" },
      headers: { "x-cadet-principal-type": "local" },
    });
    const body = findResultSchema.parse(result);
    expect(body.success).toBe(true);
    expect(body.total_matches).toBe(1);
  });

  test("results are capped at 50 matches", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `match line ${i}`);
    seedDocument({
      surfaceId: "doc-many-matches",
      conversationId: "conv-current",
      title: "Many Matches",
      content: lines.join("\n"),
      updatedAt: 3000,
    });

    const body = findDocumentRoute("doc-many-matches", { query: "match" });

    expect(body.success).toBe(true);
    expect(body.total_matches).toBe(100);
    expect(body.matches.length).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// replaceInSkillDocument tests
// ---------------------------------------------------------------------------

describe("replaceInSkillDocument", () => {
  beforeEach(() => {
    bootstrapDocumentTables();
    setBroadcastOverrideForTesting(() => {});
    seedDocument({
      surfaceId: "doc-replace",
      conversationId: "conv-current",
      title: "Replace Test",
      content: "foo bar foo baz foo",
      updatedAt: 1000,
    });
    seedDocument({
      surfaceId: "doc-other",
      conversationId: "conv-other",
      title: "Other Doc",
      content: "other content",
      updatedAt: 2000,
    });
  });

  test("literal replace replaces all occurrences", () => {
    const body = replaceDocumentRoute("doc-replace", {
      find: "foo",
      replace: "qux",
    });
    expect(body.success).toBe(true);
    expect(body.replacements_made).toBe(3);
    expect(body.content_changed).toBe(true);
    expect(getDocumentById("doc-replace")?.content).toBe("qux bar qux baz qux");
  });

  test("case-insensitive literal replace (default)", () => {
    seedDocument({
      surfaceId: "doc-case",
      conversationId: "conv-current",
      title: "Case Test",
      content: "Foo FOO foo",
      updatedAt: 3000,
    });
    const body = replaceDocumentRoute("doc-case", {
      find: "foo",
      replace: "x",
    });
    expect(body.success).toBe(true);
    expect(body.replacements_made).toBe(3);
    expect(getDocumentById("doc-case")?.content).toBe("x x x");
  });

  test("case-sensitive literal replace", () => {
    seedDocument({
      surfaceId: "doc-case-sensitive",
      conversationId: "conv-current",
      title: "Case Sensitive Test",
      content: "Foo FOO foo",
      updatedAt: 3000,
    });
    const body = replaceDocumentRoute("doc-case-sensitive", {
      find: "foo",
      replace: "x",
      caseSensitive: true,
    });
    expect(body.success).toBe(true);
    expect(body.replacements_made).toBe(1);
    expect(getDocumentById("doc-case-sensitive")?.content).toBe("Foo FOO x");
  });

  test("regex replace with backreferences", () => {
    seedDocument({
      surfaceId: "doc-regex",
      conversationId: "conv-current",
      title: "Regex Test",
      content: "user1@example user2@test",
      updatedAt: 3000,
    });
    const body = replaceDocumentRoute("doc-regex", {
      find: "(\\w+)@(\\w+)",
      replace: "$2/$1",
      regex: true,
      caseSensitive: true,
    });
    expect(body.success).toBe(true);
    expect(body.replacements_made).toBe(2);
    expect(getDocumentById("doc-regex")?.content).toBe(
      "example/user1 test/user2",
    );
  });

  test("invalid regex fails with a clean error", () => {
    expect(() =>
      replaceDocumentRoute("doc-replace", {
        find: "[invalid",
        replace: "x",
        regex: true,
      }),
    ).toThrow(/Invalid regex/);
  });

  test("max_replacements limits substitutions", () => {
    const body = replaceDocumentRoute("doc-replace", {
      find: "foo",
      replace: "qux",
      maxReplacements: 1,
    });
    expect(body.success).toBe(true);
    expect(body.replacements_made).toBe(1);
    expect(body.content_changed).toBe(true);
    expect(getDocumentById("doc-replace")?.content).toBe("qux bar foo baz foo");
  });

  test("max_replacements with regex backreferences replaces correctly", () => {
    seedDocument({
      surfaceId: "doc-regex-limit",
      conversationId: "conv-current",
      title: "Regex Limit Test",
      content: "a@b c@d e@f",
      updatedAt: 3000,
    });
    const body = replaceDocumentRoute("doc-regex-limit", {
      find: "(\\w+)@(\\w+)",
      replace: "$2/$1",
      regex: true,
      caseSensitive: true,
      maxReplacements: 2,
    });
    expect(body.success).toBe(true);
    expect(body.replacements_made).toBe(2);
    expect(body.content_changed).toBe(true);
    expect(getDocumentById("doc-regex-limit")?.content).toBe("b/a d/c e@f");
  });

  test("no matches returns success with zero replacements", () => {
    const body = replaceDocumentRoute("doc-replace", {
      find: "nonexistent",
      replace: "x",
    });
    expect(body.success).toBe(true);
    expect(body.replacements_made).toBe(0);
    expect(body.content_changed).toBe(false);
    expect(getDocumentById("doc-replace")?.content).toBe("foo bar foo baz foo");
  });

  test("word_count is recalculated after replacement", () => {
    const before = getDocumentById("doc-replace");
    expect(before?.wordCount).toBe(5);

    replaceDocumentRoute("doc-replace", { find: "foo", replace: "one two" });
    const after = getDocumentById("doc-replace");
    expect(after?.wordCount).toBe(8);
  });

  test("a contained principal cannot replace in another conversation's document", () => {
    expect(() =>
      replaceHandler({
        pathParams: { id: "doc-other" },
        body: { conversationId: "conv-current", find: "other", replace: "x" },
        headers: {},
      }),
    ).toThrow(/Document not found/);
    expect(getDocumentById("doc-other")?.content).toBe("other content");
  });

  test("the client is told the content that landed", () => {
    const messages: {
      type: string;
      surfaceId: string;
      markdown: string;
      mode: string;
    }[] = [];
    setBroadcastOverrideForTesting((message) => {
      const captured = z
        .looseObject({
          type: z.string(),
          surfaceId: z.string(),
          markdown: z.string(),
          mode: z.string(),
        })
        .safeParse(message);
      if (captured.success) {
        messages.push(captured.data);
      }
    });

    replaceDocumentRoute("doc-replace", { find: "foo", replace: "qux" });
    expect(messages).toHaveLength(1);
    expect(messages[0].type).toBe("document_editor_update");
    expect(messages[0].surfaceId).toBe("doc-replace");
    expect(messages[0].mode).toBe("replace");
    expect(messages[0].markdown).toBe("qux bar qux baz qux");
  });
});
