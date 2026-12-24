import { afterEach, beforeEach } from "bun:test";

import { z } from "zod";

import { clearEmbeddingBackendCache } from "../../persistence/embeddings/embedding-backend.js";
import { EMBEDDING_DIMENSION_PROBE_TEXT } from "../../persistence/embeddings/embedding-types.js";
import { mockHttp } from "../requests-mock.js";
import { useMemorySecureKeyMap } from "./secure-keys.js";

export const embeddingConfig = {
  embeddings: {
    provider: "custom" as const,
    customModel: "test-model",
    baseUrl: "https://embedding.test/v1",
  },
  qdrant: { vectorSize: 3 },
};

export function useEmbeddingRequests(
  options: {
    failure?: (probe: boolean) => Error | null;
    dimension?: () => number;
    vectors?: (inputs: string[]) => number[][];
  } = {},
) {
  useMemorySecureKeyMap();
  const requests: string[][] = [];
  beforeEach(() => {
    clearEmbeddingBackendCache();
    requests.length = 0;
    mockHttp().on("embedding.test/v1/embeddings", ({ body }) => {
      const { input } = z.object({ input: z.array(z.string()) }).parse(body);
      const probe = input[0] === EMBEDDING_DIMENSION_PROBE_TEXT;
      if (!probe) {
        requests.push(input);
      }
      const failure = options.failure?.(probe);
      if (failure) {
        return Response.json(
          { error: { message: failure.message } },
          { status: 400 },
        );
      }
      const vectors = probe
        ? [Array<number>(options.dimension?.() ?? 3).fill(1)]
        : (options.vectors?.(input) ?? input.map(() => [0.1, 0.2, 0.3]));
      return {
        data: vectors.map((embedding, index) => ({
          index,
          embedding,
          object: "embedding",
        })),
      };
    });
  });
  afterEach(clearEmbeddingBackendCache);
  return requests;
}
