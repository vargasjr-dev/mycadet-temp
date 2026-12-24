import { beforeEach, describe, expect, test } from "bun:test";

import OpenAI from "openai";

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { mockHttp } from "../__tests__/requests-mock.js";
import { generateImageOpenAI, mapOpenAIError } from "./openai-image-service.js";

interface FakeImagesResponse {
  data?: Array<{ b64_json?: string }>;
}

let fakeResponse: FakeImagesResponse;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function imageResponse(
  ...entries: Array<{ b64_json?: string }>
): FakeImagesResponse {
  return { data: entries };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  fakeResponse = imageResponse({ b64_json: "abc123" });
  mockHttp().on("/images/", () => Response.json(fakeResponse));
});
function editForm() {
  const call = mockHttp().lastCall();
  expect(call?.url).toEndWith("/images/edits");
  if (!(call?.body instanceof FormData)) {
    throw new Error("Expected multipart edit");
  }
  return call.body;
}

describe("generateImageOpenAI", () => {
  test("generate mode returns a single variant", async () => {
    fakeResponse = imageResponse({ b64_json: "abc123" });

    const result = await generateImageOpenAI(
      { type: "direct", apiKey: "test-key" },
      { prompt: "a cat", mode: "generate" },
    );

    expect(mockHttp().callCount()).toBe(1);
    expect(result.images).toHaveLength(1);
    expect(result.images[0].mimeType).toBe("image/png");
    expect(result.images[0].dataBase64).toBe("abc123");
    expect(result.text).toBeUndefined();
    expect(result.resolvedModel).toBe("gpt-image-2");
  });

  test("generate with n: 3 forwards the n param (not parallel calls)", async () => {
    fakeResponse = imageResponse(
      { b64_json: "a" },
      { b64_json: "b" },
      { b64_json: "c" },
    );

    const result = await generateImageOpenAI(
      { type: "direct", apiKey: "test-key" },
      { prompt: "a cat", mode: "generate", variants: 3 },
    );

    // Exactly one call; n forwarded to the SDK instead of calling thrice.
    expect(mockHttp().callCount()).toBe(1);
    expect(jsonObjectSchema.parse(mockHttp().lastCall()?.body).n).toBe(3);
    expect(result.images).toHaveLength(3);
    expect(result.images.map((i) => i.dataBase64)).toEqual(["a", "b", "c"]);
  });

  test("variants are clamped to [1, MAX_VARIANTS]", async () => {
    fakeResponse = imageResponse({ b64_json: "x" });

    await generateImageOpenAI(
      { type: "direct", apiKey: "test-key" },
      { prompt: "test", mode: "generate", variants: 10 },
    );
    expect(jsonObjectSchema.parse(mockHttp().lastCall()?.body).n).toBe(4);

    await generateImageOpenAI(
      { type: "direct", apiKey: "test-key" },
      { prompt: "test", mode: "generate", variants: 0 },
    );
    expect(jsonObjectSchema.parse(mockHttp().lastCall()?.body).n).toBe(1);
  });

  test("model falls back to gpt-image-2 when unknown", async () => {
    fakeResponse = imageResponse({ b64_json: "x" });

    await generateImageOpenAI(
      { type: "direct", apiKey: "test-key" },
      { prompt: "test", mode: "generate", model: "invalid-model" },
    );

    expect(jsonObjectSchema.parse(mockHttp().lastCall()?.body).model).toBe(
      "gpt-image-2",
    );
  });

  test("edit mode with one source image uploads the image with its original media type", async () => {
    fakeResponse = imageResponse({ b64_json: "edited" });

    await generateImageOpenAI(
      { type: "direct", apiKey: "test-key" },
      {
        prompt: "remove background",
        mode: "edit",
        sourceImages: [{ mimeType: "image/jpeg", dataBase64: "srcdata" }],
      },
    );

    const form = editForm();
    expect(form.get("prompt")).toBe("remove background");
    expect(form.getAll("image[]")).toMatchObject([
      { name: "input.png", type: "image/jpeg" },
    ]);
  });

  test("edit mode with multiple source images passes an array of files", async () => {
    fakeResponse = imageResponse({ b64_json: "edited" });

    await generateImageOpenAI(
      { type: "direct", apiKey: "test-key" },
      {
        prompt: "merge",
        mode: "edit",
        sourceImages: [
          { mimeType: "image/png", dataBase64: "one" },
          { mimeType: "image/jpeg", dataBase64: "two" },
          { mimeType: "image/webp", dataBase64: "three" },
        ],
      },
    );

    expect(editForm().getAll("image[]")).toMatchObject([
      { type: "image/png" },
      { type: "image/jpeg" },
      { type: "image/webp" },
    ]);
  });

  test("direct credentials construct OpenAI without a baseURL", async () => {
    fakeResponse = imageResponse({ b64_json: "x" });

    await generateImageOpenAI(
      { type: "direct", apiKey: "my-direct-key" },
      { prompt: "test", mode: "generate" },
    );

    expect(mockHttp().lastCall()).toMatchObject({
      url: "https://api.openai.com/v1/images/generations",
      headers: { authorization: "Bearer my-direct-key" },
    });
  });

  test("cloud-proxy credentials set baseURL on the OpenAI client", async () => {
    fakeResponse = imageResponse({ b64_json: "x" });

    await generateImageOpenAI(
      {
        type: "cloud-proxy",
        assistantApiKey: "proxy-key",
        baseUrl: "https://proxy.example.com/v1",
      },
      { prompt: "test", mode: "generate" },
    );

    expect(mockHttp().lastCall()).toMatchObject({
      url: "https://proxy.example.com/v1/images/generations",
      headers: { authorization: "Bearer proxy-key" },
    });
  });

  test("title is derived from the first 6 words of the prompt and sanitized", async () => {
    fakeResponse = imageResponse({ b64_json: "one" }, { b64_json: "two" });

    const result = await generateImageOpenAI(
      { type: "direct", apiKey: "k" },
      {
        prompt: "A cute orange cat sleeping on a warm windowsill at sunset!",
        mode: "generate",
        variants: 2,
      },
    );

    // First 6 words: "A cute orange cat sleeping on" -> sanitized
    // (non-[\w\s-] stripped, whitespace -> '-', lowercased, sliced to 60).
    expect(result.images).toHaveLength(2);
    for (const img of result.images) {
      expect(img.title).toBe("a-cute-orange-cat-sleeping-on");
    }
  });

  test("title uses the whole prompt when it has fewer than 6 words", async () => {
    fakeResponse = imageResponse({ b64_json: "x" });

    const result = await generateImageOpenAI(
      { type: "direct", apiKey: "k" },
      { prompt: "tiny dog", mode: "generate" },
    );

    expect(result.images[0].title).toBe("tiny-dog");
  });

  test("entries without b64_json are skipped", async () => {
    fakeResponse = imageResponse(
      { b64_json: "present" },
      { b64_json: undefined },
      {},
    );

    const result = await generateImageOpenAI(
      { type: "direct", apiKey: "k" },
      { prompt: "test", mode: "generate" },
    );

    expect(result.images).toHaveLength(1);
    expect(result.images[0].dataBase64).toBe("present");
  });

  test("empty data array returns no images", async () => {
    fakeResponse = { data: [] };

    const result = await generateImageOpenAI(
      { type: "direct", apiKey: "k" },
      { prompt: "test", mode: "generate" },
    );

    expect(result.images).toHaveLength(0);
    expect(result.text).toBeUndefined();
    expect(result.resolvedModel).toBe("gpt-image-2");
  });
});

describe("mapOpenAIError", () => {
  test("maps 400 status to bad request message", () => {
    const msg = mapOpenAIError(
      new OpenAI.APIError(400, undefined, "bad", new Headers()),
    );
    expect(msg).toContain("invalid");
  });

  test("maps 401 status to auth message", () => {
    const msg = mapOpenAIError(
      new OpenAI.APIError(401, undefined, "unauth", new Headers()),
    );
    expect(msg).toContain("Authentication");
  });

  test("maps 403 status to auth message", () => {
    const msg = mapOpenAIError(
      new OpenAI.APIError(403, undefined, "forbidden", new Headers()),
    );
    expect(msg).toContain("Authentication");
  });

  test("maps 429 status to rate limit message", () => {
    const msg = mapOpenAIError(
      new OpenAI.APIError(429, undefined, "limit", new Headers()),
    );
    expect(msg).toContain("Rate limit");
  });

  test("maps 402 status to a non-retryable out-of-credits message", () => {
    const msg = mapOpenAIError(
      new OpenAI.APIError(402, undefined, "payment required", new Headers()),
    );
    expect(msg).toContain("out of credits");
    expect(msg).not.toContain("Please try again");
  });

  test("maps insufficient_quota (reported as 429) to out-of-credits message", () => {
    const msg = mapOpenAIError(
      new OpenAI.APIError(
        429,
        undefined,
        "You exceeded your current quota, please check your plan and billing details. (insufficient_quota)",
        new Headers(),
      ),
    );
    expect(msg).toContain("out of credits");
    expect(msg).not.toContain("Rate limit");
  });

  test("maps 500 status to server error message", () => {
    const msg = mapOpenAIError(
      new OpenAI.APIError(500, undefined, "internal", new Headers()),
    );
    expect(msg).toContain("temporarily unavailable");
  });

  test("maps generic Error to message", () => {
    const msg = mapOpenAIError(new Error("network fail"));
    expect(msg).toContain("network fail");
  });

  test("maps unknown error to generic message", () => {
    const msg = mapOpenAIError("something");
    expect(msg).toContain("unexpected error");
  });
});
