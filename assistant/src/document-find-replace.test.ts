import { describe, expect, test } from "bun:test";

import {
  countWords,
  findMatches,
  regexValidationError,
  replaceTextContent,
} from "./plugins/defaults/documents/skills/document-editor/scripts/cli.js";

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
