import { describe, expect, test } from "bun:test";

import { mockHttp } from "../__tests__/requests-mock.js";
import { generateImage, mapImageGenError } from "./image-service.js";
import type { ImageGenCredentials, ImageGenerationRequest } from "./types.js";
import { providerForModel } from "./types.js";

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const directCreds: ImageGenCredentials = {
  type: "direct",
  apiKey: "test-key",
};

const request: ImageGenerationRequest = {
  prompt: "a friendly test image",
  mode: "generate",
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("image-service dispatcher", () => {
  for (const { provider, endpoint, response } of [
    {
      provider: "gemini",
      endpoint: "generativelanguage.googleapis.com",
      response: {
        candidates: [
          {
            content: {
              parts: [{ inlineData: { mimeType: "image/png", data: "cG5n" } }],
            },
          },
        ],
      },
    },
    {
      provider: "openai",
      endpoint: "api.openai.com/v1/images/generations",
      response: { data: [{ b64_json: "cG5n" }] },
    },
    {
      provider: "openrouter",
      endpoint: "openrouter.ai/api/v1/images",
      response: { data: [{ b64_json: "cG5n" }] },
    },
    {
      provider: "local",
      endpoint: "127.0.0.1:7860/sdapi/v1/txt2img",
      response: { images: ["cG5n"] },
    },
  ] as const) {
    const credentials: ImageGenCredentials =
      provider === "local"
        ? { type: "local", baseUrl: "http://127.0.0.1:7860" }
        : directCreds;
    test(`dispatches generation to ${provider}`, async () => {
      mockHttp().on(endpoint, () => Response.json(response));
      const result = await generateImage(provider, credentials, request);
      expect(result.images[0]?.dataBase64).toBe("cG5n");
      expect(mockHttp().callCount()).toBe(1);
    });
    if (provider === "local") {
      test("reports the local failure", () => {
        expect(mapImageGenError(provider, new Error("boom"))).toContain("boom");
      });
    } else {
      test(`maps ${provider} authentication errors`, async () => {
        mockHttp().on(endpoint, () =>
          Response.json({ error: { message: "denied" } }, { status: 401 }),
        );
        const message = await generateImage(
          provider,
          credentials,
          request,
        ).catch((error: unknown) => mapImageGenError(provider, error));
        expect(message).toContain("Authentication failed");
      });
    }
  }
});
describe("providerForModel", () => {
  test("returns fallback when model is undefined", () => {
    expect(providerForModel(undefined, "gemini")).toBe("gemini");
    expect(providerForModel(undefined, "openai")).toBe("openai");
  });

  test("routes gpt-* models to openai regardless of fallback", () => {
    expect(providerForModel("gpt-image-2", "gemini")).toBe("openai");
    expect(providerForModel("gpt-image-2", "openai")).toBe("openai");
    expect(providerForModel("gpt-4o-image", "gemini")).toBe("openai");
  });

  test("routes dall-e-* models to openai regardless of fallback", () => {
    expect(providerForModel("dall-e-3", "gemini")).toBe("openai");
    expect(providerForModel("dall-e-2", "gemini")).toBe("openai");
  });

  test("routes gemini-* models to gemini regardless of fallback", () => {
    expect(providerForModel("gemini-3.1-flash-image-preview", "openai")).toBe(
      "gemini",
    );
    expect(providerForModel("gemini-3-pro-image-preview", "openai")).toBe(
      "gemini",
    );
  });

  test("returns fallback for unrecognized model prefixes", () => {
    expect(providerForModel("unknown-model", "gemini")).toBe("gemini");
    expect(providerForModel("unknown-model", "openai")).toBe("openai");
    expect(providerForModel("", "gemini")).toBe("gemini");
  });

  test("returns fallback for non-string inputs without throwing", () => {
    // The tool's `input.model` is `unknown` — guard against LLM emitting
    // `{"model": 123}` or other non-string values rather than crashing on
    // `.startsWith`.
    expect(providerForModel(123, "gemini")).toBe("gemini");
    expect(providerForModel(null, "openai")).toBe("openai");
    expect(providerForModel({}, "gemini")).toBe("gemini");
    expect(providerForModel([], "openai")).toBe("openai");
    expect(providerForModel(true, "gemini")).toBe("gemini");
  });
});
