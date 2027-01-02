import { afterEach, beforeEach } from "bun:test";

import { LocalEmbeddingBackend } from "../../persistence/embeddings/embedding-local.js";

/** Shutdown permanently closes every registered model. Keep unrelated workers out of its reach. */
export function useIsolatedEmbeddingWorkers(): void {
  const registry = LocalEmbeddingBackend["byModel"];
  let saved: Map<string, LocalEmbeddingBackend> | undefined;
  beforeEach(() => {
    saved = new Map(registry);
    registry.clear();
  });
  afterEach(() => {
    if (!saved) {
      return;
    }
    registry.clear();
    for (const [model, backend] of saved) {
      registry.set(model, backend);
    }
    saved = undefined;
  });
}
