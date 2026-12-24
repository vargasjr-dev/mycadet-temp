import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { installFastTimers } from "../../__tests__/fast-timers.js";
import { useMemorySecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
import { useTestEnv } from "../../__tests__/helpers/test-env.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import { AssistantConfigSchema } from "../../config/schema.js";
import { EMBED_BASE_DELAY_MS, embedWithRetry } from "./embed.js";
import { clearEmbeddingBackendCache } from "./embedding-backend.js";

useTestEnv("GEMINI_API_KEY");
beforeEach(() => {
  process.env.GEMINI_API_KEY = "test";
});

// Capture delays passed to abortableSleep so tests can assert retry behavior
// without depending on real clock. Exclude the 45s credential deadlines.
const sleepCalls: number[] = [];
let restoreTimers: () => void;
beforeEach(() => {
  restoreTimers = installFastTimers((ms) => {
    if (ms !== 45_000) {
      sleepCalls.push(ms);
    }
  });
});
afterEach(() => restoreTimers());

useMemorySecureKeyMap();
function serveGemini(failures: number, retryAfter?: string) {
  mockHttp().on("generativelanguage.googleapis.com", () =>
    failures-- > 0
      ? new Response("rate limited", {
          status: 429,
          headers: retryAfter ? { "retry-after": retryAfter } : {},
        })
      : { embedding: { values: [0.5, 0.6] } },
  );
}

const STUB_CONFIG = AssistantConfigSchema.parse({
  memory: {
    qdrant: { vectorSize: 2 },
    embeddings: { provider: "gemini", geminiModel: "m" },
  },
});

describe("embedWithRetry: Retry-After header", () => {
  beforeEach(() => {
    sleepCalls.length = 0;
    clearEmbeddingBackendCache();
  });

  afterEach(() => {
    clearEmbeddingBackendCache();
  });

  test("uses retryAfterMs from error as the sleep delay when present", async () => {
    const retryAfterMs = 5000;
    serveGemini(1, "5");

    await embedWithRetry(STUB_CONFIG, ["hello"]);

    expect(sleepCalls).toHaveLength(1);
    expect(sleepCalls[0]).toBe(retryAfterMs);
  });

  test("falls back to exponential backoff when retryAfterMs is absent", async () => {
    serveGemini(1);

    await embedWithRetry(STUB_CONFIG, ["hello"]);

    expect(sleepCalls).toHaveLength(1);
    expect(sleepCalls[0]).toBeGreaterThanOrEqual(EMBED_BASE_DELAY_MS / 2);
    expect(sleepCalls[0]).toBeLessThanOrEqual(EMBED_BASE_DELAY_MS);
  });

  test("retries up to EMBED_MAX_RETRIES times before throwing", async () => {
    serveGemini(4);

    await expect(embedWithRetry(STUB_CONFIG, ["hello"])).rejects.toThrow(
      "rate limited",
    );
    expect(sleepCalls).toHaveLength(3);
  });

  test("returns result without retrying on success", async () => {
    serveGemini(0);

    const result = await embedWithRetry(STUB_CONFIG, ["hello"]);

    expect(result).toEqual({
      provider: "gemini",
      model: "m",
      vectors: [[0.5, 0.6]],
    });
    expect(sleepCalls).toHaveLength(0);
  });
});
