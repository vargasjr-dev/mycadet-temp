import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

import { FILE_READ_TOOL_NAMES } from "../../../context/post-turn-tool-result-truncation.js";
import { RESULT_TIME_SPOOL_EXEMPT_TOOLS } from "../../../context/tool-result-spool.js";
import { createAbortReason } from "../../../util/abort-reasons.js";
import {
  FileSystemOps,
  type PathPolicy,
  READ_CHAR_BUDGET,
} from "./file-ops-service.js";
import { sandboxPolicy } from "./path-policy.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const testDirs: string[] = [];

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "file-ops-test-")));
  testDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of testDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Build a sandbox-bound PathPolicy for the given directory. */
function sandboxPolicyFor(boundary: string): PathPolicy {
  return (rawPath, options) => sandboxPolicy(rawPath, boundary, options);
}

// ---------------------------------------------------------------------------
// readFileSafe
// ---------------------------------------------------------------------------

describe("FileSystemOps.readFileSafe", () => {
  test("reads a file successfully", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "hello.txt"), "line one\nline two\nline three\n");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "hello.txt" });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.content).toContain("line one");
    expect(result.value.content).toContain("line two");
    expect(result.value.content).toContain("line three");
  });

  test("returns NOT_FOUND for missing file", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "nonexistent.txt" });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("NOT_FOUND");
  });

  test("returns NOT_A_FILE for a directory", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "subdir"));
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "subdir" });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("NOT_A_FILE");
  });

  test("returns SIZE_LIMIT_EXCEEDED for oversized file", async () => {
    const dir = makeTempDir();
    const filePath = join(dir, "big.txt");
    writeFileSync(filePath, "x".repeat(200));

    const ops = new FileSystemOps(sandboxPolicyFor(dir), { sizeLimit: 100 });
    const result = await ops.readFileSafe({ path: "big.txt" });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("SIZE_LIMIT_EXCEEDED");
  });

  test("returns PATH_OUT_OF_BOUNDS for path outside sandbox", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "../../../etc/passwd" });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("PATH_OUT_OF_BOUNDS");
  });

  test("respects startIndex and maxChars", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "lines.txt"), "a\nb\nc\nd\ne\n");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({
      path: "lines.txt",
      startIndex: 2,
      maxChars: 3,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const [body] = result.value.content.split("\n\n[Truncated:");
    expect(body).toBe("b\nc");
  });

  test("caps an unbounded read at the character budget and says so", async () => {
    const dir = makeTempDir();
    const total = READ_CHAR_BUDGET + 500;
    writeFileSync(join(dir, "big.txt"), "x".repeat(total));
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "big.txt" });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const [body] = result.value.content.split("\n\n[Truncated:");
    expect(body).toHaveLength(READ_CHAR_BUDGET);
    expect(result.value.content).toContain(
      `[Truncated: characters 0-${READ_CHAR_BUDGET} of ${total}. Read on with start_index=${READ_CHAR_BUDGET}.]`,
    );
  });

  test("a maxChars above the budget is clamped to it", async () => {
    const dir = makeTempDir();
    const total = READ_CHAR_BUDGET + 500;
    writeFileSync(join(dir, "big.txt"), "x".repeat(total));
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({
      path: "big.txt",
      maxChars: total,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const [body] = result.value.content.split("\n\n[Truncated:");
    expect(body).toHaveLength(READ_CHAR_BUDGET);
  });

  test("a maxChars below the budget is honored as given", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "big.txt"), "x".repeat(500));
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "big.txt", maxChars: 10 });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const [body] = result.value.content.split("\n\n[Truncated:");
    expect(body).toHaveLength(10);
    expect(result.value.content).toContain(
      "[Truncated: characters 0-10 of 500. Read on with start_index=10.]",
    );
  });

  test("paging with the offset from a notice returns the next window", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "big.txt"), "abcdefghij");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const first = await ops.readFileSafe({ path: "big.txt", maxChars: 4 });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    expect(first.value.content).toContain("start_index=4");

    const second = await ops.readFileSafe({
      path: "big.txt",
      startIndex: 4,
      maxChars: 4,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    const [body] = second.value.content.split("\n\n[Truncated:");
    expect(body).toBe("efgh");
  });

  test("a read that reaches the end carries no truncation notice", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "small.txt"), "a\nb\nc");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "small.txt" });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.content).not.toContain("[Truncated:");
  });

  test("paging past the end is not reported as truncation", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "small.txt"), "a\nb\nc");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({
      path: "small.txt",
      startIndex: 100,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.content).not.toContain("[Truncated:");
  });

  test("a window boundary inside a surrogate pair does not corrupt it", async () => {
    const dir = makeTempDir();
    // "ab" + a 2-unit emoji + "cd": a maxChars of 3 would split the pair.
    writeFileSync(join(dir, "emoji.txt"), `ab\u{1F600}cd`);
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "emoji.txt", maxChars: 3 });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const [body] = result.value.content.split("\n\n[Truncated:");
    expect(body).toBe("ab");
    expect(body).not.toContain("\uFFFD");
  });

  test("paging across a surrogate pair reassembles the whole file", async () => {
    const dir = makeTempDir();
    const original = `ab\u{1F600}cd`;
    writeFileSync(join(dir, "emoji.txt"), original);
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    let assembled = "";
    let startIndex = 0;
    for (let i = 0; i < 10; i++) {
      const result = await ops.readFileSafe({
        path: "emoji.txt",
        startIndex,
        maxChars: 3,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      const [body] = result.value.content.split("\n\n[Truncated:");
      assembled += body;
      const match = /start_index=(\d+)/.exec(result.value.content);
      if (match?.[1] === undefined) {
        break;
      }
      startIndex = Number(match[1]);
    }
    expect(assembled).toBe(original);
  });

  test("a lone-low-surrogate startIndex backs up onto the whole pair", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "emoji.txt"), `ab\u{1F600}cd`);
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    // Index 3 (0-indexed) is the low half of the emoji.
    const result = await ops.readFileSafe({
      path: "emoji.txt",
      startIndex: 3,
      maxChars: 2,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const [body] = result.value.content.split("\n\n[Truncated:");
    expect(body).toBe(`\u{1F600}`);
    expect(body).not.toContain("\uFFFD");
  });

  test("legacy offset/limit are rejected rather than silently ignored", async () => {
    const { fileReadTool } = await import("../../filesystem/read.js");
    const dir = makeTempDir();
    writeFileSync(join(dir, "big.txt"), "x".repeat(500));

    const result = await fileReadTool.execute(
      { path: join(dir, "big.txt"), offset: 2001, limit: 2000 },
      {
        workingDir: dir,
        conversationId: "file-ops-test",
        trustClass: "guardian",
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("no longer takes");
    expect(result.content).toContain("start_index");
  });

  test("legacy fields alongside current ones do not trigger the guard", async () => {
    const { fileReadTool } = await import("../../filesystem/read.js");
    const dir = makeTempDir();
    writeFileSync(join(dir, "big.txt"), "abcdefghij");

    const result = await fileReadTool.execute(
      { path: join(dir, "big.txt"), offset: 1, max_chars: 4 },
      {
        workingDir: dir,
        conversationId: "file-ops-test",
        trustClass: "guardian",
      },
    );
    expect(result.isError).toBe(false);
    const [body] = result.content.split("\n\n[Truncated:");
    expect(body).toBe("abcd");
  });

  test("file reads are result-time spool-exempt so a full window survives its turn", () => {
    // The budget exceeds the spool threshold, so without the exemption a
    // default read of a large file would be stubbed before the model saw it.
    for (const name of FILE_READ_TOOL_NAMES) {
      expect(RESULT_TIME_SPOOL_EXEMPT_TOOLS.has(name)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// writeFileSafe
// ---------------------------------------------------------------------------

describe("FileSystemOps.writeFileSafe", () => {
  test("writes a new file", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.writeFileSafe({
      path: "new.txt",
      content: "hello world",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.isNewFile).toBe(true);
    expect(result.value.newContent).toBe("hello world");
    expect(result.value.oldContent).toBe("");
    expect(existsSync(join(dir, "new.txt"))).toBe(true);
  });

  test("overwrites an existing file and returns old content", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "existing.txt"), "old stuff");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.writeFileSafe({
      path: "existing.txt",
      content: "new stuff",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.isNewFile).toBe(false);
    expect(result.value.oldContent).toBe("old stuff");
    expect(result.value.newContent).toBe("new stuff");
  });

  test("creates parent directories when needed", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.writeFileSafe({
      path: "a/b/c/deep.txt",
      content: "deep",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.isNewFile).toBe(true);
    expect(existsSync(join(dir, "a/b/c/deep.txt"))).toBe(true);
  });

  test("returns PATH_OUT_OF_BOUNDS for path outside sandbox", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.writeFileSafe({
      path: "../../../tmp/evil.txt",
      content: "bad",
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("PATH_OUT_OF_BOUNDS");
  });

  test("returns SIZE_LIMIT_EXCEEDED for oversized content", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir), { sizeLimit: 10 });

    const result = await ops.writeFileSafe({
      path: "big.txt",
      content: "x".repeat(50),
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("SIZE_LIMIT_EXCEEDED");
  });
});

// ---------------------------------------------------------------------------
// editFileSafe
// ---------------------------------------------------------------------------

describe("FileSystemOps.editFileSafe", () => {
  test("concurrent edits of the same file both land", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));
    writeFileSync(join(dir, "shared.txt"), "alpha\nbeta\n");

    // Without per-path serialization, both edits read the same original
    // content and the later write drops the earlier edit.
    const [first, second] = await Promise.all([
      ops.editFileSafe({
        path: "shared.txt",
        oldString: "alpha",
        newString: "ALPHA",
        replaceAll: false,
      }),
      ops.editFileSafe({
        path: "shared.txt",
        oldString: "beta",
        newString: "BETA",
        replaceAll: false,
      }),
    ]);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const read = await ops.readFileSafe({ path: "shared.txt" });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.content).toContain("ALPHA");
      expect(read.value.content).toContain("BETA");
    }
  });

  test("returns NOT_FOUND for nonexistent file", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "nope.txt",
      oldString: "a",
      newString: "b",
      replaceAll: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("NOT_FOUND");
  });

  test("returns NOT_A_FILE when target is a directory", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "subdir"));
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "subdir",
      oldString: "a",
      newString: "b",
      replaceAll: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("NOT_A_FILE");
  });

  test("returns MATCH_NOT_FOUND when old_string is absent", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "hello world");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "file.txt",
      oldString: "xyz",
      newString: "abc",
      replaceAll: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("MATCH_NOT_FOUND");
  });

  test("returns MATCH_AMBIGUOUS when old_string matches multiple times", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "foo bar foo baz foo");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "file.txt",
      oldString: "foo",
      newString: "qux",
      replaceAll: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("MATCH_AMBIGUOUS");
  });

  test("replaces all occurrences when replaceAll is true", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "foo bar foo baz foo");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "file.txt",
      oldString: "foo",
      newString: "qux",
      replaceAll: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.matchCount).toBe(3);
    expect(result.value.newContent).toBe("qux bar qux baz qux");
    expect(result.value.oldContent).toBe("foo bar foo baz foo");
    expect(result.value.matchMethod).toBe("exact");
  });

  test("performs a unique edit successfully", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "one two three");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "file.txt",
      oldString: "two",
      newString: "TWO",
      replaceAll: false,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.matchCount).toBe(1);
    expect(result.value.newContent).toBe("one TWO three");
    expect(result.value.matchMethod).toBe("exact");
    expect(result.value.filePath).toContain("file.txt");
  });

  test("returns MATCH_NOT_FOUND for empty oldString", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "hello world");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "file.txt",
      oldString: "",
      newString: "injected",
      replaceAll: true,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("MATCH_NOT_FOUND");
  });

  test("returns SIZE_LIMIT_EXCEEDED for oversized file on edit", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "big.txt"), "x".repeat(200));
    const ops = new FileSystemOps(sandboxPolicyFor(dir), { sizeLimit: 100 });

    const result = await ops.editFileSafe({
      path: "big.txt",
      oldString: "x",
      newString: "y",
      replaceAll: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("SIZE_LIMIT_EXCEEDED");
  });

  test("returns PATH_OUT_OF_BOUNDS for path outside sandbox", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "../../../etc/passwd",
      oldString: "root",
      newString: "toor",
      replaceAll: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("PATH_OUT_OF_BOUNDS");
  });
});

describe("FileSystemOps.writeFileSafe cancellation", () => {
  const REASON = createAbortReason("user_cancel", "file-ops-service.test");

  function abortedSignal(): AbortSignal {
    const controller = new AbortController();
    controller.abort(REASON);
    return controller.signal;
  }

  /**
   * The guard sits before `ensureDir`, so a stopped turn leaves no directory
   * tree behind for a file it never wrote.
   */
  test("a cancelled write creates no parent directories", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    await expect(
      ops.writeFileSafe({
        path: "nested/deeper/new.txt",
        content: "hello",
        signal: abortedSignal(),
      }),
    ).rejects.toThrow();

    expect(existsSync(join(dir, "nested"))).toBe(false);
    expect(existsSync(join(dir, "nested/deeper/new.txt"))).toBe(false);
  });

  /**
   * The write path turns thrown errors into an IO_ERROR result. A cancellation
   * must escape that: reported as an IO failure, the model reads a stop as a
   * disk problem and retries the write.
   */
  test("the abort escapes rather than becoming an IO error", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    await expect(
      ops.writeFileSafe({
        path: "new.txt",
        content: "hello",
        signal: abortedSignal(),
      }),
    ).rejects.toBe(REASON);
  });

  test("a live signal leaves a normal write alone", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));
    const controller = new AbortController();

    const result = await ops.writeFileSafe({
      path: "nested/new.txt",
      content: "hello",
      signal: controller.signal,
    });
    expect(result.ok).toBe(true);
    expect(existsSync(join(dir, "nested/new.txt"))).toBe(true);
  });
});

// FileSystemOps: symlink handling through read/write/edit
// ===========================================================================

describe("FileSystemOps symlink handling", () => {
  test("read blocks symlink pointing outside boundary", async () => {
    const boundary = makeTempDir();
    const outside = makeTempDir();
    const outsideFile = join(outside, "secret.txt");
    writeFileSync(outsideFile, "secret data");

    symlinkSync(outsideFile, join(boundary, "link.txt"));
    const ops = new FileSystemOps(sandboxPolicyFor(boundary));

    const result = await ops.readFileSafe({ path: "link.txt" });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("PATH_OUT_OF_BOUNDS");
  });

  test("read allows symlink within boundary", async () => {
    const boundary = makeTempDir();
    const realFile = join(boundary, "real.txt");
    writeFileSync(realFile, "hello");
    symlinkSync(realFile, join(boundary, "link.txt"));

    const ops = new FileSystemOps(sandboxPolicyFor(boundary));
    const result = await ops.readFileSafe({ path: "link.txt" });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.content).toContain("hello");
  });

  test("write blocks creating file under symlinked dir pointing outside", async () => {
    const boundary = makeTempDir();
    const outside = makeTempDir();
    symlinkSync(outside, join(boundary, "link-dir"));

    const ops = new FileSystemOps(sandboxPolicyFor(boundary));
    const result = await ops.writeFileSafe({
      path: "link-dir/evil.txt",
      content: "bad",
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("PATH_OUT_OF_BOUNDS");
    // The file must NOT have been written to the outside directory
    expect(existsSync(join(outside, "evil.txt"))).toBe(false);
  });

  test("edit blocks symlink pointing outside boundary", async () => {
    const boundary = makeTempDir();
    const outside = makeTempDir();
    const outsideFile = join(outside, "target.txt");
    writeFileSync(outsideFile, "original");
    symlinkSync(outsideFile, join(boundary, "link.txt"));

    const ops = new FileSystemOps(sandboxPolicyFor(boundary));
    const result = await ops.editFileSafe({
      path: "link.txt",
      oldString: "original",
      newString: "modified",
      replaceAll: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("PATH_OUT_OF_BOUNDS");
    // The outside file must NOT have been modified
    expect(readFileSync(outsideFile, "utf-8")).toBe("original");
  });
});

// ===========================================================================
// FileSystemOps: read character-window edge cases
// ===========================================================================

describe("FileSystemOps read character-window edge cases", () => {
  test("startIndex beyond file length returns empty content", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "short.txt"), "a\nb\nc");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({
      path: "short.txt",
      startIndex: 100,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.content).toBe("");
  });

  test("maxChars of zero returns empty content", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "a\nb\nc");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "file.txt", maxChars: 0 });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.content).toBe("");
  });

  test("startIndex=0 reads from the first character (0-indexed)", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "first\nsecond\nthird");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({
      path: "file.txt",
      startIndex: 0,
      maxChars: 5,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const [body] = result.value.content.split("\n\n[Truncated:");
    expect(body).toBe("first");
  });

  test("maxChars exceeding file length returns the rest of the file", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "a\nb");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({
      path: "file.txt",
      startIndex: 0,
      maxChars: 1000,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.content).toBe("a\nb");
  });

  test("the window starts at startIndex and carries no line numbers", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "a\nb\nc\nd\ne");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({
      path: "file.txt",
      startIndex: 4,
      maxChars: 3,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const [body] = result.value.content.split("\n\n[Truncated:");
    expect(body).toBe("c\nd");
  });
});

// ===========================================================================
// FileSystemOps: edit with whitespace-normalized and fuzzy matches
// ===========================================================================

describe("FileSystemOps edit match methods", () => {
  test("whitespace-normalized match succeeds", async () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "file.txt"),
      "  function foo() {\n    return 1;\n  }\n",
    );
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "file.txt",
      oldString: "function foo() {\n  return 1;\n}",
      newString: "function bar() {\n  return 2;\n}",
      replaceAll: false,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.matchMethod).toBe("whitespace");
    expect(result.value.similarity).toBe(1);
    expect(result.value.newContent).toContain("bar");
  });

  test("fuzzy match succeeds with near-match", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "function fooo() {\n  return 1;\n}\n");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "file.txt",
      oldString: "function foo() {\n  return 1;\n}",
      newString: "function bar() {\n  return 2;\n}",
      replaceAll: false,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.matchMethod).toBe("fuzzy");
    expect(result.value.similarity).toBeGreaterThan(0.8);
    expect(result.value.similarity).toBeLessThan(1);
  });

  test("edit returns actualOld and actualNew for fuzzy match", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "function fooo() {\n  return 1;\n}\n");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "file.txt",
      oldString: "function foo() {\n  return 1;\n}",
      newString: "function bar() {\n  return 2;\n}",
      replaceAll: false,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    // actualOld should be the text as it appeared in the file
    expect(result.value.actualOld).toContain("fooo");
  });
});

// ===========================================================================
// FileSystemOps: write overwrites and oldContent tracking
// ===========================================================================

describe("FileSystemOps write content tracking", () => {
  test("new file has empty oldContent", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.writeFileSafe({
      path: "brand-new.txt",
      content: "new",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.oldContent).toBe("");
    expect(result.value.isNewFile).toBe(true);
  });

  test("overwrite tracks oldContent and newContent", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "existing.txt"), "version 1");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.writeFileSafe({
      path: "existing.txt",
      content: "version 2",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.oldContent).toBe("version 1");
    expect(result.value.newContent).toBe("version 2");
    expect(result.value.isNewFile).toBe(false);
  });

  test("write returns resolved absolute path", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.writeFileSafe({
      path: "output.txt",
      content: "data",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.filePath).toBe(join(dir, "output.txt"));
  });
});

// ===========================================================================
// FileSystemOps: path traversal patterns
// ===========================================================================

describe("FileSystemOps path traversal prevention", () => {
  test("rejects absolute path outside boundary on read", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "/etc/passwd" });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("PATH_OUT_OF_BOUNDS");
  });

  test("rejects absolute path outside boundary on write", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.writeFileSafe({
      path: "/tmp/evil-write.txt",
      content: "bad",
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("PATH_OUT_OF_BOUNDS");
  });

  test("rejects absolute path outside boundary on edit", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "/etc/hosts",
      oldString: "a",
      newString: "b",
      replaceAll: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("PATH_OUT_OF_BOUNDS");
  });

  test("rejects dot-dot traversal embedded in path on read", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "sub"));
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "sub/../../etc/passwd" });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("PATH_OUT_OF_BOUNDS");
  });

  test("accepts absolute path inside boundary", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "inside.txt"), "safe content");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: join(dir, "inside.txt") });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.content).toContain("safe content");
  });
});

// ===========================================================================
// FileSystemOps: binary file handling on read
// ===========================================================================

describe("FileSystemOps binary file read", () => {
  test("reads binary content as utf-8 without crashing", async () => {
    const dir = makeTempDir();
    const binaryContent = Buffer.from([0x00, 0xff, 0x89, 0x50, 0x4e, 0x47]);
    writeFileSync(join(dir, "binary.bin"), binaryContent);
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "binary.bin" });
    // Should succeed — the file is readable, even if content has replacement chars
    expect(result.ok).toBe(true);
  });
});

// ===========================================================================
// FileSystemOps: empty file handling
// ===========================================================================

describe("FileSystemOps empty file operations", () => {
  test("reads empty file successfully", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "empty.txt"), "");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "empty.txt" });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    // Empty file still has one "line" (the empty string before any newline)
    expect(result.value.content).toBeDefined();
  });

  test("write empty content creates empty file", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.writeFileSafe({ path: "empty.txt", content: "" });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.isNewFile).toBe(true);
    expect(readFileSync(join(dir, "empty.txt"), "utf-8")).toBe("");
  });

  test("edit on empty file returns MATCH_NOT_FOUND", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "empty.txt"), "");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "empty.txt",
      oldString: "something",
      newString: "else",
      replaceAll: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("MATCH_NOT_FOUND");
  });
});

// ===========================================================================
// FileSystemOps: container /workspace path remapping
// ===========================================================================

describe("FileSystemOps /workspace path remapping", () => {
  test("read remaps /workspace/ path to boundary", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "workspace content");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "/workspace/file.txt" });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.content).toContain("workspace content");
  });

  test("write remaps /workspace/ path to boundary", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.writeFileSafe({
      path: "/workspace/new.txt",
      content: "remapped",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(existsSync(join(dir, "new.txt"))).toBe(true);
    expect(readFileSync(join(dir, "new.txt"), "utf-8")).toBe("remapped");
  });

  test("edit remaps /workspace/ path to boundary", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "old content");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.editFileSafe({
      path: "/workspace/file.txt",
      oldString: "old content",
      newString: "new content",
      replaceAll: false,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.newContent).toBe("new content");
    expect(readFileSync(join(dir, "file.txt"), "utf-8")).toBe("new content");
  });

  test("/workspace traversal escape is blocked", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({
      path: "/workspace/../../../etc/passwd",
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("PATH_OUT_OF_BOUNDS");
  });
});

// ===========================================================================
// FileSystemOps: custom size limit enforcement
// ===========================================================================

describe("FileSystemOps custom size limit", () => {
  test("read rejects file exceeding custom limit", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "big.txt"), "x".repeat(500));
    const ops = new FileSystemOps(sandboxPolicyFor(dir), { sizeLimit: 100 });

    const result = await ops.readFileSafe({ path: "big.txt" });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("SIZE_LIMIT_EXCEEDED");
  });

  test("read accepts file within custom limit", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "small.txt"), "x".repeat(50));
    const ops = new FileSystemOps(sandboxPolicyFor(dir), { sizeLimit: 100 });

    const result = await ops.readFileSafe({ path: "small.txt" });
    expect(result.ok).toBe(true);
  });

  test("write rejects content exceeding custom limit", async () => {
    const dir = makeTempDir();
    const ops = new FileSystemOps(sandboxPolicyFor(dir), { sizeLimit: 100 });

    const result = await ops.writeFileSafe({
      path: "big.txt",
      content: "x".repeat(500),
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("SIZE_LIMIT_EXCEEDED");
  });

  test("edit rejects file exceeding custom limit", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "big.txt"), "x".repeat(500));
    const ops = new FileSystemOps(sandboxPolicyFor(dir), { sizeLimit: 100 });

    const result = await ops.editFileSafe({
      path: "big.txt",
      oldString: "x",
      newString: "y",
      replaceAll: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("SIZE_LIMIT_EXCEEDED");
  });

  test("no size limit when not specified (defaults to 100MB)", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file.txt"), "x".repeat(1000));
    const ops = new FileSystemOps(sandboxPolicyFor(dir));

    const result = await ops.readFileSafe({ path: "file.txt" });
    expect(result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Changes made since the conversation last saw a file
// ---------------------------------------------------------------------------

describe("FileSystemOps refuses to write over changes it has not seen", () => {
  let conversation = 0;
  function opsFor(dir: string, conversationId = `conv-${++conversation}`) {
    return new FileSystemOps(sandboxPolicyFor(dir), { conversationId });
  }

  test("a write after someone else changed the file is refused and leaves their change", async () => {
    const dir = makeTempDir();
    const file = join(dir, "notes.md");
    writeFileSync(file, "first draft\n");
    const ops = opsFor(dir);
    expect((await ops.readFileSafe({ path: "notes.md" })).ok).toBe(true);

    writeFileSync(file, "the guardian's rewrite\n");

    const result = await ops.writeFileSafe({
      path: "notes.md",
      content: "assistant overwrite\n",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("FILE_CHANGED");
      expect(result.error.message).toContain("Read it again");
    }
    expect(readFileSync(file, "utf-8")).toBe("the guardian's rewrite\n");
  });

  test("an edit after someone else changed the file is refused", async () => {
    const dir = makeTempDir();
    const file = join(dir, "notes.md");
    writeFileSync(file, "alpha beta\n");
    const ops = opsFor(dir);
    await ops.readFileSafe({ path: "notes.md" });

    writeFileSync(file, "alpha beta gamma\n");

    const result = await ops.editFileSafe({
      path: "notes.md",
      oldString: "alpha",
      newString: "omega",
      replaceAll: false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("FILE_CHANGED");
    }
    expect(readFileSync(file, "utf-8")).toBe("alpha beta gamma\n");
  });

  test("a change that keeps the size is still caught by its time", async () => {
    const dir = makeTempDir();
    const file = join(dir, "same-size.txt");
    writeFileSync(file, "aaaa");
    const ops = opsFor(dir);
    await ops.readFileSafe({ path: "same-size.txt" });

    writeFileSync(file, "bbbb");
    const later = new Date(Date.now() + 5_000);
    utimesSync(file, later, later);

    const result = await ops.writeFileSafe({
      path: "same-size.txt",
      content: "cccc",
    });
    expect(result.ok).toBe(false);
  });

  test("reading the file again lets the write through", async () => {
    const dir = makeTempDir();
    const file = join(dir, "notes.md");
    writeFileSync(file, "v1\n");
    const ops = opsFor(dir);
    await ops.readFileSafe({ path: "notes.md" });
    writeFileSync(file, "v2 from elsewhere\n");

    await ops.readFileSafe({ path: "notes.md" });
    const result = await ops.writeFileSafe({
      path: "notes.md",
      content: "v3\n",
    });
    expect(result.ok).toBe(true);
    expect(readFileSync(file, "utf-8")).toBe("v3\n");
  });

  test("its own writes and edits in a row are never refused", async () => {
    const dir = makeTempDir();
    const ops = opsFor(dir);
    expect(
      (await ops.writeFileSafe({ path: "a.txt", content: "one two\n" })).ok,
    ).toBe(true);
    expect(
      (
        await ops.editFileSafe({
          path: "a.txt",
          oldString: "one",
          newString: "uno",
          replaceAll: false,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await ops.editFileSafe({
          path: "a.txt",
          oldString: "two",
          newString: "dos",
          replaceAll: false,
        })
      ).ok,
    ).toBe(true);
    expect(
      (await ops.writeFileSafe({ path: "a.txt", content: "final\n" })).ok,
    ).toBe(true);
  });

  test("a file this conversation never saw is not blocked", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "existing.txt"), "old\n");
    const result = await opsFor(dir).writeFileSafe({
      path: "existing.txt",
      content: "new\n",
    });
    expect(result.ok).toBe(true);
  });

  test("what one conversation saw does not block another", async () => {
    const dir = makeTempDir();
    const file = join(dir, "shared.txt");
    writeFileSync(file, "v1\n");
    await opsFor(dir, "conv-reader").readFileSafe({ path: "shared.txt" });
    writeFileSync(file, "v2 longer\n");

    const result = await opsFor(dir, "conv-writer").writeFileSafe({
      path: "shared.txt",
      content: "v3\n",
    });
    expect(result.ok).toBe(true);
  });

  test("a file deleted since it was read can be written again", async () => {
    const dir = makeTempDir();
    const file = join(dir, "gone.txt");
    writeFileSync(file, "v1\n");
    const ops = opsFor(dir);
    await ops.readFileSafe({ path: "gone.txt" });
    rmSync(file);

    const result = await ops.writeFileSafe({
      path: "gone.txt",
      content: "v2\n",
    });
    expect(result.ok).toBe(true);
  });

  test("without a conversation nothing is tracked", async () => {
    const dir = makeTempDir();
    const file = join(dir, "free.txt");
    writeFileSync(file, "v1\n");
    const ops = new FileSystemOps(sandboxPolicyFor(dir));
    await ops.readFileSafe({ path: "free.txt" });
    writeFileSync(file, "v2 elsewhere\n");

    expect(
      (await ops.writeFileSafe({ path: "free.txt", content: "v3\n" })).ok,
    ).toBe(true);
  });
});
