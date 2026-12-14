import { describe, expect, test } from "bun:test";

import { formatEditDiff, formatWriteSummary } from "./format-diff.js";
describe("formatEditDiff", () => {
  test("shows removed and added lines", () => {
    const result = formatEditDiff("old line", "new line");
    expect(result).toContain("- old line");
    expect(result).toContain("+ new line");
  });

  test("handles multi-line changes", () => {
    const result = formatEditDiff("a\nb\nc", "x\ny\nz");
    expect(result).toContain("- a");
    expect(result).toContain("- b");
    expect(result).toContain("- c");
    expect(result).toContain("+ x");
    expect(result).toContain("+ y");
    expect(result).toContain("+ z");
  });

  test("handles empty old string (pure addition)", () => {
    const result = formatEditDiff("", "added");
    expect(result).not.toContain("- ");
    expect(result).toContain("+ added");
  });

  test("handles empty new string (pure deletion)", () => {
    const result = formatEditDiff("removed", "");
    expect(result).toContain("- removed");
    expect(result).not.toContain("+ ");
  });

  test("shows all diff lines without truncation", () => {
    const longOld = Array.from({ length: 12 }, (_, i) => `old-line-${i}`).join(
      "\n",
    );
    const result = formatEditDiff(longOld, "short");
    expect(result).not.toContain("more lines");
    expect(result).toContain("old-line-11");
    expect(result).toContain("+ short");
  });
});

// ===========================================================================
// formatWriteSummary
// ===========================================================================

describe("formatWriteSummary", () => {
  test("new file summary includes line count", () => {
    const result = formatWriteSummary("", "line1\nline2\nline3", true);
    expect(result).toContain("new file");
    expect(result).toContain("3 lines");
  });

  test("new file with single line uses singular", () => {
    const result = formatWriteSummary("", "single", true);
    expect(result).toContain("1 line");
    expect(result).not.toContain("1 lines");
  });

  test("overwrite summary shows line count change", () => {
    const result = formatWriteSummary("a\nb", "x\ny\nz", false);
    expect(result).toContain("2");
    expect(result).toContain("3");
  });
});
