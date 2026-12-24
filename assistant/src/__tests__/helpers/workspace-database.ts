import { beforeAll } from "bun:test";

import { getDb } from "../../persistence/db-connection.js";

/** Open the preloaded DB before individual tests can switch workspace paths. */
export function useWorkspaceDatabase() {
  beforeAll(async () => {
    if (process.env.CADET_TEST_FIXTURES_DIR) {
      getDb();
      return;
    }
    // Standalone bun test runs start with an empty workspace.
    const { initializeDb } = await import("../../persistence/db-init.js");
    await initializeDb();
  }, 30_000);
}
