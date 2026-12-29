import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";

import {
  minimalValidJpeg,
  minimalValidPng,
  pngWithEncoderHole,
} from "../__tests__/fixtures/image-structure-fixtures.js";
import { saveEnv } from "../__tests__/helpers/test-env.js";
import { finalizeTool } from "../tools/tool-defaults.js";
import type { Tool, ToolContext } from "../tools/types.js";
import { getObjectProperty } from "./object.js";

let fileReadTool: Tool;
const testDirs: string[] = [];

beforeAll(async () => {
  const { fileReadTool: definition } =
    await import("../tools/filesystem/read.js");
  fileReadTool = finalizeTool(definition, "file_read");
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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "file-read-test-")));
  testDirs.push(dir);
  return dir;
}

describe("file_read tool (sandbox)", () => {
  test("reads file with valid relative path in working dir", async () => {
    const dir = makeTempDir();
    const filePath = join(dir, "hello.txt");
    writeFileSync(filePath, "line one\nline two\nline three\n");

    const result = await fileReadTool.execute(
      { path: "hello.txt" },
      makeContext(dir),
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("line one");
    expect(result.content).toContain("line two");
    expect(result.content).toContain("line three");
  });

  test("returns error for missing file", async () => {
    const dir = makeTempDir();

    const result = await fileReadTool.execute(
      { path: "nonexistent.txt" },
      makeContext(dir),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("File not found");
  });

  test("rejects directory path", async () => {
    const dir = makeTempDir();
    const nestedDir = join(dir, "subdir");
    mkdirSync(nestedDir);

    const result = await fileReadTool.execute(
      { path: "subdir" },
      makeContext(dir),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("is a directory");
  });

  test("reads a file outside the workspace boundary (non-containerized)", async () => {
    const dir = makeTempDir();
    const outside = makeTempDir();
    const target = join(outside, "escape.txt");
    writeFileSync(target, "outside content");

    const result = await fileReadTool.execute(
      { path: target },
      makeContext(dir),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("outside content");
  });

  test("reads a file outside the workspace boundary when containerized", async () => {
    const dir = makeTempDir();
    const outside = makeTempDir();
    const target = join(outside, "reference.md");
    writeFileSync(target, "install tree content");
    const restoreEnv = saveEnv("IS_CONTAINERIZED");
    process.env.IS_CONTAINERIZED = "true";
    try {
      const result = await fileReadTool.execute(
        { path: target },
        makeContext(dir),
      );

      expect(result.isError).toBe(false);
      expect(result.content).toContain("install tree content");
    } finally {
      restoreEnv();
    }
  });
});

// ── Image file support ────────────────────────────────────────────────

describe("file_read image support", () => {
  test("returns image content block for .jpg file", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "photo.jpg"), minimalValidJpeg());

    const result = await fileReadTool.execute(
      { path: "photo.jpg" },
      makeContext(dir),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Image loaded");
    expect(result.content).toContain("image/jpeg");
    expect(getObjectProperty(result, "contentBlocks")).toBeDefined();
    const block = result.contentBlocks?.[0];
    if (block?.type !== "image") {
      throw new Error("Expected an image content block");
    }
    expect(block.source.media_type).toBe("image/jpeg");
  });

  test("returns image content block for .png file", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "screenshot.png"), minimalValidPng());

    const result = await fileReadTool.execute(
      { path: "screenshot.png" },
      makeContext(dir),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("image/png");
    expect(getObjectProperty(result, "contentBlocks")).toBeDefined();
  });

  test("rejects a structurally corrupt PNG instead of attaching it", async () => {
    // A valid signature and IHDR over a broken chunk stream sniffs as a
    // sendable image but gets the provider's whole request rejected — so the
    // read fails up front and no image block is attached.
    const dir = makeTempDir();
    writeFileSync(join(dir, "broken.png"), pngWithEncoderHole());

    const result = await fileReadTool.execute(
      { path: "broken.png" },
      makeContext(dir),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("corrupt");
    expect(getObjectProperty(result, "contentBlocks")).toBeUndefined();
  });

  test("ignores offset/limit for image files", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "img.jpg"), minimalValidJpeg());

    const result = await fileReadTool.execute(
      { path: "img.jpg", offset: 5, limit: 10 },
      makeContext(dir),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Image loaded");
  });

  test("returns error for missing image file", async () => {
    const dir = makeTempDir();

    const result = await fileReadTool.execute(
      { path: "missing.jpg" },
      makeContext(dir),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("file not found");
  });

  test("reads an image outside the workspace boundary (non-containerized)", async () => {
    const dir = makeTempDir();
    const outside = makeTempDir();
    writeFileSync(join(outside, "photo.jpg"), minimalValidJpeg());

    const result = await fileReadTool.execute(
      { path: join(outside, "photo.jpg") },
      makeContext(dir),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Image loaded");
  });

  test("reads an image outside the workspace boundary when containerized", async () => {
    const dir = makeTempDir();
    const outside = makeTempDir();
    writeFileSync(join(outside, "diagram.jpg"), minimalValidJpeg());
    const restoreEnv = saveEnv("IS_CONTAINERIZED");
    process.env.IS_CONTAINERIZED = "true";
    try {
      const result = await fileReadTool.execute(
        { path: join(outside, "diagram.jpg") },
        makeContext(dir),
      );

      expect(result.isError).toBe(false);
      expect(result.content).toContain("Image loaded");
    } finally {
      restoreEnv();
    }
  });
});
