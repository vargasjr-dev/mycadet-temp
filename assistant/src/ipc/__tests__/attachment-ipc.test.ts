/**
 * Unit tests for the attachment routes' handler semantics.
 *
 * Exercises the same real SQLite attachment store the routes back, invoking
 * the exported route handlers directly (no socket): the handlers are shared
 * by the HTTP and IPC transports, and the envelope/framing layers around
 * them are covered by route-error-envelope and the gateway suites.
 */

import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

import { initializeDb } from "../../persistence/db-init.js";
import {
  handleAttachmentLookup,
  handleAttachmentRegister,
} from "../../runtime/routes/attachment-routes.js";
import { getWorkspaceDir } from "../../util/layout.js";

// ---------------------------------------------------------------------------
// DB setup (attachment store needs SQLite)
// ---------------------------------------------------------------------------

await initializeDb();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const tempFiles: string[] = [];

/** Create a temp file inside the workspace directory. */
function createWorkspaceFile(content: string, filename?: string): string {
  const dir = join(getWorkspaceDir(), "data", "test-attachments");
  mkdirSync(dir, { recursive: true });
  const name = filename ?? `test-attachment-${Date.now()}.txt`;
  const filePath = join(dir, name);
  writeFileSync(filePath, content);
  tempFiles.push(filePath);
  return filePath;
}

/** Create a temp file outside the workspace directory (in system tmpdir). */
function createOutsideFile(content: string, filename?: string): string {
  const name = filename ?? `outside-attachment-${Date.now()}.txt`;
  const filePath = join(tmpdir(), name);
  writeFileSync(filePath, content);
  tempFiles.push(filePath);
  return filePath;
}

afterEach(() => {
  // Clean up temp files.
  for (const filePath of tempFiles) {
    try {
      unlinkSync(filePath);
    } catch {
      /* file may already be gone */
    }
  }
  tempFiles.length = 0;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("attachment routes", () => {
  // -- attachment_register success ----------------------------------------

  test("attachment_register returns stored attachment for valid file", () => {
    const filePath = createWorkspaceFile("hello world");

    const result = handleAttachmentRegister({
      body: {
        path: filePath,
        mimeType: "text/plain",
      },
    });

    expect(typeof result.id).toBe("string");
    expect(result.id.length).toBeGreaterThan(0);
    expect(result.originalFilename).toContain("test-attachment-");
    expect(result.mimeType).toBe("text/plain");
    expect(result.sizeBytes).toBe(11); // "hello world".length
    expect(result.kind).toBe("document");
    expect(typeof result.createdAt).toBe("number");
  });

  test("attachment_register uses custom filename when provided", () => {
    const filePath = createWorkspaceFile("custom name test");

    const result = handleAttachmentRegister({
      body: {
        path: filePath,
        mimeType: "image/png",
        filename: "screenshot.png",
      },
    });

    expect(result.originalFilename).toBe("screenshot.png");
    expect(result.mimeType).toBe("image/png");
    expect(result.kind).toBe("image");
  });

  // -- attachment_register workspace restriction --------------------------

  test("attachment_register rejects paths outside workspace", () => {
    const filePath = createOutsideFile("sensitive data");

    expect(() =>
      handleAttachmentRegister({
        body: {
          path: filePath,
          mimeType: "text/plain",
        },
      }),
    ).toThrow(/must be within the workspace directory/);
  });

  test("attachment_register rejects absolute paths outside workspace", () => {
    expect(() =>
      handleAttachmentRegister({
        body: {
          path: "/etc/passwd",
          mimeType: "text/plain",
        },
      }),
    ).toThrow(/must be within the workspace directory/);
  });

  test("attachment_register rejects traversal attempts", () => {
    const workspaceDir = getWorkspaceDir();
    const traversalPath = join(workspaceDir, "..", "..", "etc", "passwd");

    expect(() =>
      handleAttachmentRegister({
        body: {
          path: traversalPath,
          mimeType: "text/plain",
        },
      }),
    ).toThrow(/must be within the workspace directory/);
  });

  // -- attachment_register errors -----------------------------------------

  test("attachment_register errors when file does not exist", () => {
    const workspaceDir = getWorkspaceDir();

    expect(() =>
      handleAttachmentRegister({
        body: {
          path: join(
            workspaceDir,
            "nonexistent-file-that-should-not-exist-12345.txt",
          ),
          mimeType: "text/plain",
        },
      }),
    ).toThrow(/File not found/);
  });

  test("attachment_register rejects missing path", () => {
    expect(() =>
      handleAttachmentRegister({
        body: {
          mimeType: "text/plain",
        },
      }),
    ).toThrow();
  });

  test("attachment_register rejects missing mimeType", () => {
    const filePath = createWorkspaceFile("missing mime type");

    expect(() =>
      handleAttachmentRegister({
        body: {
          path: filePath,
        },
      }),
    ).toThrow();
  });

  // -- attachment_lookup workspace restriction ----------------------------

  test("attachment_lookup rejects paths outside workspace", () => {
    expect(() =>
      handleAttachmentLookup({
        body: {
          sourcePath: "/etc/passwd",
          conversationId: "some-conversation-id",
        },
      }),
    ).toThrow(/must be within the workspace directory/);
  });

  // -- attachment_lookup errors -------------------------------------------

  test("attachment_lookup errors when no attachment matches", () => {
    const workspaceDir = getWorkspaceDir();

    expect(() =>
      handleAttachmentLookup({
        body: {
          sourcePath: join(workspaceDir, "nonexistent", "path", "file.txt"),
          conversationId: "nonexistent-conversation-id",
        },
      }),
    ).toThrow(/No attachment found/);
  });

  test("attachment_lookup rejects missing sourcePath", () => {
    expect(() =>
      handleAttachmentLookup({
        body: {
          conversationId: "some-conversation-id",
        },
      }),
    ).toThrow();
  });

  test("attachment_lookup rejects missing conversationId", () => {
    expect(() =>
      handleAttachmentLookup({
        body: {
          sourcePath: "/some/path",
        },
      }),
    ).toThrow();
  });
});
