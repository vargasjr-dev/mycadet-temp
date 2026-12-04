import assert from "node:assert/strict";
/**
 * Process teardown reaches every local embedding worker the process owns.
 *
 * Kept in its own file: `shutdownEmbeddingBackends` latches the module into its
 * shut-down state for the rest of the process.
 */
import { expect, test } from "bun:test";

import { AssistantConfigSchema } from "../../config/schema.js";
import {
  clearEmbeddingBackendCache,
  LazyLocalEmbeddingBackend,
  selectEmbeddingBackend,
  shutdownEmbeddingBackends,
} from "./embedding-backend.js";
import { LocalEmbeddingBackend } from "./embedding-local.js";

/**
 * A backend-cache reset forgets a backend whose disposal is waiting on
 * in-flight embeds, while that backend still holds a live worker.
 */
test("shutdown reaps a busy local worker the cache has already forgotten", async () => {
  const config = AssistantConfigSchema.parse({
    memory: { embeddings: { provider: "local" } },
  });
  const { backend } = await selectEmbeddingBackend(config);
  assert(backend instanceof LazyLocalEmbeddingBackend);
  const delegate = await backend["getDelegate"]();
  assert(delegate instanceof LocalEmbeddingBackend);
  let killed = false;
  delegate["workerProc"] = {
    pid: 7201,
    exited: new Promise<number>(() => {}),
    kill() {
      killed = true;
    },
    stdin: { write: () => 0, flush: () => 0 },
    stdout: new ReadableStream(),
  };
  delegate["terminateGraceMs"] = 10;
  delegate["activeEmbeds"] = 1;

  clearEmbeddingBackendCache();
  expect(killed).toBe(false);

  await shutdownEmbeddingBackends();

  expect(killed).toBe(true);
});
