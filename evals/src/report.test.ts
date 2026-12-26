import { expect, test } from "bun:test";
import { formatGrade } from "./report.js";

test("a single result explains a required failure and the observed word count", () => {
  const output = formatGrade("example", {
    version: 1,
    score: 0,
    wordCount: 12,
    firstText: 0,
    firstTool: null,
    checks: [
      {
        check: "maxWords",
        limit: 10,
        points: 70,
        required: true,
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
  expect(output).toContain("example  0/100");
  expect(output).toContain("FAIL  Stay brief. 12/10 words (70 pts, required)");
  expect(output).toContain("PASS  Speak first.");
  expect(output).toContain("required check failed");
  expect(formatGrade("example", undefined)).toBe("example  ungraded");
});
