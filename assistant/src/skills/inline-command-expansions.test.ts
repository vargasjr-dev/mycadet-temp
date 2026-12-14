import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { parseFrontmatterFields } from "./frontmatter.js";
import { parseInlineCommandExpansions } from "./inline-command-expansions.js";

// ─── Basic parsing ────────────────────────────────────────────────────────────

describe("parseInlineCommandExpansions", () => {
  test("parses a single inline command expansion", () => {
    const body = "Run this: !`gh pr diff`";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(1);
    expect(result.errors).toHaveLength(0);

    const exp = result.expansions[0];
    expect(exp.command).toBe("gh pr diff");
    expect(exp.placeholderId).toBe(0);
    expect(exp.startOffset).toBe(10);
    expect(exp.endOffset).toBe(23);
  });

  test("parses multiple inline command expansions in order", () => {
    const body = "First: !`ls -la` and second: !`echo hello`";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(2);
    expect(result.errors).toHaveLength(0);

    expect(result.expansions[0].command).toBe("ls -la");
    expect(result.expansions[0].placeholderId).toBe(0);

    expect(result.expansions[1].command).toBe("echo hello");
    expect(result.expansions[1].placeholderId).toBe(1);
  });

  test("preserves literal command text including internal spaces", () => {
    const body = "!`git log --oneline -n 10`";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(1);
    expect(result.expansions[0].command).toBe("git log --oneline -n 10");
  });

  test("trims whitespace from command text", () => {
    const body = "!`  gh pr diff  `";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(1);
    expect(result.expansions[0].command).toBe("gh pr diff");
  });

  test("returns empty expansions for body with no tokens", () => {
    const body = "Just a normal skill body with no inline commands.";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
  });

  test("returns empty expansions for empty body", () => {
    const result = parseInlineCommandExpansions("");

    expect(result.expansions).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
  });

  // ─── Byte offsets ───────────────────────────────────────────────────────────

  test("startOffset and endOffset match the token positions", () => {
    const body = "abc !`cmd` def";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(1);
    const exp = result.expansions[0];
    // "abc " = 4 chars, then !`cmd` = 6 chars
    expect(exp.startOffset).toBe(4);
    expect(exp.endOffset).toBe(10);
    expect(body.slice(exp.startOffset, exp.endOffset)).toBe("!`cmd`");
  });

  // ─── Fenced code block handling ─────────────────────────────────────────────

  test("ignores tokens inside fenced code blocks with backtick fence", () => {
    const body = [
      "Normal text with !`real command`",
      "",
      "```",
      "Example: !`gh pr diff`",
      "```",
      "",
      "More text with !`another real command`",
    ].join("\n");

    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(2);
    expect(result.expansions[0].command).toBe("real command");
    expect(result.expansions[1].command).toBe("another real command");
  });

  test("ignores tokens inside fenced code blocks with tilde fence", () => {
    const body = [
      "~~~",
      "!`should be ignored`",
      "~~~",
      "",
      "!`should be found`",
    ].join("\n");

    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(1);
    expect(result.expansions[0].command).toBe("should be found");
  });

  test("ignores tokens inside fenced code blocks with info string", () => {
    const body = [
      "```markdown",
      "Use !`gh pr diff` to view changes",
      "```",
      "",
      "!`real command`",
    ].join("\n");

    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(1);
    expect(result.expansions[0].command).toBe("real command");
  });

  test("handles nested-like fence delimiters (longer opening fence)", () => {
    const body = [
      "````",
      "```",
      "!`inside nested`",
      "```",
      "````",
      "",
      "!`outside`",
    ].join("\n");

    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(1);
    expect(result.expansions[0].command).toBe("outside");
  });

  test("treats unclosed fenced code block as extending to EOF", () => {
    const body = [
      "```",
      "!`inside unclosed fence`",
      "This code block is never closed",
    ].join("\n");

    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
  });

  // ─── Fail-closed on malformed tokens ────────────────────────────────────────

  test("rejects empty command text", () => {
    const body = "!``";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].reason).toBe("Empty command text");
    expect(result.errors[0].raw).toBe("!``");
    expect(result.errors[0].offset).toBe(0);
  });

  test("rejects whitespace-only command text", () => {
    const body = "!`   `";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].reason).toBe("Empty command text");
  });

  test("reports unmatched opening backtick", () => {
    const body = "Some text !`unmatched";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].reason).toContain("Unmatched opening backtick");
    expect(result.errors[0].offset).toBe(10);
  });

  test("valid and malformed tokens can coexist", () => {
    const body = "!`good command` and !`` and !`another good`";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(2);
    expect(result.expansions[0].command).toBe("good command");
    expect(result.expansions[0].placeholderId).toBe(0);
    expect(result.expansions[1].command).toBe("another good");
    expect(result.expansions[1].placeholderId).toBe(1);

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].reason).toBe("Empty command text");
  });

  // ─── Placeholder ID stability ───────────────────────────────────────────────

  test("placeholder IDs are sequential by encounter order", () => {
    const body = "!`first` then !`second` and !`third`";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(3);
    expect(result.expansions[0].placeholderId).toBe(0);
    expect(result.expansions[1].placeholderId).toBe(1);
    expect(result.expansions[2].placeholderId).toBe(2);
  });

  test("malformed tokens do not consume placeholder IDs", () => {
    const body = "!`first` then !`` then !`second`";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(2);
    expect(result.expansions[0].placeholderId).toBe(0);
    expect(result.expansions[1].placeholderId).toBe(1);
  });

  // ─── List items and paragraphs ──────────────────────────────────────────────

  test("detects tokens in list items", () => {
    const body = [
      "- Step 1: !`git fetch`",
      "- Step 2: !`git rebase origin/main`",
    ].join("\n");

    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(2);
    expect(result.expansions[0].command).toBe("git fetch");
    expect(result.expansions[1].command).toBe("git rebase origin/main");
  });

  test("detects tokens across multiple paragraphs", () => {
    const body = [
      "First paragraph with !`cmd1`.",
      "",
      "Second paragraph with !`cmd2`.",
    ].join("\n");

    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(2);
    expect(result.expansions[0].command).toBe("cmd1");
    expect(result.expansions[1].command).toBe("cmd2");
  });

  // ─── Edge cases ─────────────────────────────────────────────────────────────

  test("does not match regular backtick code spans", () => {
    const body = "Use `gh pr diff` to view changes";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
  });

  test("does not match bare exclamation marks", () => {
    const body = "This is exciting! And `code` too!";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
  });

  test("handles token at start of body", () => {
    const body = "!`first thing`";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(1);
    expect(result.expansions[0].command).toBe("first thing");
    expect(result.expansions[0].startOffset).toBe(0);
  });

  test("handles token at end of body", () => {
    const body = "Do this: !`last thing`";
    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(1);
    expect(result.expansions[0].command).toBe("last thing");
    expect(result.expansions[0].endOffset).toBe(body.length);
  });

  test("unmatched backtick inside fenced code block is not an error", () => {
    const body = ["```", "!`unmatched inside fence", "```"].join("\n");

    const result = parseInlineCommandExpansions(body);

    expect(result.expansions).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
  });
});

/**
 * Guard test: scan bundled and first-party skills for malformed inline
 * command expansion syntax (`!\`...\``).
 *
 * This guard ensures that:
 * 1. No skill ships with malformed inline expansion tokens (empty commands,
 *    unmatched backticks, nested backticks) that would be rejected by the
 *    parser at runtime.
 * 2. Fenced-code examples containing `!\`...\`` syntax are correctly
 *    ignored by the parser and not treated as live commands — verified by
 *    fixture coverage below.
 *
 * See assistant/docs/skills.md "Inline Command Expansions" for the full
 * syntax specification and security model.
 */

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getRepoRoot(): string {
  return join(import.meta.dir, "../../..");
}

function getBundledSkillsDir(): string {
  return join(import.meta.dir, "..", "config", "bundled-skills");
}

function getFirstPartySkillsDir(): string {
  return join(getRepoRoot(), "skills");
}

/**
 * Discover all SKILL.md files under a given directory (one level deep).
 * Returns an array of { id, skillFilePath } entries.
 */
function discoverSkillFiles(
  dir: string,
): Array<{ id: string; skillFilePath: string }> {
  if (!existsSync(dir)) {
    return [];
  }

  const results: Array<{ id: string; skillFilePath: string }> = [];
  const entries = readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const skillFilePath = join(dir, entry.name, "SKILL.md");
    if (existsSync(skillFilePath) && statSync(skillFilePath).isFile()) {
      results.push({ id: entry.name, skillFilePath });
    }
  }

  return results.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Extract the markdown body from a SKILL.md file (strip frontmatter).
 * Returns the body text, or null if the file has no valid frontmatter.
 */
function extractBody(filePath: string): string | undefined {
  const content = readFileSync(filePath, "utf-8");
  const result = parseFrontmatterFields(content);
  return result?.body;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("inline skill authoring guard", () => {
  test("bundled skills contain no malformed inline command expansion tokens", () => {
    const bundledDir = getBundledSkillsDir();
    const skills = discoverSkillFiles(bundledDir);

    const violations: string[] = [];

    for (const { id, skillFilePath } of skills) {
      const body = extractBody(skillFilePath);
      if (body === undefined) {
        continue;
      }

      const result = parseInlineCommandExpansions(body);
      if (result.errors.length > 0) {
        for (const error of result.errors) {
          violations.push(
            `bundled/${id}: ${error.reason} at offset ${error.offset} — ${JSON.stringify(error.raw)}`,
          );
        }
      }
    }

    if (violations.length > 0) {
      const message = [
        "Found bundled skills with malformed inline command expansion tokens.",
        "Fix the syntax or move examples inside fenced code blocks.",
        "",
        "Violations:",
        ...violations.map((v) => `  - ${v}`),
      ].join("\n");

      expect(violations, message).toEqual([]);
    }
  });

  test("first-party skills contain no malformed inline command expansion tokens", () => {
    const firstPartyDir = getFirstPartySkillsDir();
    const skills = discoverSkillFiles(firstPartyDir);

    const violations: string[] = [];

    for (const { id, skillFilePath } of skills) {
      const body = extractBody(skillFilePath);
      if (body === undefined) {
        continue;
      }

      const result = parseInlineCommandExpansions(body);
      if (result.errors.length > 0) {
        for (const error of result.errors) {
          violations.push(
            `skills/${id}: ${error.reason} at offset ${error.offset} — ${JSON.stringify(error.raw)}`,
          );
        }
      }
    }

    if (violations.length > 0) {
      const message = [
        "Found first-party skills with malformed inline command expansion tokens.",
        "Fix the syntax or move examples inside fenced code blocks.",
        "",
        "Violations:",
        ...violations.map((v) => `  - ${v}`),
      ].join("\n");

      expect(violations, message).toEqual([]);
    }
  });

  test("fenced-code examples containing inline expansion syntax are not treated as live commands", () => {
    // This fixture verifies the parser's fenced-code-block exclusion logic.
    // Skills that document the `!\`command\`` syntax in fenced code blocks
    // must not have those examples picked up as live expansions.
    const fixture = [
      "# Example Skill",
      "",
      "Use inline commands to inject dynamic context:",
      "",
      "```markdown",
      "Current branch: !`git branch --show-current`",
      "Recent commits: !`git log --oneline -5`",
      "```",
      "",
      "~~~",
      "!`echo hello`",
      "~~~",
      "",
      "````",
      "```",
      "!`nested example`",
      "```",
      "````",
      "",
      "The above examples are documentation only and should not execute.",
    ].join("\n");

    const result = parseInlineCommandExpansions(fixture);

    expect(result.expansions).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
  });

  test("skills docs file itself contains no accidentally live inline expansion tokens", () => {
    // The skills.md documentation describes the `!\`command\`` syntax
    // extensively. Verify that all examples are inside fenced code blocks
    // and the parser does not detect any live or malformed tokens.
    const docsPath = join(import.meta.dir, "../../docs", "skills.md");
    if (!existsSync(docsPath)) {
      // Skip if the docs file doesn't exist (should not happen in normal checkout)
      return;
    }

    const content = readFileSync(docsPath, "utf-8");
    const result = parseInlineCommandExpansions(content);

    if (result.errors.length > 0) {
      const message = [
        "assistant/docs/skills.md contains malformed inline command expansion tokens.",
        "Ensure all examples are inside fenced code blocks.",
        "",
        "Errors:",
        ...result.errors.map(
          (e) =>
            `  - ${e.reason} at offset ${e.offset}: ${JSON.stringify(e.raw)}`,
        ),
      ].join("\n");

      expect(result.errors, message).toEqual([]);
    }

    // Also verify no tokens are accidentally detected as live expansions
    // outside of fenced code blocks. The docs should only have examples
    // inside fences.
    if (result.expansions.length > 0) {
      const message = [
        "assistant/docs/skills.md has inline expansion tokens outside fenced code blocks.",
        "These would be treated as live commands if the file were loaded as a skill.",
        "Move all examples inside ``` or ~~~ fenced blocks.",
        "",
        "Live tokens found:",
        ...result.expansions.map(
          (e) =>
            "  - !" + "`" + e.command + "`" + " at offset " + e.startOffset,
        ),
      ].join("\n");

      expect(result.expansions, message).toEqual([]);
    }
  });
});
