import { afterEach, beforeEach } from "bun:test";

import {
  finishMigrations,
  resetReadinessForTest,
} from "../../daemon/daemon-readiness.js";

// For suites that exercise daemon services without running the startup tasks.
export function useCompletedMigrations(): void {
  beforeEach(finishMigrations);
  afterEach(resetReadinessForTest);
}
