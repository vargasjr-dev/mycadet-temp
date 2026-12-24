import { beforeEach, describe, expect, test } from "bun:test";

import { mockHttp } from "../../__tests__/requests-mock.js";
import {
  OpenAIEmbeddingBackend,
  resolveOpenAICompatibleBaseUrl,
} from "./embedding-openai.js";

describe("resolveOpenAICompatibleBaseUrl", () => {
  test("trims and strips a trailing slash", () => {
    expect(
      resolveOpenAICompatibleBaseUrl(" https://gateway.example.com/v1/ "),
    ).toBe("https://gateway.example.com/v1");
  });

  test("accepts http localhost URLs", () => {
    expect(resolveOpenAICompatibleBaseUrl("http://127.0.0.1:4000/v1")).toBe(
      "http://127.0.0.1:4000/v1",
    );
  });

  test("rejects empty, non-http, and invalid values", () => {
    expect(resolveOpenAICompatibleBaseUrl(undefined)).toBeNull();
    expect(resolveOpenAICompatibleBaseUrl("")).toBeNull();
    expect(resolveOpenAICompatibleBaseUrl("   ")).toBeNull();
    expect(resolveOpenAICompatibleBaseUrl("not-a-url")).toBeNull();
    expect(resolveOpenAICompatibleBaseUrl("ftp://gateway.example.com/v1")).toBe(
      null,
    );
  });
});

describe("OpenAIEmbeddingBackend", () => {
  beforeEach(() => {
    mockHttp().on("/embeddings", () =>
      Response.json({ data: [{ embedding: [0.1, 0.2, 0.3] }] }),
    );
  });
  test("targets the OpenAI endpoint by default", async () => {
    const backend = new OpenAIEmbeddingBackend(
      "sk-test",
      "text-embedding-3-small",
    );
    expect(backend.provider).toBe("openai");
    await backend.embed(["hello"]);
    expect(mockHttp().lastCall()).toMatchObject({
      url: "https://api.openai.com/v1/embeddings",
      headers: { authorization: "Bearer sk-test" },
    });
  });

  test("routes custom embeddings through the supplied baseURL", async () => {
    const backend = new OpenAIEmbeddingBackend("gw-key", "embed-mistral", {
      provider: "custom",
      baseURL: "http://127.0.0.1:4000/v1",
      dimensions: 1024,
    });
    expect(backend.provider).toBe("custom");
    expect(backend.baseURL).toBe("http://127.0.0.1:4000/v1");
    const vectors = await backend.embed(["hello"]);
    expect(vectors).toEqual([[0.1, 0.2, 0.3]]);
    expect(mockHttp().calls()).toHaveLength(1);
    expect(mockHttp().lastCall()).toMatchObject({
      url: "http://127.0.0.1:4000/v1/embeddings",
      headers: { authorization: "Bearer gw-key" },
      body: {
        model: "embed-mistral",
        input: ["hello"],
        encoding_format: "float",
        dimensions: 1024,
      },
    });
  });

  test("uses a placeholder API key when the custom endpoint is keyless", async () => {
    const backend = new OpenAIEmbeddingBackend("", "text-embedding-3-small", {
      provider: "custom",
      baseURL: "http://127.0.0.1:1234/v1",
    });
    await backend.embed(["hello"]);
    expect(mockHttp().lastCall()?.headers.authorization).toBe(
      "Bearer not-needed",
    );
  });

  test("omits dimensions when they are not configured", async () => {
    const backend = new OpenAIEmbeddingBackend(
      "sk-test",
      "text-embedding-3-small",
    );
    await backend.embed(["hello"]);
    expect(mockHttp().lastCall()?.body).not.toHaveProperty("dimensions");
  });
});
