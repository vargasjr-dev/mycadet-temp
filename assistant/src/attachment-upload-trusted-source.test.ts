import assert from "node:assert/strict";
/**
 * Tests the trustedSource flag plumbing through the attachment upload route.
 * The flag is forwarded by the gateway when a channel actor resolves to
 * a guardian binding; the assistant only honors it when the request
 * carries the x-cadet-principal-type: svc_gateway header (injected by
 * the HTTP adapter from AuthContext).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { initializeDb } from "./persistence/db-init.js";
import {
  attachmentMetadataSchema,
  ROUTES,
} from "./runtime/routes/attachment-routes.js";
import { RouteError } from "./runtime/routes/errors.js";
import type { RouteHandlerArgs } from "./runtime/routes/types.js";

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
