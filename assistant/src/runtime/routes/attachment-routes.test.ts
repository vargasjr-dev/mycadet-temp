import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { eq } from "drizzle-orm";
import { z } from "zod";

import {
  fakeHeifHeaderBytes,
  PNG_1PX_BYTES,
} from "../../__tests__/heic-fixture.js";
import { isToolResultOnlyUserMessage } from "../../conversations/message-consolidation.js";
import {
  attachInlineAttachmentToMessage,
  getAttachmentById,
  getFilePathForAttachment,
  linkAttachmentToMessage,
  setAttachmentThumbnail,
  uploadAttachment,
  uploadAttachmentFromBytes,
} from "../../persistence/attachments-store.js";
import {
  addMessage,
  createConversation,
  forkConversationForRetrospective,
  type MessageRow,
} from "../../persistence/conversation-crud.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { resolveMessageContentBlocks } from "../../persistence/message-content-file.js";
import {
  messageAttachments,
  messages,
} from "../../persistence/schema/conversations.js";
import { getWorkspaceDir } from "../../util/layout.js";
import {
  attachmentMetadataSchema,
  handleAttachmentLookup,
  handleAttachmentRegister,
  resolveAllowedFileBackedAttachmentPath,
  ROUTES,
} from "./attachment-routes.js";
import { BadRequestError, RouteError } from "./errors.js";
import type { RouteHandlerArgs } from "./types.js";

// realpathSync resolves the macOS /var → /private/var symlink so the paths
// match what resolveAllowedFileBackedAttachmentPath returns (it canonicalizes
// via realpathSync internally).
// The preload's workspace is already realpath'd — matching what
// resolveAllowedFileBackedAttachmentPath canonicalizes to.
const testWorkspaceDir = process.env.CADET_WORKSPACE_DIR!;
const testHomeDir = realpathSync(
  mkdtempSync(join(tmpdir(), "attachment-routes-home-")),
);

const attachmentsDir = join(testWorkspaceDir, "data", "attachments");
const conversationsDir = join(testWorkspaceDir, "conversations");
const recordingsDir = join(
  testHomeDir,
  "Library/Application Support/mycadet/recordings",
);
const outsideDir = mkdtempSync(join(tmpdir(), "attachment-routes-outside-"));

const originalHome = process.env.HOME;
process.env.HOME = testHomeDir;

beforeAll(() => {
  mkdirSync(attachmentsDir, { recursive: true });
  mkdirSync(conversationsDir, { recursive: true });
  mkdirSync(recordingsDir, { recursive: true });
});

afterAll(() => {
  process.env.HOME = originalHome;
  rmSync(testWorkspaceDir, { recursive: true, force: true });
  rmSync(testHomeDir, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

describe("resolveAllowedFileBackedAttachmentPath", () => {
  test("allows files in workspace attachments directory", () => {
    const attachmentFile = join(attachmentsDir, "sample.txt");
    writeFileSync(attachmentFile, "ok");

    expect(resolveAllowedFileBackedAttachmentPath(attachmentFile)).toBe(
      attachmentFile,
    );
  });

  test("allows files in recordings directory", () => {
    const recordingFile = join(recordingsDir, "recording.mov");
    writeFileSync(recordingFile, "ok");

    expect(resolveAllowedFileBackedAttachmentPath(recordingFile)).toBe(
      recordingFile,
    );
  });

  test("allows files in conversation attachments directory", () => {
    const convAttachDir = join(conversationsDir, "conv-123", "attachments");
    mkdirSync(convAttachDir, { recursive: true });
    const convFile = join(convAttachDir, "photo.jpg");
    writeFileSync(convFile, "ok");

    expect(resolveAllowedFileBackedAttachmentPath(convFile)).toBe(convFile);
  });

  test("rejects files in conversation dir outside attachments subdir", () => {
    const convDir = join(conversationsDir, "conv-456");
    mkdirSync(convDir, { recursive: true });
    const metaFile = join(convDir, "meta.json");
    writeFileSync(metaFile, "{}");

    expect(resolveAllowedFileBackedAttachmentPath(metaFile)).toBeNull();
  });

  test("rejects files outside allowed directories", () => {
    const outsideFile = join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "secret");

    expect(resolveAllowedFileBackedAttachmentPath(outsideFile)).toBeNull();
  });

  test("rejects path traversal via '..' segments", () => {
    const traversalPath = join(attachmentsDir, "..", "..", "secret.txt");

    expect(resolveAllowedFileBackedAttachmentPath(traversalPath)).toBeNull();
  });

  test("rejects symlinks inside allowed dir pointing outside", () => {
    const outsideFile = join(outsideDir, "linked-secret.txt");
    writeFileSync(outsideFile, "secret");

    const symlinkPath = join(attachmentsDir, "sneaky-link.txt");
    symlinkSync(outsideFile, symlinkPath);

    expect(resolveAllowedFileBackedAttachmentPath(symlinkPath)).toBeNull();
  });
});

/**
 * Tests the trustedSource flag plumbing through the attachment upload route.
 * The flag is forwarded by the gateway when a channel actor resolves to
 * a guardian binding; the assistant only honors it when the request
 * carries the x-cadet-principal-type: svc_gateway header (injected by
 * the HTTP adapter from AuthContext).
 */

const SMALL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

// Non-image bytes: storage normalization sniffs image magic bytes and
// overrides a disagreeing declared MIME, so a declared-MIME assertion needs a
// payload that doesn't sniff as an image.
const FAKE_VIDEO_BASE64 = Buffer.from("fake matroska payload").toString(
  "base64",
);

const uploadRoute = ROUTES.find((r) => r.operationId === "attachment_upload")!;

function makeUploadArgs(
  body: Record<string, unknown>,
  principalType: string,
): RouteHandlerArgs {
  const jsonBody = JSON.stringify(body);
  return {
    body,
    rawBody: new TextEncoder().encode(jsonBody),
    headers: {
      "content-type": "application/json",
      "x-cadet-principal-type": principalType,
    },
    queryParams: {},
  };
}

describe("attachment upload — trustedSource flag", () => {
  // initializeDb runs the full migration chain (hundreds of steps); under
  // parallel CI load it can exceed bun's default 5s hook timeout, so allow more.
  beforeAll(async () => {
    // Real env gate: the route only honors trustedSource when HTTP auth is
    // disabled (the gateway-fronted deployment posture).
    process.env.DISABLE_HTTP_AUTH = "true";
    await initializeDb();
  }, 30_000);

  afterAll(() => {
    delete process.env.DISABLE_HTTP_AUTH;
  });

  beforeEach(() => {
    // Each test uploads a fresh attachment with unique filename; no per-test
    // cleanup needed since the staging directory is recreated lazily.
  });

  test("svc_gateway + trustedSource:true accepts a non-allowlisted MIME type", async () => {
    const raw = await uploadRoute.handler(
      makeUploadArgs(
        {
          filename: "clip.mkv",
          mimeType: "video/x-matroska",
          data: FAKE_VIDEO_BASE64,
          trustedSource: true,
        },
        "svc_gateway",
      ),
    );
    const result = attachmentMetadataSchema.parse(raw);

    expect(result.id).toBeDefined();
    expect(result.mimeType).toBe("video/x-matroska");
  });

  test("svc_gateway + trustedSource:true accepts a dangerous extension", async () => {
    const raw = await uploadRoute.handler(
      makeUploadArgs(
        {
          filename: "installer.dmg",
          mimeType: "application/octet-stream",
          data: SMALL_PNG_BASE64,
          trustedSource: true,
        },
        "svc_gateway",
      ),
    );
    const result = attachmentMetadataSchema.parse(raw);

    expect(result.id).toBeDefined();
  });

  test("actor caller with trustedSource:true is still rejected (gating works)", async () => {
    try {
      await uploadRoute.handler(
        makeUploadArgs(
          {
            filename: "clip.mkv",
            mimeType: "video/x-matroska",
            data: SMALL_PNG_BASE64,
            trustedSource: true,
          },
          "actor",
        ),
      );
      throw new Error("Expected handler to throw");
    } catch (err) {
      assert(err instanceof RouteError, "Expected RouteError");
      const routeErr = err;
      expect(routeErr.statusCode).toBe(415);
      expect(routeErr.message).toContain("Unsupported MIME type");
    }
  });

  test("svc_gateway without trustedSource keeps existing rejection", async () => {
    try {
      await uploadRoute.handler(
        makeUploadArgs(
          {
            filename: "payload.exe",
            mimeType: "application/octet-stream",
            data: SMALL_PNG_BASE64,
          },
          "svc_gateway",
        ),
      );
      throw new Error("Expected handler to throw");
    } catch (err) {
      assert(err instanceof RouteError, "Expected RouteError");
      const routeErr = err;
      expect(routeErr.statusCode).toBe(415);
      expect(routeErr.message).toContain("Dangerous file type");
    }
  });
});

/**
 * Wiring tests for HEIF/HEIC storage normalization: user-sourced ingress
 * paths store a JPEG master (rewritten filename, mime, size, bytes) while
 * register and assistant-outbound paths keep content verbatim.
 *
 * The converter module is mocked (keyed on the declared mime type) so these
 * tests run independently of the installed image encoder; real conversion is
 * covered in image-conversion.test.ts. mock.module is process-global — keep
 * these cases in this file.
 */

const FAKE_JPEG = Buffer.from("fake-jpeg-master-bytes");
const FAKE_JPEG_B64 = FAKE_JPEG.toString("base64");
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

const registerRoute = ROUTES.find(
  (r) => r.operationId === "attachment_register",
)!;

const HEIC_BYTES = fakeHeifHeaderBytes();
const HEIC_B64 = HEIC_BYTES.toString("base64");

function jsonUploadArgs(body: Record<string, unknown>): RouteHandlerArgs {
  return {
    body,
    rawBody: new TextEncoder().encode(JSON.stringify(body)),
    headers: { "content-type": "application/json" },
    queryParams: {},
  };
}

describe("HEIC upload normalization wiring", () => {
  beforeAll(async () => {
    await initializeDb();
  }, 30_000);

  test("uploadAttachmentFromBytes stores a JPEG master for HEIC", async () => {
    const stored = await uploadAttachmentFromBytes(
      "IMG_5487.HEIC",
      "image/heic",
      HEIC_BYTES,
    );

    expect(stored.originalFilename).toBe("IMG_5487.jpg");
    expect(stored.mimeType).toBe("image/jpeg");
    expect(stored.sizeBytes).toBe(FAKE_JPEG.length);
    const stagedPath = getFilePathForAttachment(stored.id);
    expect(stagedPath).not.toBeNull();
    expect(readFileSync(stagedPath!).equals(FAKE_JPEG)).toBe(true);
  });

  test("uploadAttachmentFromBytes leaves non-HEIC uploads verbatim", async () => {
    const stored = await uploadAttachmentFromBytes(
      "photo.png",
      "image/png",
      HEIC_BYTES,
    );

    expect(stored.originalFilename).toBe("photo.png");
    expect(stored.mimeType).toBe("image/png");
    expect(stored.sizeBytes).toBe(HEIC_BYTES.length);
  });

  test("uploadAttachment (base64) stores a JPEG master for HEIC", async () => {
    const stored = await uploadAttachment("IMG_1.heic", "image/heic", HEIC_B64);

    expect(stored.originalFilename).toBe("IMG_1.jpg");
    expect(stored.mimeType).toBe("image/jpeg");
    expect(stored.sizeBytes).toBe(FAKE_JPEG.length);
    const row = getAttachmentById(stored.id);
    expect(row?.dataBase64).toBe(FAKE_JPEG_B64);
  });

  test("uploadAttachment (base64) leaves non-HEIC uploads verbatim", async () => {
    const stored = await uploadAttachment("photo.png", "image/png", HEIC_B64);

    expect(stored.originalFilename).toBe("photo.png");
    expect(stored.mimeType).toBe("image/png");
    expect(stored.sizeBytes).toBe(HEIC_BYTES.length);
  });

  test("uploadAttachment (base64) propagates a MIME-only sniff correction", async () => {
    const stored = await uploadAttachment(
      "photo.png",
      "image/mislabeled",
      HEIC_B64,
    );

    // Corrected MIME is stored; filename and payload stay verbatim.
    expect(stored.originalFilename).toBe("photo.png");
    expect(stored.mimeType).toBe("image/png");
    const row = getAttachmentById(stored.id);
    expect(row?.dataBase64).toBe(HEIC_B64);
  });

  test("attachInlineAttachmentToMessage normalizes only when opted in", async () => {
    const conv = createConversation();
    const msg = await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "photos" }]),
    );

    const normalized = await attachInlineAttachmentToMessage(
      msg.id,
      0,
      "IMG_2.HEIC",
      "image/heic",
      HEIC_B64,
      { normalizeImage: true },
    );
    expect(normalized.originalFilename).toBe("IMG_2.jpg");
    expect(normalized.mimeType).toBe("image/jpeg");

    // Assistant-outbound attachments are stored verbatim: no normalizeImage
    // flag, no rewrite, even for HEIC content.
    const verbatim = await attachInlineAttachmentToMessage(
      msg.id,
      1,
      "IMG_3.HEIC",
      "image/heic",
      HEIC_B64,
    );
    expect(verbatim.originalFilename).toBe("IMG_3.HEIC");
    expect(verbatim.mimeType).toBe("image/heic");
    expect(verbatim.sizeBytes).toBe(HEIC_BYTES.length);
  });

  test("JSON file-path upload converts the daemon-owned copy", async () => {
    const sourceDir = mkdtempSync(join(tmpdir(), "cadet-heic-src-"));
    const sourcePath = join(sourceDir, "IMG_4.HEIC");
    writeFileSync(sourcePath, HEIC_BYTES);

    const raw = await uploadRoute.handler(
      jsonUploadArgs({
        filename: "IMG_4.HEIC",
        mimeType: "image/heic",
        filePath: sourcePath,
      }),
    );
    const result = attachmentMetadataSchema.parse(raw);

    expect(result.filename).toBe("IMG_4.jpg");
    expect(result.mimeType).toBe("image/jpeg");
    expect(result.sizeBytes).toBe(FAKE_JPEG.length);
    // The caller's source file is never mutated.
    expect(readFileSync(sourcePath).equals(HEIC_BYTES)).toBe(true);
    // The staged raw copy is replaced by the converted one.
    const stagedPath = getFilePathForAttachment(result.id);
    expect(stagedPath).not.toBeNull();
    expect(stagedPath!.endsWith(".jpg")).toBe(true);
    expect(readFileSync(stagedPath!).equals(FAKE_JPEG)).toBe(true);
  });

  test("attachment register keeps workspace files verbatim", async () => {
    const registerDir = join(getWorkspaceDir(), "register-fixtures");
    mkdirSync(registerDir, { recursive: true });
    const registeredPath = join(registerDir, "IMG_5.HEIC");
    writeFileSync(registeredPath, HEIC_BYTES);

    const raw = await registerRoute.handler(
      jsonUploadArgs({
        path: registeredPath,
        mimeType: "image/heic",
        filename: "IMG_5.HEIC",
      }),
    );
    const result = z
      .looseObject({ originalFilename: z.string(), mimeType: z.string() })
      .parse(raw);

    expect(result.originalFilename).toBe("IMG_5.HEIC");
    expect(result.mimeType).toBe("image/heic");
    // Registered files are referenced in place, never rewritten.
    expect(existsSync(registeredPath)).toBe(true);
    expect(readFileSync(registeredPath).equals(HEIC_BYTES)).toBe(true);
  });

  test("attachment register corrects a mislabeled image MIME", async () => {
    // A PNG named .jpg — callers hand this path an extension-derived MIME, and
    // the stored value becomes the media_type on every replay of the message.
    const registerDir = join(getWorkspaceDir(), "register-fixtures");
    mkdirSync(registerDir, { recursive: true });
    const registeredPath = join(registerDir, "renamed.jpg");
    writeFileSync(registeredPath, PNG_1PX_BYTES);

    const result = z
      .looseObject({ id: z.string(), mimeType: z.string() })
      .parse(
        await registerRoute.handler(
          jsonUploadArgs({
            path: registeredPath,
            mimeType: "image/jpeg",
            filename: "renamed.jpg",
          }),
        ),
      );

    expect(result.mimeType).toBe("image/png");
    expect(getAttachmentById(result.id)?.mimeType).toBe("image/png");
    // Only the label is corrected — the registered file is left in place.
    expect(readFileSync(registeredPath).equals(PNG_1PX_BYTES)).toBe(true);
  });
});

mock.module("../../config/env.js", () => ({
  isHttpAuthDisabled: () => true,
  getAssistantDomain: () => "mycadet.bot",
}));
mock.module("../../util/image-conversion.js", () => ({
  convertImageToJpeg: () => FAKE_JPEG,
  isHeifImage: (bytes: Uint8Array) => bytes.length >= 12,
  // Minimal stand-in for the real on-disk sniff (covered in
  // image-conversion.test.ts) — only PNG, which is all these wiring cases need.
  sniffImageFileMimeType: (path: string) => {
    try {
      const head = readFileSync(path).subarray(0, 4);
      return head.equals(PNG_MAGIC) ? "image/png" : null;
    } catch {
      return null;
    }
  },
  jpegFilenameFor: (filename: string) =>
    `${filename.replace(/\.[^./\\]+$/, "")}.jpg`,
  normalizeImageBytes: (mimeType: string, bytes: Uint8Array) =>
    mimeType === "image/heic"
      ? { mimeType: "image/jpeg", bytes: FAKE_JPEG, converted: true }
      : { mimeType, bytes, converted: false },
  normalizeImageBase64: (mimeType: string, dataBase64: string) =>
    mimeType === "image/heic"
      ? { mimeType: "image/jpeg", dataBase64: FAKE_JPEG_B64, converted: true }
      : mimeType === "image/mislabeled"
        ? // Sniff-corrected declared MIME: payload untouched, converted false.
          { mimeType: "image/png", dataBase64, converted: false }
        : { mimeType, dataBase64, converted: false },
}));

describe("attachment registration and lookup", () => {
  beforeAll(async () => {
    await initializeDb();
  });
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
});

interface ListedAttachment {
  id: string;
  filename: string;
  messageId: string;
  createdAt: number;
  sightFrame: boolean;
  ambientKeep: boolean;
  thumbnailData?: string;
}

interface ListResult {
  attachments: ListedAttachment[];
  total: number;
  hasMore: boolean;
}

function listAttachments(queryParams: Record<string, string>): ListResult {
  const route = ROUTES.find((r) => r.operationId === "attachment_list");
  if (!route) {
    throw new Error("attachment_list route not registered");
  }
  return z
    .looseObject({
      attachments: z.array(
        z.looseObject({
          id: z.string(),
          filename: z.string(),
          messageId: z.string(),
          createdAt: z.number(),
          sightFrame: z.boolean(),
          ambientKeep: z.boolean(),
          thumbnailData: z.string().optional(),
        }),
      ),
      total: z.number(),
      hasMore: z.boolean(),
    })
    .parse(route.handler({ queryParams }));
}

function resetTables(): void {
  const db = getDb();
  db.run("DELETE FROM message_attachments");
  db.run("DELETE FROM attachments");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
}

function setCreatedAt(messageId: string, createdAt: number): void {
  getDb()
    .update(messages)
    .set({ createdAt })
    .where(eq(messages.id, messageId))
    .run();
}

function setFinalized(messageId: string, finalized: number): void {
  getDb()
    .update(messages)
    .set({ finalized })
    .where(eq(messages.id, messageId))
    .run();
}

function setLinkId(attachmentId: string, linkId: string): void {
  getDb()
    .update(messageAttachments)
    .set({ id: linkId })
    .where(eq(messageAttachments.attachmentId, attachmentId))
    .run();
}

function setContent(messageId: string, content: string): void {
  getDb()
    .update(messages)
    .set({ content })
    .where(eq(messages.id, messageId))
    .run();
}

/** The row the transcript classifier sees for a stored content string. */
function messageRowFor(content: string): MessageRow {
  return {
    id: "msg-parity",
    conversationId: "conv-parity",
    role: "user",
    content: resolveMessageContentBlocks(content),
    createdAt: 0,
    metadata: null,
    clientMessageId: null,
    finalized: 1,
  };
}

const SYSTEM_NOTICE = "<system_notice>done</system_notice>";

/** The grouped row the agent loop writes for a turn's tool results. */
function toolResultContent(toolUseId: string): string {
  return JSON.stringify([
    { type: "tool_result", tool_use_id: toolUseId, content: "ok" },
  ]);
}

const PNG_BASE64 = "iVBORw0K";

async function newAttachment(filename: string): Promise<string> {
  const uploaded = await uploadAttachment(filename, "image/png", PNG_BASE64);
  return uploaded.id;
}

async function newVideoAttachment(
  filename: string,
  thumbnail: string,
): Promise<string> {
  const uploaded = await uploadAttachment(filename, "video/mp4", PNG_BASE64);
  setAttachmentThumbnail(uploaded.id, thumbnail);
  return uploaded.id;
}

interface Seeded {
  conversationId: string;
  photoA: string;
  photoB: string;
  photoC: string;
  ambientFrame: string;
  parkedFrame: string;
}

/**
 * A conversation carrying one attachment of every kind the listing has to tell
 * apart: plain photos, a standalone camera keep, a frame parked on a spoken
 * turn beside an ordinary photo, plus a hidden row, a channel-deleted row, and
 * an unfinalized row that must not surface at all.
 */
async function seedConversation(): Promise<Seeded> {
  const conversation = createConversation("Camera thread");

  const photoA = await newAttachment("a.png");
  const first = await addMessage(conversation.id, "user", "first photo", {
    skipIndexing: true,
  });
  linkAttachmentToMessage(first.id, photoA, 0);
  setCreatedAt(first.id, 1000);

  const photoB = await newAttachment("b.png");
  const second = await addMessage(conversation.id, "user", "second photo", {
    skipIndexing: true,
  });
  linkAttachmentToMessage(second.id, photoB, 0);
  setCreatedAt(second.id, 2000);

  const ambientFrame = await newAttachment("ambient.png");
  const keep = await addMessage(conversation.id, "user", "", {
    metadata: { scripted: true, sightFrameAttachmentIds: [ambientFrame] },
    skipIndexing: true,
  });
  linkAttachmentToMessage(keep.id, ambientFrame, 0);
  setCreatedAt(keep.id, 3000);

  const photoC = await newAttachment("c.png");
  const parkedFrame = await newAttachment("parked.png");
  const spoken = await addMessage(conversation.id, "user", "look at this", {
    metadata: { sightFrameAttachmentIds: [parkedFrame] },
    skipIndexing: true,
  });
  linkAttachmentToMessage(spoken.id, photoC, 0);
  linkAttachmentToMessage(spoken.id, parkedFrame, 1);
  setCreatedAt(spoken.id, 4000);

  const hiddenPhoto = await newAttachment("hidden.png");
  const hidden = await addMessage(conversation.id, "user", "scaffolding", {
    metadata: { hidden: true },
    skipIndexing: true,
  });
  linkAttachmentToMessage(hidden.id, hiddenPhoto, 0);
  setCreatedAt(hidden.id, 5000);

  const deletedPhoto = await newAttachment("deleted.png");
  const channelDeleted = await addMessage(
    conversation.id,
    "user",
    "sent then deleted",
    {
      metadata: {
        providerMeta: JSON.stringify({
          source: "slack",
          conversationExternalId: "chan-1",
          messageId: "msg-1",
          eventKind: "message",
          deletedAt: 1700000001000,
        }),
      },
      skipIndexing: true,
    },
  );
  linkAttachmentToMessage(channelDeleted.id, deletedPhoto, 0);
  setCreatedAt(channelDeleted.id, 5500);

  const streamingPhoto = await newAttachment("streaming.png");
  const streaming = await addMessage(conversation.id, "user", "mid write", {
    skipIndexing: true,
  });
  linkAttachmentToMessage(streaming.id, streamingPhoto, 0);
  setCreatedAt(streaming.id, 6000);
  setFinalized(streaming.id, 0);

  return {
    conversationId: conversation.id,
    photoA,
    photoB,
    photoC,
    ambientFrame,
    parkedFrame,
  };
}

describe("GET /v1/attachments", () => {
  beforeAll(async () => {
    await initializeDb();
  }, 30_000);
  beforeEach(() => {
    resetTables();
  });

  test("lists a conversation's attachments newest first, metadata only", async () => {
    const seeded = await seedConversation();

    const result = listAttachments({ conversationId: seeded.conversationId });

    expect(result.attachments.map((a) => a.id)).toEqual([
      seeded.photoC,
      seeded.parkedFrame,
      seeded.ambientFrame,
      seeded.photoB,
      seeded.photoA,
    ]);
    expect(result.total).toBe(5);
    expect(result.hasMore).toBe(false);
    for (const attachment of result.attachments) {
      expect(attachment).not.toHaveProperty("data");
    }
  });

  test("flags the standalone keep as an ambient keep and the parked frame as neither", async () => {
    const seeded = await seedConversation();

    const byId = new Map(
      listAttachments({
        conversationId: seeded.conversationId,
      }).attachments.map((a) => [a.id, a]),
    );

    expect(byId.get(seeded.ambientFrame)).toMatchObject({
      sightFrame: true,
      ambientKeep: true,
    });
    expect(byId.get(seeded.parkedFrame)).toMatchObject({
      sightFrame: true,
      ambientKeep: false,
    });
    expect(byId.get(seeded.photoC)).toMatchObject({
      sightFrame: false,
      ambientKeep: false,
    });
  });

  test("omits hidden, channel-deleted, and unfinalized rows", async () => {
    const seeded = await seedConversation();

    const listing = listAttachments({
      conversationId: seeded.conversationId,
    });
    const filenames = listing.attachments.map((a) => a.filename);

    expect(filenames).not.toContain("hidden.png");
    expect(filenames).not.toContain("deleted.png");
    expect(filenames).not.toContain("streaming.png");
    expect(listing.total).toBe(5);
  });

  test("omits attachments carried only by a tool-result or system row", async () => {
    const conversation = createConversation("Machine rows");

    const systemPhoto = await newAttachment("system.png");
    const systemRow = await addMessage(conversation.id, "system", "boot", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(systemRow.id, systemPhoto, 0);
    setCreatedAt(systemRow.id, 1000);

    const toolPhoto = await newAttachment("tool.png");
    const toolRow = await addMessage(
      conversation.id,
      "user",
      toolResultContent("toolu_01"),
      { skipIndexing: true },
    );
    linkAttachmentToMessage(toolRow.id, toolPhoto, 0);
    setCreatedAt(toolRow.id, 2000);

    const spokenPhoto = await newAttachment("spoken.png");
    const spoken = await addMessage(conversation.id, "user", "mine", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(spoken.id, spokenPhoto, 0);
    setCreatedAt(spoken.id, 3000);

    const result = listAttachments({ conversationId: conversation.id });

    expect(result.attachments.map((a) => a.id)).toEqual([spokenPhoto]);
    expect(result.total).toBe(1);
  });

  test("lists a tool image once, on the assistant reply that carries the promoted copy", async () => {
    const conversation = createConversation("Screenshot turn");

    const toolCopy = await newAttachment("tool-copy.png");
    const toolRow = await addMessage(
      conversation.id,
      "user",
      toolResultContent("toolu_screenshot"),
      { skipIndexing: true },
    );
    linkAttachmentToMessage(toolRow.id, toolCopy, 0);
    setCreatedAt(toolRow.id, 1000);

    const promotedCopy = await newAttachment("promoted.png");
    const reply = await addMessage(conversation.id, "assistant", "here it is", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(reply.id, promotedCopy, 0);
    setCreatedAt(reply.id, 2000);

    const photo = await newAttachment("mine.png");
    const spoken = await addMessage(conversation.id, "user", "and mine", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(spoken.id, photo, 0);
    setCreatedAt(spoken.id, 3000);

    const result = listAttachments({ conversationId: conversation.id });

    expect(result.attachments.map((a) => a.id)).toEqual([photo, promotedCopy]);
    expect(result.attachments.map((a) => a.id)).not.toContain(toolCopy);
    expect(result.total).toBe(2);

    const excluded = listAttachments({
      conversationId: conversation.id,
      sightFrames: "exclude",
    });
    expect(excluded.attachments.map((a) => a.id)).toEqual([
      photo,
      promotedCopy,
    ]);
    expect(excluded.total).toBe(2);
  });

  test("lists a row that mixes a text block with a tool result", async () => {
    const conversation = createConversation("Mixed blocks");

    const photo = await newAttachment("mixed.png");
    const mixed = await addMessage(
      conversation.id,
      "user",
      JSON.stringify([
        { type: "text", text: "here is the file" },
        { type: "tool_result", tool_use_id: "toolu_mixed", content: "ok" },
      ]),
      { skipIndexing: true },
    );
    linkAttachmentToMessage(mixed.id, photo, 0);
    setCreatedAt(mixed.id, 1000);

    const result = listAttachments({ conversationId: conversation.id });

    expect(result.attachments.map((a) => a.id)).toEqual([photo]);
    expect(result.total).toBe(1);
  });

  test("lists rows whose stored content is not a JSON array", async () => {
    const conversation = createConversation("Legacy bodies");

    const plainPhoto = await newAttachment("plain.png");
    const plain = await addMessage(conversation.id, "user", "placeholder", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(plain.id, plainPhoto, 0);
    setCreatedAt(plain.id, 1000);
    setContent(plain.id, "first photo");

    const refPhoto = await newAttachment("ref.png");
    const refRow = await addMessage(conversation.id, "user", "placeholder", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(refRow.id, refPhoto, 0);
    setCreatedAt(refRow.id, 2000);
    setContent(refRow.id, JSON.stringify({ ref: "x" }));

    const result = listAttachments({ conversationId: conversation.id });

    expect(result.attachments.map((a) => a.id)).toEqual([refPhoto, plainPhoto]);
    expect(result.total).toBe(2);
  });

  test("lists rows whose content array holds a bare string element", async () => {
    const conversation = createConversation("Historical blocks");

    const textPhoto = await newAttachment("bare-text.png");
    const textRow = await addMessage(conversation.id, "user", "placeholder", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(textRow.id, textPhoto, 0);
    setCreatedAt(textRow.id, 1000);
    setContent(
      textRow.id,
      JSON.stringify([{ type: "text", text: "hi" }, "bare string"]),
    );

    const toolPhoto = await newAttachment("bare-tool.png");
    const toolRow = await addMessage(conversation.id, "user", "placeholder", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(toolRow.id, toolPhoto, 0);
    setCreatedAt(toolRow.id, 2000);
    setContent(
      toolRow.id,
      JSON.stringify([
        { type: "tool_result", tool_use_id: "x", content: "ok" },
        "bare string",
      ]),
    );

    const result = listAttachments({ conversationId: conversation.id });

    expect(result.attachments.map((a) => a.id)).toEqual([toolPhoto, textPhoto]);
    expect(result.total).toBe(2);
  });

  test("excludes a row holding tool results beside a system notice", async () => {
    const conversation = createConversation("Noticed turn");

    const noticedPhoto = await newAttachment("noticed.png");
    const noticed = await addMessage(conversation.id, "user", "placeholder", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(noticed.id, noticedPhoto, 0);
    setCreatedAt(noticed.id, 1000);
    setContent(
      noticed.id,
      JSON.stringify([
        { type: "tool_result", tool_use_id: "x", content: "ok" },
        { type: "text", text: SYSTEM_NOTICE },
      ]),
    );

    const spokenPhoto = await newAttachment("spoken.png");
    const spoken = await addMessage(conversation.id, "user", "mine", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(spoken.id, spokenPhoto, 0);
    setCreatedAt(spoken.id, 2000);

    const result = listAttachments({ conversationId: conversation.id });

    expect(result.attachments.map((a) => a.id)).toEqual([spokenPhoto]);
    expect(result.total).toBe(1);
  });

  test("excludes a row holding only a web search tool result", async () => {
    const conversation = createConversation("Web search turn");

    const searchPhoto = await newAttachment("search.png");
    const search = await addMessage(conversation.id, "user", "placeholder", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(search.id, searchPhoto, 0);
    setCreatedAt(search.id, 1000);
    setContent(
      search.id,
      JSON.stringify([
        { type: "web_search_tool_result", tool_use_id: "x", content: [] },
      ]),
    );

    const result = listAttachments({ conversationId: conversation.id });

    expect(result.attachments).toHaveLength(0);
    expect(result.total).toBe(0);
  });

  test("lists a row holding only a system notice", async () => {
    const conversation = createConversation("Notice only");

    const photo = await newAttachment("notice-only.png");
    const row = await addMessage(conversation.id, "user", "placeholder", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(row.id, photo, 0);
    setCreatedAt(row.id, 1000);
    setContent(row.id, JSON.stringify([{ type: "text", text: SYSTEM_NOTICE }]));

    const result = listAttachments({ conversationId: conversation.id });

    expect(result.attachments.map((a) => a.id)).toEqual([photo]);
    expect(result.total).toBe(1);
  });

  test("agrees with the transcript classifier across stored content shapes", async () => {
    const bodies = [
      "first photo",
      '{"ref":"x"}',
      "[]",
      '[{"type":"tool_result","tool_use_id":"a","content":"ok"}]',
      '[{"type":"web_search_tool_result","tool_use_id":"a","content":[]}]',
      `[{"type":"tool_result","tool_use_id":"a","content":"ok"},{"type":"text","text":"${SYSTEM_NOTICE}"}]`,
      `[{"type":"text","text":"${SYSTEM_NOTICE}"}]`,
      '[{"type":"text","text":"<SYSTEM_NOTICE>done</SYSTEM_NOTICE>"}]',
      '[{"type":"text","text":"hi"},{"type":"tool_result","tool_use_id":"a","content":"ok"}]',
      '[{"type":"text","text":"hi"},"bare string"]',
      '[{"type":"tool_result","tool_use_id":"a","content":"ok"},"bare string"]',
      '[{"type":"tool_result","tool_use_id":"a","content":"ok"},null]',
      '[{"type":1}]',
      '["tool_result"]',
    ];

    const conversation = createConversation("Parity");
    const attachmentIds: string[] = [];
    for (const [index, body] of bodies.entries()) {
      const attachmentId = await newAttachment(`parity-${index}.png`);
      const row = await addMessage(conversation.id, "user", "placeholder", {
        skipIndexing: true,
      });
      linkAttachmentToMessage(row.id, attachmentId, 0);
      setCreatedAt(row.id, 1000 + index);
      setContent(row.id, body);
      attachmentIds.push(attachmentId);
    }

    const listed = new Set(
      listAttachments({
        conversationId: conversation.id,
        limit: String(bodies.length),
      }).attachments.map((a) => a.id),
    );

    const disagreements = bodies.filter((body, index) => {
      const hidden = isToolResultOnlyUserMessage(messageRowFor(body));
      return listed.has(attachmentIds[index]) === hidden;
    });

    expect(disagreements).toEqual([]);
    expect(listed.size).toBe(
      bodies.filter((body) => !isToolResultOnlyUserMessage(messageRowFor(body)))
        .length,
    );
  });

  test("lists an attachment carried twice once, under the newest carrier", async () => {
    const conversation = createConversation("Resent");

    const photo = await newAttachment("shared.png");
    const older = await addMessage(conversation.id, "user", "first send", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(older.id, photo, 0);
    setCreatedAt(older.id, 1000);

    const newer = await addMessage(conversation.id, "user", "second send", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(newer.id, photo, 0);
    setCreatedAt(newer.id, 2000);

    const result = listAttachments({ conversationId: conversation.id });

    expect(result.attachments.map((a) => a.id)).toEqual([photo]);
    expect(result.total).toBe(1);
    expect(result.attachments[0]?.messageId).toBe(newer.id);
    expect(result.attachments[0]?.createdAt).toBe(2000);
  });

  test("falls back to an older visible carrier when the newest one is skipped", async () => {
    const conversation = createConversation("Requoted");

    const hiddenCarried = await newAttachment("requoted.png");
    const visibleFirst = await addMessage(conversation.id, "user", "shared", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(visibleFirst.id, hiddenCarried, 0);
    setCreatedAt(visibleFirst.id, 1000);

    const hiddenLater = await addMessage(
      conversation.id,
      "user",
      "scaffolding",
      { metadata: { hidden: true }, skipIndexing: true },
    );
    linkAttachmentToMessage(hiddenLater.id, hiddenCarried, 0);
    setCreatedAt(hiddenLater.id, 2000);

    const deletedCarried = await newAttachment("resent.png");
    const visibleSecond = await addMessage(
      conversation.id,
      "user",
      "also shared",
      { skipIndexing: true },
    );
    linkAttachmentToMessage(visibleSecond.id, deletedCarried, 0);
    setCreatedAt(visibleSecond.id, 3000);

    const deletedLater = await addMessage(
      conversation.id,
      "user",
      "sent then deleted",
      {
        metadata: {
          providerMeta: JSON.stringify({
            source: "slack",
            conversationExternalId: "chan-1",
            messageId: "msg-2",
            eventKind: "message",
            deletedAt: 1700000001000,
          }),
        },
        skipIndexing: true,
      },
    );
    linkAttachmentToMessage(deletedLater.id, deletedCarried, 0);
    setCreatedAt(deletedLater.id, 4000);

    const result = listAttachments({ conversationId: conversation.id });

    expect(result.attachments.map((a) => a.id)).toEqual([
      deletedCarried,
      hiddenCarried,
    ]);
    expect(result.attachments.map((a) => a.messageId)).toEqual([
      visibleSecond.id,
      visibleFirst.id,
    ]);
    expect(result.total).toBe(2);
  });

  test("splits the set on sightFrames, and total follows the filter", async () => {
    const seeded = await seedConversation();

    const only = listAttachments({
      conversationId: seeded.conversationId,
      sightFrames: "only",
    });
    expect(only.attachments.map((a) => a.id)).toEqual([
      seeded.parkedFrame,
      seeded.ambientFrame,
    ]);
    expect(only.total).toBe(2);

    const excluded = listAttachments({
      conversationId: seeded.conversationId,
      sightFrames: "exclude",
    });
    expect(excluded.attachments.map((a) => a.id)).toEqual([
      seeded.photoC,
      seeded.photoB,
      seeded.photoA,
    ]);
    expect(excluded.total).toBe(3);
  });

  test("hasMore under a sightFrames filter counts the filtered set", async () => {
    const seeded = await seedConversation();

    const firstFrame = listAttachments({
      conversationId: seeded.conversationId,
      sightFrames: "only",
      limit: "1",
    });
    expect(firstFrame.attachments.map((a) => a.id)).toEqual([
      seeded.parkedFrame,
    ]);
    expect(firstFrame.total).toBe(2);
    expect(firstFrame.hasMore).toBe(true);

    const lastFrame = listAttachments({
      conversationId: seeded.conversationId,
      sightFrames: "only",
      limit: "1",
      offset: "1",
    });
    expect(lastFrame.attachments.map((a) => a.id)).toEqual([
      seeded.ambientFrame,
    ]);
    expect(lastFrame.hasMore).toBe(false);
  });

  test("pages with limit and offset", async () => {
    const seeded = await seedConversation();

    const page = listAttachments({
      conversationId: seeded.conversationId,
      limit: "1",
      offset: "1",
    });

    expect(page.attachments.map((a) => a.id)).toEqual([seeded.parkedFrame]);
    expect(page.total).toBe(5);
    expect(page.hasMore).toBe(true);

    const last = listAttachments({
      conversationId: seeded.conversationId,
      limit: "1",
      offset: "4",
    });
    expect(last.attachments.map((a) => a.id)).toEqual([seeded.photoA]);
    expect(last.hasMore).toBe(false);
  });

  test("pages deterministically when two carriers share a millisecond", async () => {
    const conversation = createConversation("Same tick");

    const firstPhoto = await newAttachment("tie-first.png");
    const firstCarrier = await addMessage(conversation.id, "user", "first", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(firstCarrier.id, firstPhoto, 0);
    setCreatedAt(firstCarrier.id, 7000);

    const secondPhoto = await newAttachment("tie-second.png");
    const secondCarrier = await addMessage(conversation.id, "user", "second", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(secondCarrier.id, secondPhoto, 0);
    setCreatedAt(secondCarrier.id, 7000);

    const fullOrder = listAttachments({
      conversationId: conversation.id,
    }).attachments.map((a) => a.id);
    expect([...fullOrder].sort()).toEqual([firstPhoto, secondPhoto].sort());

    for (let run = 0; run < 3; run += 1) {
      const head = listAttachments({
        conversationId: conversation.id,
        limit: "1",
      });
      const tail = listAttachments({
        conversationId: conversation.id,
        limit: "1",
        offset: "1",
      });
      expect(
        [...head.attachments, ...tail.attachments].map((a) => a.id),
      ).toEqual(fullOrder);
    }
  });

  test("pages deterministically when two links on one carrier share a position", async () => {
    const conversation = createConversation("Same position");

    const carrier = await addMessage(conversation.id, "user", "both", {
      skipIndexing: true,
    });
    const alpha = linkAttachmentToMessage(
      carrier.id,
      await newAttachment("pos-alpha.png"),
      0,
    );
    const beta = linkAttachmentToMessage(
      carrier.id,
      await newAttachment("pos-beta.png"),
      0,
    );
    setCreatedAt(carrier.id, 8000);
    // Link ids that invert insertion order, so only the final key can decide.
    setLinkId(alpha, "link-b-alpha");
    setLinkId(beta, "link-a-beta");

    const fullOrder = listAttachments({
      conversationId: conversation.id,
    }).attachments.map((a) => a.id);
    expect(fullOrder).toEqual([beta, alpha]);

    for (let run = 0; run < 3; run += 1) {
      const head = listAttachments({
        conversationId: conversation.id,
        limit: "1",
      });
      const tail = listAttachments({
        conversationId: conversation.id,
        limit: "1",
        offset: "1",
      });
      expect(
        [...head.attachments, ...tail.attachments].map((a) => a.id),
      ).toEqual(fullOrder);
    }
  });

  test("rejects a request without a conversation", () => {
    expect(() => listAttachments({})).toThrow(BadRequestError);
  });

  test("rejects a non-numeric limit", async () => {
    const seeded = await seedConversation();

    expect(() =>
      listAttachments({ conversationId: seeded.conversationId, limit: "abc" }),
    ).toThrow(BadRequestError);
  });

  test("rejects a non-numeric offset", async () => {
    const seeded = await seedConversation();

    expect(() =>
      listAttachments({ conversationId: seeded.conversationId, offset: "abc" }),
    ).toThrow(BadRequestError);
  });

  test("rejects a fractional limit or offset", async () => {
    const seeded = await seedConversation();

    expect(() =>
      listAttachments({ conversationId: seeded.conversationId, limit: "1.9" }),
    ).toThrow(BadRequestError);
    expect(() =>
      listAttachments({ conversationId: seeded.conversationId, offset: "2.5" }),
    ).toThrow(BadRequestError);
  });

  test("clamps an out-of-range limit or offset rather than rejecting it", async () => {
    const seeded = await seedConversation();

    const zeroLimit = listAttachments({
      conversationId: seeded.conversationId,
      limit: "0",
    });
    expect(zeroLimit.attachments.map((a) => a.id)).toEqual([seeded.photoC]);
    expect(zeroLimit.total).toBe(5);
    expect(zeroLimit.hasMore).toBe(true);

    const overMaxLimit = listAttachments({
      conversationId: seeded.conversationId,
      limit: "5000",
    });
    expect(overMaxLimit.attachments).toHaveLength(5);
    expect(overMaxLimit.hasMore).toBe(false);

    const negativeOffset = listAttachments({
      conversationId: seeded.conversationId,
      offset: "-1",
    });
    expect(negativeOffset.attachments.map((a) => a.id)).toEqual([
      seeded.photoC,
      seeded.parkedFrame,
      seeded.ambientFrame,
      seeded.photoB,
      seeded.photoA,
    ]);
    expect(negativeOffset.hasMore).toBe(false);
  });

  test("hydrates the thumbnail for the returned page only", async () => {
    const conversation = createConversation("Clips");

    const olderClip = await newVideoAttachment("older.mp4", "OLDER_THUMB");
    const older = await addMessage(conversation.id, "user", "older clip", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(older.id, olderClip, 0);
    setCreatedAt(older.id, 1000);

    const newerClip = await newVideoAttachment("newer.mp4", "NEWER_THUMB");
    const newer = await addMessage(conversation.id, "user", "newer clip", {
      skipIndexing: true,
    });
    linkAttachmentToMessage(newer.id, newerClip, 0);
    setCreatedAt(newer.id, 2000);

    const first = listAttachments({
      conversationId: conversation.id,
      limit: "1",
    });
    expect(first.attachments.map((a) => a.id)).toEqual([newerClip]);
    expect(first.attachments[0]?.thumbnailData).toBe("NEWER_THUMB");
    expect(first.attachments.map((a) => a.thumbnailData)).not.toContain(
      "OLDER_THUMB",
    );

    const second = listAttachments({
      conversationId: conversation.id,
      limit: "1",
      offset: "1",
    });
    expect(second.attachments.map((a) => a.id)).toEqual([olderClip]);
    expect(second.attachments[0]?.thumbnailData).toBe("OLDER_THUMB");
  });

  test("rejects an unknown sightFrames value", async () => {
    const seeded = await seedConversation();

    expect(() =>
      listAttachments({
        conversationId: seeded.conversationId,
        sightFrames: "maybe",
      }),
    ).toThrow(BadRequestError);
  });

  test("treats an empty sightFrames value as no filter", async () => {
    const seeded = await seedConversation();

    const result = listAttachments({
      conversationId: seeded.conversationId,
      sightFrames: "",
    });

    expect(result.attachments.map((a) => a.id)).toEqual([
      seeded.photoC,
      seeded.parkedFrame,
      seeded.ambientFrame,
      seeded.photoB,
      seeded.photoA,
    ]);
    expect(result.total).toBe(5);
  });

  test("a referential fork lists the attachments it inherited", async () => {
    const seeded = await seedConversation();

    const fork = await forkConversationForRetrospective({
      conversationId: seeded.conversationId,
    });

    const result = listAttachments({ conversationId: fork.id });

    expect(result.attachments.map((a) => a.id)).toEqual([
      seeded.photoC,
      seeded.parkedFrame,
      seeded.ambientFrame,
      seeded.photoB,
      seeded.photoA,
    ]);
  });
});
