import { canRunDatabaseStartupTasks } from "../persistence/db-startup.js";
import { getLogger } from "../util/logger.js";
import { seedOAuthProviders } from "./seed-providers.js";

const log = getLogger("oauth");

export function startOAuthProviders(): void {
  if (!canRunDatabaseStartupTasks()) {
    return;
  }
  try {
    seedOAuthProviders();
  } catch (err) {
    log.warn({ err }, "OAuth provider seeding failed. Continuing startup.");
  }
}
