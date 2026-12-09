import { beforeEach, describe, expect, mock, test } from "bun:test";

// ---------------------------------------------------------------------------
// Mock state
// ---------------------------------------------------------------------------

let mockRouterResult: unknown;
let mockRouterError: Error | undefined;

const generateAvatarFn = mock(async () => {
  if (mockRouterError) {
    throw mockRouterError;
  }
  return mockRouterResult;
});

// ---------------------------------------------------------------------------
// Mock modules — before importing module under test
// ---------------------------------------------------------------------------

const realAvatarRouter = await import("../../media/avatar-router.js");
const realGenerateAvatar = realAvatarRouter.generateAvatar;
let routerMocked = true;
mock.module("../../media/avatar-router.js", () => ({
  generateAvatar: (prompt: string) =>
    routerMocked ? generateAvatarFn() : realGenerateAvatar(prompt),
}));

// Import after mocking
import { afterEach } from "bun:test";

import { useMemorySecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
import { credentialKey } from "../../security/credential-key.js";
import { generateAvatarImage } from "./avatar-generator.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUg==";

function successResult() {
  return {
    imageBase64: PNG_BASE64,
    mimeType: "image/png",
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("generateAvatarImage", () => {
  beforeEach(() => {
    mockRouterResult = successResult();
    mockRouterError = undefined;
    generateAvatarFn.mockClear();
  });

  test("successful generation returns PNG bytes and success message", async () => {
    const result = await generateAvatarImage("a friendly purple cat");

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Avatar updated");
    expect(result.pngBuffer).toEqual(Buffer.from(PNG_BASE64, "base64"));
    expect(generateAvatarFn).toHaveBeenCalledTimes(1);
  });

  test("empty description returns error and no buffer", async () => {
    const result = await generateAvatarImage("");

    expect(result.isError).toBe(true);
    expect(result.pngBuffer).toBeNull();
    expect(result.content).toContain("description is required");
    expect(generateAvatarFn).not.toHaveBeenCalled();
  });

  test("no image data returned yields error", async () => {
    mockRouterResult = { ...successResult(), imageBase64: "" };

    const result = await generateAvatarImage("a cat");

    expect(result.isError).toBe(true);
    expect(result.pngBuffer).toBeNull();
    expect(result.content).toContain("No image data returned");
  });

  test("router-mapped error message is surfaced verbatim", async () => {
    // avatar-router now maps provider errors before throwing, so the
    // generator just surfaces error.message directly.
    mockRouterError = new Error("Image generation failed: Network timeout");

    const result = await generateAvatarImage("a cat");

    expect(result.isError).toBe(true);
    expect(result.pngBuffer).toBeNull();
    expect(result.content).toContain(
      "Image generation failed: Network timeout",
    );
  });
});

// ---------------------------------------------------------------------------
// Mock state — mutable variables control per-test behavior
// ---------------------------------------------------------------------------

let logInfoCalls: Array<[unknown, string]> = [];
let logErrorCalls: Array<[unknown, string]> = [];

// ---------------------------------------------------------------------------
// Gemini mock state
// ---------------------------------------------------------------------------

let geminiGenerateContentResult: unknown;
const geminiGenerateContentFn = mock(async () => geminiGenerateContentResult);

// ---------------------------------------------------------------------------
// Mock modules — must be before importing the module under test
// ---------------------------------------------------------------------------

// The REAL secure-keys module pinned to a live memory backend; the avatar
// router resolves the Gemini key through getProviderKeyAsync("gemini").
const secureKeys = useMemorySecureKeyMap();
const GEMINI_KEY = credentialKey("gemini", "api_key");

// Import after all mocks are set up

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Standard successful Gemini generateContent response. */
function geminiContentResponse() {
  return {
    candidates: [
      {
        content: {
          parts: [
            {
              inlineData: {
                mimeType: "image/png",
                data: "iVBORw0KGgoAAAANSUhEUg==",
              },
            },
          ],
        },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("avatar E2E integration", () => {
  // Save original GEMINI_API_KEY to restore after each test
  const originalGeminiKey = process.env.GEMINI_API_KEY;

  beforeEach(() => {
    routerMocked = false;
    secureKeys.set(GEMINI_KEY, "test-gemini-key");
    geminiGenerateContentFn.mockClear();

    logInfoCalls = [];
    logErrorCalls = [];

    geminiGenerateContentResult = geminiContentResponse();

    // Clear env var so tests control the key entirely via config mock
    delete process.env.GEMINI_API_KEY;
  });

  afterEach(() => {
    routerMocked = true;
    // Restore original GEMINI_API_KEY
    if (originalGeminiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = originalGeminiKey;
    }
  });

  // -----------------------------------------------------------------------
  // 1. Local Gemini success
  // -----------------------------------------------------------------------

  test("local Gemini success — returns PNG bytes and success message", async () => {
    const result = await generateAvatarImage("a friendly robot");

    // Verify success message
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Avatar updated");

    // Verify the returned buffer content matches the base64 data. Persistence
    // is the caller's job (the route routes these bytes through the store).
    const expectedBuffer = Buffer.from("iVBORw0KGgoAAAANSUhEUg==", "base64");
    expect(result.pngBuffer).not.toBeNull();
    expect(result.pngBuffer?.equals(expectedBuffer)).toBe(true);

    // Verify Gemini was called
    expect(geminiGenerateContentFn).toHaveBeenCalledTimes(1);
  });

  // -----------------------------------------------------------------------
  // 2. No Gemini key — error
  // -----------------------------------------------------------------------

  test("no Gemini key — error surfaced", async () => {
    secureKeys.delete(GEMINI_KEY);

    const result = await generateAvatarImage("a whimsical owl");

    expect(result.isError).toBe(true);
    expect(result.content).toContain("failed");
  });

  // -----------------------------------------------------------------------
  // 3. Gemini API failure
  // -----------------------------------------------------------------------

  test("Gemini API failure — error surfaced", async () => {
    geminiGenerateContentResult = {
      candidates: [
        {
          content: {
            parts: [],
          },
        },
      ],
    };

    const result = await generateAvatarImage("a cat");

    expect(result.isError).toBe(true);
    expect(result.content).toContain("failed");
  });
});

mock.module("pino", () => {
  function createLogger() {
    return {
      child: createLogger,
      debug: () => {},
      info: (payload: unknown, message: string) => {
        logInfoCalls.push([payload, message]);
      },
      warn: () => {},
      error: (payload: unknown, message: string) => {
        logErrorCalls.push([payload, message]);
      },
    };
  }

  const pino = Object.assign(() => createLogger(), {
    destination: () => ({ write: () => true }),
    multistream: () => ({ write: () => true }),
  });

  return {
    default: pino,
  };
});
mock.module("pino-pretty", () => ({
  default: () => ({ write: () => true }),
}));
mock.module("@google/genai", () => ({
  GoogleGenAI: class {
    models = {
      generateContent: geminiGenerateContentFn,
    };
  },
  ApiError: class extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
}));
