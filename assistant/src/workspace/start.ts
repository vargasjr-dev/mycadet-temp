import type { StopTask } from "@mycadet/shared/lifecycle";

import { stopDatabase } from "../persistence/db-shutdown.js";
import { ensureDataDir } from "../util/layout.js";

// Own SQLite teardown before any service can open it. Migrations run later
// so HTTP can serve health probes and will drain before SQLite closes.
export function startWorkspace(): StopTask {
  ensureDataDir();
  return stopDatabase;
}
