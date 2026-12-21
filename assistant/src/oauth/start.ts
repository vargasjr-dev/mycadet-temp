import { canRunDatabaseStartupTasks } from "../persistence/db-startup.js";
import { getLogger } from "../util/logger.js";
import { migrateProviderBaseUrl, seedProviders } from "./oauth-store.js";
import { PROVIDER_SEED_DATA } from "./seed-providers.js";

const log = getLogger("oauth");

// Older installs used a Gmail-only default for the shared Google provider.
const STALE_GOOGLE_BASE_URL = "https://gmail.googleapis.com/gmail/v1/users/me";

export function startOAuthProviders(): void {
  if (!canRunDatabaseStartupTasks()) {
    return;
  }
  try {
    seedProviders(Object.values(PROVIDER_SEED_DATA));

    // Sync preserves custom URLs. Only replace the exact former default.
    const nextGoogleBaseUrl = PROVIDER_SEED_DATA.google.baseUrl;
    if (nextGoogleBaseUrl) {
      migrateProviderBaseUrl({
        provider: "google",
        staleBaseUrl: STALE_GOOGLE_BASE_URL,
        nextBaseUrl: nextGoogleBaseUrl,
      });
    }
  } catch (err) {
    log.warn({ err }, "OAuth provider seeding failed. Continuing startup.");
  }
}
