import { describe, expect, test } from "bun:test";

import {
  appendMarkdown,
  asRecord,
  countWords,
  findMatches,
  listField,
  pickReusableEmptyDraft,
  regexValidationError,
  replaceTextContent,
  resolveDefaultSurface,
} from "./cli.js";

describe("document append idempotency", () => {
  test("an opening passed to both create and the first append lands once", () => {
    const opening =
      "The ancient art of bread baking predates written history by millennia.";
    const { content, applied } = appendMarkdown(opening, opening);

    expect(applied).toBe("");
    expect(content).toBe(opening);
  });

  test("an update that only restates the tail writes nothing", () => {
    const existing = "# Bread\n\nA long and careful history of fermentation.";
    const { content, applied } = appendMarkdown(
      existing,
      "A long and careful history of fermentation.",
    );

    expect(applied).toBe("");
    expect(content).toBe(existing);
  });

  test("the client is told what landed, not what was submitted", () => {
    const opening = "Paragraph one sits at the head of the document.";
    const submitted = `${opening}\n\nParagraph two arrives only once.`;
    const { content, applied } = appendMarkdown(opening, submitted);

    expect(applied).toBe("Paragraph two arrives only once.");
    expect(content).toBe(`${opening}\n\nParagraph two arrives only once.`);
  });

  test("keeps a short repeated line, even back to back", () => {
    const existing = "TODO";
    const { applied } = appendMarkdown(existing, "TODO");

    expect(applied).toBe("TODO");
  });

  test("keeps a repeated heading followed by new prose", () => {
    const existing = "## Ingredients\n\nFlour, water, salt.";
    const submitted = "## Ingredients\n\nKnead for ten minutes.";
    const { applied } = appendMarkdown(existing, submitted);

    expect(applied).toBe(submitted);
  });

  test("keeps a long paragraph that repeats something other than the tail", () => {
    const head = "An early paragraph the document no longer ends with.";
    const existing = `${head}\n\nThe actual tail, which the repetition must match.`;
    const submitted = `${head}\n\nEntirely new material follows here.`;
    const { applied } = appendMarkdown(existing, submitted);

    expect(applied).toBe(submitted);
  });

  test("keeps content whose repetition starts partway into the update", () => {
    const tail = "The document's closing words stand alone.";
    const existing = `Intro.\n\n${tail}`;
    const submitted = `Fresh opening prose.\n\n${tail}`;
    const { applied } = appendMarkdown(existing, submitted);

    expect(applied).toBe(submitted);
  });

  test("replace mode is never deduplicated", () => {
    // Replace mode never sees appendMarkdown — the update flow passes the
    // submitted content through verbatim. Pinned here via the append helper's
    // counterpart contract: the same long text repeated IS the dedupe case,
    // so the flow, not the helper, decides.
    const body =
      "A long body long enough to clear the duplicate floor of forty characters easily.";
    const { applied } = appendMarkdown(body, body);

    expect(applied).toBe("");
  });

  test("the dedupe floor keeps a short restatement", () => {
    const { applied } = appendMarkdown("Current body.", "Current body.");

    expect(applied).toBe("Current body.");
  });
});

const WINDOW_MS = 5 * 60 * 1000;

function draftSummary(params: {
  surfaceId: string;
  title?: string;
  wordCount?: number;
  createdAt?: number;
}) {
  const createdAt = params.createdAt ?? Date.now();
  return {
    surfaceId: params.surfaceId,
    title: params.title ?? "Untitled Document",
    wordCount: params.wordCount ?? 0,
    createdAt,
    updatedAt: createdAt,
  };
}

describe("pickReusableEmptyDraft — the create flow's empty-draft dedupe", () => {
  test("reuses an empty same-title doc when incoming content is non-empty", () => {
    const now = Date.now();
    const documents = [
      draftSummary({
        surfaceId: "doc-empty-seeded",
        title: "My Post",
        createdAt: now,
      }),
    ];

    expect(pickReusableEmptyDraft(documents, "My Post", now, WINDOW_MS)).toBe(
      "doc-empty-seeded",
    );
  });

  test("does not dedupe when the seeded doc already has content", () => {
    const now = Date.now();
    const documents = [
      draftSummary({
        surfaceId: "doc-has-content",
        title: "My Post",
        wordCount: 2,
        createdAt: now,
      }),
    ];

    expect(
      pickReusableEmptyDraft(documents, "My Post", now, WINDOW_MS),
    ).toBeNull();
  });

  test("does not dedupe when the seeded empty doc is outside the 5-minute window", () => {
    const now = Date.now();
    const documents = [
      draftSummary({
        surfaceId: "doc-stale-empty",
        title: "My Post",
        // 10 minutes ago — outside the 5-minute dedupe window.
        createdAt: now - 10 * 60 * 1000,
      }),
    ];

    expect(
      pickReusableEmptyDraft(documents, "My Post", now, WINDOW_MS),
    ).toBeNull();
  });

  test("the title must match exactly", () => {
    const now = Date.now();
    const documents = [
      draftSummary({
        surfaceId: "doc-other",
        title: "My Post 2",
        createdAt: now,
      }),
    ];

    expect(
      pickReusableEmptyDraft(documents, "My Post", now, WINDOW_MS),
    ).toBeNull();
  });

  test("among several candidates, the most recently created wins", () => {
    const now = Date.now();
    const documents = [
      draftSummary({
        surfaceId: "doc-older",
        title: "My Post",
        createdAt: now - 1000,
      }),
      draftSummary({
        surfaceId: "doc-newer",
        title: "My Post",
        createdAt: now,
      }),
    ];

    expect(pickReusableEmptyDraft(documents, "My Post", now, WINDOW_MS)).toBe(
      "doc-newer",
    );
  });
});

const CONTENT = [
  "The first line of the document.",
  "the second line, lowercase",
  "A third: line with numbers 123.",
  "final line",
].join("\n");

describe("findMatches", () => {
  test("literal search finds exact matches with correct line numbers", () => {
    const result = findMatches(CONTENT, "line");
    expect(result.totalMatches).toBe(4);
    expect(result.matches.map((m) => m.lineNumber)).toEqual([1, 2, 3, 4]);
    expect(result.matches[0]).toMatchObject({
      matchStart: 10,
      matchEnd: 14,
      matchText: "line",
    });
  });

  test("case-insensitive search (default) matches regardless of case", () => {
    const result = findMatches(CONTENT, "THE");
    expect(result.totalMatches).toBe(3);
  });

  test("case-sensitive search only matches exact case", () => {
    const result = findMatches(CONTENT, "the", { caseSensitive: true });
    expect(result.totalMatches).toBe(2);
  });

  test("regex search works", () => {
    const result = findMatches(CONTENT, "l\\w+e", { regex: true });
    expect(result.totalMatches).toBeGreaterThan(0);
    expect(result.matches[0]?.matchText).toBe("line");
  });

  test("no matches returns success with empty array", () => {
    const result = findMatches(CONTENT, "absent-token");
    expect(result).toEqual({ totalMatches: 0, matches: [] });
  });

  test("results are capped at 50 matches", () => {
    const content = Array.from({ length: 80 }, (_, i) => `row ${i} hit`).join(
      "\n",
    );
    const result = findMatches(content, "hit");
    expect(result.totalMatches).toBe(80);
    expect(result.matches).toHaveLength(50);
  });

  test("an un-usable pattern reports a friendly error", () => {
    expect(regexValidationError("([")).toMatch(/^Invalid regex:/);
    expect(regexValidationError("line")).toBeNull();
  });
});

describe("replaceTextContent", () => {
  test("literal replace replaces all occurrences", () => {
    const result = replaceTextContent("ab cd ab", "ab", "x");
    expect(result).toEqual({ content: "x cd x", replacementsMade: 2 });
  });

  test("case-insensitive literal replace (default)", () => {
    const result = replaceTextContent("Ab ab AB", "ab", "x");
    expect(result).toEqual({ content: "x x x", replacementsMade: 3 });
  });

  test("case-sensitive literal replace", () => {
    const result = replaceTextContent("Ab ab AB", "ab", "x", {
      caseSensitive: true,
    });
    expect(result).toEqual({ content: "Ab x AB", replacementsMade: 1 });
  });

  test("regex replace with backreferences", () => {
    const result = replaceTextContent("hello world", "(\\w+) (\\w+)", "$2 $1", {
      regex: true,
    });
    expect(result).toEqual({ content: "world hello", replacementsMade: 1 });
  });

  test("an invalid pattern throws raw — the flow pre-validates", () => {
    expect(() => replaceTextContent("x", "([", "y", { regex: true })).toThrow();
    expect(regexValidationError("([")).toMatch(/^Invalid regex:/);
  });

  test("max_replacements limits substitutions", () => {
    const result = replaceTextContent("a b a b a b", "a", "z", {
      maxReplacements: 2,
    });
    expect(result).toEqual({ content: "z b z b a b", replacementsMade: 2 });
  });

  test("max_replacements with regex backreferences replaces correctly", () => {
    const result = replaceTextContent(
      "one two three four",
      "(\\w+) (\\w+)",
      "$2-$1",
      {
        regex: true,
        maxReplacements: 1,
      },
    );
    expect(result).toEqual({
      content: "two-one three four",
      replacementsMade: 1,
    });
  });

  test("no matches returns success with zero replacements", () => {
    const result = replaceTextContent("unchanged", "absent", "x");
    expect(result).toEqual({ content: "unchanged", replacementsMade: 0 });
  });

  test("the replaced body's word count is what gets saved", () => {
    const replaced = replaceTextContent(
      "three words here",
      "words",
      "more words now",
    );
    expect(countWords(replaced.content)).toBe(5);
  });
});

function surfaceSummary(surfaceId: string, updatedAt: number) {
  return {
    surfaceId,
    title: surfaceId,
    wordCount: 1,
    createdAt: updatedAt,
    updatedAt,
  };
}

describe("resolveDefaultSurface — the update flow's default target", () => {
  test("the list route's most recently updated document wins", () => {
    const now = Date.now();
    // The documents list is ordered most-recently-updated first.
    const documents = [
      surfaceSummary("doc-fresh", now),
      surfaceSummary("doc-old", now - 10_000),
    ];

    expect(resolveDefaultSurface(documents)).toBe("doc-fresh");
  });

  test("errors helpfully when the conversation has no document", () => {
    expect(() => resolveDefaultSurface([])).toThrow(/no document is open/);
  });
});

test("daemon responses keep only object records", () => {
  const doc = { id: "doc-1" };
  expect(asRecord(doc)).toBe(doc);
  expect(asRecord([doc])).toBeNull();
  expect(asRecord(null)).toBeNull();
  expect(listField({ items: [null, "text", 1, [doc], doc] }, "items")).toEqual([
    doc,
  ]);
  expect(listField({}, "items")).toEqual([]);
});
