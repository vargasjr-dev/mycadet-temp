import { beforeEach, describe, expect, test } from "bun:test";
import { afterEach } from "bun:test";

import { useMemorySecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import { credentialKey } from "../../security/credential-key.js";
import { generateAvatarImage } from "./avatar-generator.js";

const secureKeys = useMemorySecureKeyMap();
const GEMINI_KEY = credentialKey("gemini", "api_key");
let geminiGenerateContentResult: unknown;
let status: number;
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
  test("empty description skips generation", async () => {
    const result = await generateAvatarImage("");
    expect(result.isError).toBe(true);
    expect(result.pngBuffer).toBeNull();
    expect(result.content).toContain("description is required");
    expect(mockHttp().callCount()).toBe(0);
  });
  test("surfaces Gemini authentication failures", async () => {
    status = 401;
    geminiGenerateContentResult = { error: { message: "invalid key" } };
    const result = await generateAvatarImage("a cat");
    expect(result.isError).toBe(true);
    expect(result.pngBuffer).toBeNull();
    expect(result.content).toContain("Authentication failed");
  });
  // Save original GEMINI_API_KEY to restore after each test
  const originalGeminiKey = process.env.GEMINI_API_KEY;

  beforeEach(() => {
    status = 200;
    mockHttp().on(":generateContent", () =>
      Response.json(geminiGenerateContentResult, { status }),
    );
    secureKeys.set(GEMINI_KEY, "test-gemini-key");

    geminiGenerateContentResult = geminiContentResponse();

    // Clear env var so tests control the key entirely via config mock
    delete process.env.GEMINI_API_KEY;
  });

  afterEach(() => {
    // Restore original GEMINI_API_KEY
    if (originalGeminiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = originalGeminiKey;
    }
  });

  // -----------------------------------------------------------------------
  // Local Gemini success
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
    expect(mockHttp().callCount()).toBe(1);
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

  test("empty Gemini response returns no image", async () => {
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
    expect(result.content).toContain("returned no images");
    expect(result.pngBuffer).toBeNull();
  });
});
