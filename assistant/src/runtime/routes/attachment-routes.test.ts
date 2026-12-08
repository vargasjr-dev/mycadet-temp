import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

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

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { beforeEach } from "bun:test";
import { mock } from "bun:test";

import { z } from "zod";

import {
  fakeHeifHeaderBytes,
  PNG_1PX_BYTES,
} from "../../__tests__/heic-fixture.js";
import {
  attachInlineAttachmentToMessage,
  getAttachmentById,
  getFilePathForAttachment,
  uploadAttachment,
  uploadAttachmentFromBytes,
} from "../../persistence/attachments-store.js";
import {
  addMessage,
  createConversation,
} from "../../persistence/conversation-crud.js";
import { initializeDb } from "../../persistence/db-init.js";
import { getWorkspaceDir } from "../../util/layout.js";
import { resolveAllowedFileBackedAttachmentPath } from "./attachment-routes.js";
import { attachmentMetadataSchema, ROUTES } from "./attachment-routes.js";
import { RouteError } from "./errors.js";
import type { RouteHandlerArgs } from "./types.js";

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
