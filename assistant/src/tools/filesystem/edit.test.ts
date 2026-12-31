import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

import type { ToolContext } from "../types.js";
import { fileEditTool, resolveFileEdits } from "./edit.js";

const testDirs: string[] = [];

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "file-edit-test-")));
  testDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of testDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function contextFor(workingDir: string): ToolContext {
  return {
    workingDir,
    conversationId: "edit-test",
    trustClass: "guardian",
  };
}

const SOURCE = "function greet() {\n  return 'hi';\n}\n\ngreet();\n";

describe("file_edit", () => {
  test("a single edit works as before", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "a.js"), SOURCE);

    const result = await fileEditTool.execute(
      { path: "a.js", old_string: "'hi'", new_string: "'hello'" },
      contextFor(dir),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toStartWith("Successfully edited ");
    expect(readFileSync(join(dir, "a.js"), "utf-8")).toContain("'hello'");
  });

  test("several edits land in one write, with each one reported", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "a.js"), SOURCE);

    const result = await fileEditTool.execute(
      {
        path: "a.js",
        edits: [
          {
            old_string: "function greet()",
            new_string: "function greet(name)",
          },
          { old_string: "'hi'", new_string: "`hi ${name}`" },
          { old_string: "greet();", new_string: "greet('Ada');" },
        ],
      },
      contextFor(dir),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Successfully made 3 edits to ");
    expect(result.content).toContain("Edit 3:");
    expect(readFileSync(join(dir, "a.js"), "utf-8")).toBe(
      "function greet(name) {\n  return `hi ${name}`;\n}\n\ngreet('Ada');\n",
    );
    expect(result.diff?.oldContent).toBe(SOURCE);
  });

  test("when one edit does not match, none is made and the error says which", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "a.js"), SOURCE);

    const result = await fileEditTool.execute(
      {
        path: "a.js",
        edits: [
          { old_string: "'hi'", new_string: "'hello'" },
          { old_string: "goodbye()", new_string: "farewell()" },
        ],
      },
      contextFor(dir),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Edit 2 of 2");
    expect(result.content).toContain("No edits were made.");
    expect(readFileSync(join(dir, "a.js"), "utf-8")).toBe(SOURCE);
  });

  test("an ambiguous edit in the list points at replace_all", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "a.txt"), "x x\n");

    const result = await fileEditTool.execute(
      { path: "a.txt", edits: [{ old_string: "x", new_string: "y" }] },
      contextFor(dir),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("set its replace_all to true");
  });
});

describe("resolveFileEdits", () => {
  test("one edit from old_string and new_string", () => {
    expect(
      resolveFileEdits({ path: "p", old_string: "a", new_string: "b" }),
    ).toEqual({
      ok: true,
      edits: [{ oldString: "a", newString: "b", replaceAll: false }],
    });
  });

  test("not both forms at once", () => {
    expect(
      resolveFileEdits({
        path: "p",
        old_string: "a",
        new_string: "b",
        edits: [{ old_string: "c", new_string: "d" }],
      }).ok,
    ).toBe(false);
  });

  test("not neither", () => {
    expect(resolveFileEdits({ path: "p" }).ok).toBe(false);
    expect(resolveFileEdits({ path: "p", old_string: "a" }).ok).toBe(false);
  });

  test("names an edit that would change nothing", () => {
    expect(
      resolveFileEdits({
        path: "p",
        edits: [
          { old_string: "a", new_string: "b" },
          { old_string: "c", new_string: "c" },
        ],
      }),
    ).toEqual({
      ok: false,
      error: "Edit 2: old_string and new_string must be different",
    });
  });
});
