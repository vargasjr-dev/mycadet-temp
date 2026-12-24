import { beforeAll } from "bun:test";

import { initializeDb } from "../../persistence/db-init.js";

/** Open the workspace databases seeded by the test preload, migrating on standalone runs. */
export function useWorkspaceDatabase() {
  beforeAll(async () => {
    await initializeDb();
  }, 30000);
}
