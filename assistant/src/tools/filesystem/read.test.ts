import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

describe("AbortSignal handling", () => {
  const testDirs: string[] = [];

  function makeTempDir(): string {
    const dir = realpathSync(
      mkdtempSync(join(tmpdir(), "abort-cleanup-test-")),
    );
    testDirs.push(dir);
    return dir;
  }

  function makeToolContext(workingDir: string, signal?: AbortSignal) {
    return {
      workingDir,
      conversationId: "test-conv",
      trustClass: "guardian" as const,
      signal,
    };
  }
  afterEach(() => {
    for (const dir of testDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("file_read tool: execute succeeds when context has no signal", async () => {
    const { fileReadTool } = await import("./read.js");
    const dir = makeTempDir();
    writeFileSync(join(dir, "read-me.txt"), "content to read");

    const result = await fileReadTool.execute(
      { path: "read-me.txt" },
      makeToolContext(dir),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("content to read");
  });

  test("file_read tool: execute succeeds with a non-aborted signal", async () => {
    const { fileReadTool } = await import("./read.js");
    const dir = makeTempDir();
    writeFileSync(join(dir, "read-me2.txt"), "readable");
    const ac = new AbortController();

    const result = await fileReadTool.execute(
      { path: "read-me2.txt" },
      makeToolContext(dir, ac.signal),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("readable");
  });
});
