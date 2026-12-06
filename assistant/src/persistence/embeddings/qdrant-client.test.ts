import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { applyNestedDefaults } from "../../config/loader.js";
import { AssistantConfig } from "../../config/schema.js";
import { resolveQdrantUrl } from "./qdrant-client.js";
import { stripLegacySparseSuffix } from "./qdrant-client.js";

const DEFAULT_CONFIG: AssistantConfig = applyNestedDefaults({});

describe("resolveQdrantUrl", () => {
  const savedPort = process.env.QDRANT_HTTP_PORT;
  const savedUrl = process.env.QDRANT_URL;

  beforeEach(() => {
    delete process.env.QDRANT_HTTP_PORT;
    delete process.env.QDRANT_URL;
  });

  afterEach(() => {
    if (savedPort === undefined) {
      delete process.env.QDRANT_HTTP_PORT;
    } else {
      process.env.QDRANT_HTTP_PORT = savedPort;
    }
    if (savedUrl === undefined) {
      delete process.env.QDRANT_URL;
    } else {
      process.env.QDRANT_URL = savedUrl;
    }
  });

  test("falls back to config when no env vars are set", () => {
    expect(resolveQdrantUrl(DEFAULT_CONFIG)).toBe("http://127.0.0.1:6333");
  });

  test("honours QDRANT_URL when set", () => {
    process.env.QDRANT_URL = "http://qdrant.example.com:6333";
    expect(resolveQdrantUrl(DEFAULT_CONFIG)).toBe(
      "http://qdrant.example.com:6333",
    );
  });

  test("QDRANT_HTTP_PORT wins over QDRANT_URL", () => {
    process.env.QDRANT_URL = "http://qdrant.example.com:6333";
    process.env.QDRANT_HTTP_PORT = "20200";
    expect(resolveQdrantUrl(DEFAULT_CONFIG)).toBe("http://127.0.0.1:20200");
  });

  test("QDRANT_HTTP_PORT wins over config default", () => {
    process.env.QDRANT_HTTP_PORT = "20200";
    expect(resolveQdrantUrl(DEFAULT_CONFIG)).toBe("http://127.0.0.1:20200");
  });

  test("respects a non-default config URL when no env is set", () => {
    const config: AssistantConfig = {
      ...DEFAULT_CONFIG,
      memory: {
        ...DEFAULT_CONFIG.memory,
        qdrant: {
          ...DEFAULT_CONFIG.memory.qdrant,
          url: "http://custom-host:9999",
        },
      },
    };
    expect(resolveQdrantUrl(config)).toBe("http://custom-host:9999");
  });
});

describe("stripLegacySparseSuffix", () => {
  test("strips a trailing :sparse-v<digit> suffix", () => {
    expect(
      stripLegacySparseSuffix("gemini:gemini-embedding-2-preview:sparse-v3"),
    ).toBe("gemini:gemini-embedding-2-preview");
  });

  test("strips multi-digit version suffixes", () => {
    expect(stripLegacySparseSuffix("openai:text-embed-3:sparse-v42")).toBe(
      "openai:text-embed-3",
    );
  });

  test("returns the input unchanged when no suffix is present", () => {
    expect(stripLegacySparseSuffix("gemini:gemini-embedding-2-preview")).toBe(
      "gemini:gemini-embedding-2-preview",
    );
  });

  test("does not strip a non-trailing :sparse-v segment", () => {
    expect(stripLegacySparseSuffix("foo:sparse-v3:bar")).toBe(
      "foo:sparse-v3:bar",
    );
  });

  test("does not strip when the version part is missing", () => {
    expect(stripLegacySparseSuffix("provider:model:sparse-v")).toBe(
      "provider:model:sparse-v",
    );
  });

  test("normalizes legacy and current sentinels to the same value", () => {
    const legacy = "gemini:gemini-embedding-2-preview:sparse-v2";
    const current = "gemini:gemini-embedding-2-preview";
    expect(stripLegacySparseSuffix(legacy)).toBe(
      stripLegacySparseSuffix(current),
    );
  });

  test("differentiates sentinels that diverge on the dense identity", () => {
    const a = "gemini:gemini-embedding-2-preview:sparse-v2";
    const b = "openai:text-embedding-3-small:sparse-v2";
    expect(stripLegacySparseSuffix(a)).not.toBe(stripLegacySparseSuffix(b));
  });
});
