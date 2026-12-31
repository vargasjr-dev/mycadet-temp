import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { beforeEach } from "bun:test";

import { saveEnv, useTestEnv } from "../__tests__/helpers/test-env.js";
import { finalizeTool } from "./tool-defaults.js";
import type { Tool, ToolContext } from "./types.js";

let fileEditTool: Tool;
const testDirs: string[] = [];

beforeAll(async () => {
  const { fileEditTool: definition } = await import("./filesystem/edit.js");
  fileEditTool = finalizeTool(definition, "file_edit");
});

function makeContext(workingDir: string): ToolContext {
  return {
    workingDir,
    conversationId: "test-conversation",
    trustClass: "guardian",
  };
}

afterEach(() => {
  for (const dir of testDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "file-edit-test-")));
  testDirs.push(dir);
  return dir;
}

describe("file_edit tool (sandbox)", () => {
  test("performs unique replacement", async () => {
    const dir = makeTempDir();
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "hello world\n");

    const result = await fileEditTool.execute(
      { path: "sample.txt", old_string: "hello world", new_string: "updated" },
      makeContext(dir),
    );

    expect(result.isError).toBe(false);
    expect(readFileSync(filePath, "utf-8")).toBe("updated\n");
    expect(result.diff?.isNewFile).toBe(false);
  });

  test("replace_all replaces all occurrences", async () => {
    const dir = makeTempDir();
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "x\ny\nx\n");

    const result = await fileEditTool.execute(
      {
        path: "sample.txt",
        old_string: "x",
        new_string: "z",
        replace_all: true,
      },
      makeContext(dir),
    );

    expect(result.isError).toBe(false);
    expect(readFileSync(filePath, "utf-8")).toBe("z\ny\nz\n");
    expect(result.content).toContain("Successfully replaced 2 occurrences");
  });

  test("returns ambiguity error when old_string appears multiple times", async () => {
    const dir = makeTempDir();
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "repeat\nrepeat\n");

    const result = await fileEditTool.execute(
      { path: "sample.txt", old_string: "repeat", new_string: "new" },
      makeContext(dir),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("appears multiple times");
  });

  test("fuzzy match includes similarity percentage in message", async () => {
    const dir = makeTempDir();
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "function fooo() {\n  return 1;\n}\n");

    const result = await fileEditTool.execute(
      {
        path: "sample.txt",
        old_string: "function foo() {\n  return 1;\n}",
        new_string: "function bar() {\n  return 2;\n}",
      },
      makeContext(dir),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("fuzzy matched");
    expect(result.content).toMatch(/\d+% similar/);
  });

  test("returns error when old_string is not found", async () => {
    const dir = makeTempDir();
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "some content\n");

    const result = await fileEditTool.execute(
      {
        path: "sample.txt",
        old_string: "nonexistent",
        new_string: "replacement",
      },
      makeContext(dir),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("old_string not found");
  });

  test("edits a file outside the workspace boundary (non-containerized)", async () => {
    const dir = makeTempDir();
    const outside = makeTempDir();
    const target = join(outside, "escape.txt");
    writeFileSync(target, "hello world\n");

    const result = await fileEditTool.execute(
      { path: target, old_string: "hello world", new_string: "updated" },
      makeContext(dir),
    );

    expect(result.isError).toBe(false);
    expect(readFileSync(target, "utf-8")).toBe("updated\n");
  });

  test("blocks path traversal escape when containerized", async () => {
    const dir = makeTempDir();
    const restoreEnv = saveEnv("IS_CONTAINERIZED");
    process.env.IS_CONTAINERIZED = "true";
    try {
      const result = await fileEditTool.execute(
        { path: "../../../etc/hosts", old_string: "a", new_string: "b" },
        makeContext(dir),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("outside the working directory");
      expect(result.content).toContain("host_file_edit");
    } finally {
      restoreEnv();
    }
  });
});

let fileReadTool: Tool;
let fileWriteTool: Tool;

beforeAll(async () => {
  const [read, write] = await Promise.all([
    import("./filesystem/read.js"),
    import("./filesystem/write.js"),
  ]);
  fileReadTool = finalizeTool(read.fileReadTool, "file_read");
  fileWriteTool = finalizeTool(write.fileWriteTool, "file_write");
});

function makeTempDirFileReadContainerBoundary(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  testDirs.push(dir);
  return dir;
}

/**
 * A skill installed outside the workspace, mirroring a bundled skill in the
 * container's install tree (`/app/assistant/src/config/bundled-skills/<id>`).
 * Skill bodies point the model at these reference files by absolute path.
 */
function makeInstalledSkill(id: string): string {
  const installTree =
    makeTempDirFileReadContainerBoundary("container-install-");
  const directoryPath = join(installTree, id);
  mkdirSync(join(directoryPath, "references"), { recursive: true });
  writeFileSync(join(directoryPath, "SKILL.md"), `# ${id}\n`);
  return directoryPath;
}

describe("file_read outside the workspace in a container", () => {
  useTestEnv("IS_CONTAINERIZED");
  beforeEach(() => {
    // The read allowance only changes behavior where the boundary is hard: on
    // non-containerized installs out-of-workspace reads already fall back to
    // host-style validation. Scoped here — file-level it would force
    // containerized mode on the file_edit non-containerized boundary test.
    process.env.IS_CONTAINERIZED = "true";
  });

  afterEach(() => {
    for (const dir of testDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reads a reference file from the install tree", async () => {
    const workspace = makeTempDirFileReadContainerBoundary(
      "container-workspace-",
    );
    const skillDir = makeInstalledSkill("sample-skill");
    const referencePath = join(skillDir, "references", "guide.md");
    writeFileSync(referencePath, "# Guide\nreference body\n");

    const result = await fileReadTool.execute(
      { path: referencePath },
      makeContext(workspace),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("reference body");
  });

  test("denies the daemon's own process environment", async () => {
    const workspace = makeTempDirFileReadContainerBoundary(
      "container-workspace-",
    );

    const result = await fileReadTool.execute(
      { path: "/proc/self/environ" },
      makeContext(workspace),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("process environment");
  });

  test("denies file_write outside the workspace", async () => {
    const workspace = makeTempDirFileReadContainerBoundary(
      "container-workspace-",
    );
    const skillDir = makeInstalledSkill("sample-skill");
    const targetPath = join(skillDir, "references", "injected.md");

    const result = await fileWriteTool.execute(
      { path: targetPath, content: "injected body\n" },
      makeContext(workspace),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("outside the working directory");
    expect(existsSync(targetPath)).toBe(false);
  });
});
