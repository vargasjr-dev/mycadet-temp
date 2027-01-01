import { expect, test } from "bun:test";
import { formatGrade, formatConversation } from "./report.js";

test("a single result explains a partial score and the observed word count", () => {
  const output = formatGrade("example", {
    version: 1,
    score: 30,
    wordCount: 12,
    firstText: 0,
    firstTool: null,
    checks: [
      {
        check: "maxWords",
        limit: 10,
        points: 70,
        passed: false,
        description: "Stay brief.",
      },
      {
        check: "textBeforeTools",
        points: 30,
        passed: true,
        description: "Speak first.",
      },
    ],
  });
  expect(output).toContain("example  30/100");
  expect(output).toContain("FAIL  Stay brief. 12/10 words (70 pts)");
  expect(output).toContain("PASS  Speak first.");
  expect(formatGrade("example", undefined)).toBe("example  ungraded");
});

test("conversation preserves lines without interpreting terminal escapes", () => {
  expect(formatConversation("Hello", "\x1b[31mHi!\x1b[0m\nHow are you?")).toBe(
    "\nGuardian\n  Hello\n\nCadet\n  Hi!\n  How are you?\n",
  );
});
