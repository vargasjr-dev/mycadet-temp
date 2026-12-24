import { BUILTIN_PROVIDERS } from "../../oauth/provider-catalog.js";
import { type DrizzleDb, getSqliteFrom } from "../db-connection.js";

// SQLite requires rebuilding the parent table. Leave oauth_connections and
// its foreign key intact, including while migrating workspaces with live grants.
export function migrateOAuthAppsDropProviderForeignKey(
  database: DrizzleDb,
): void {
  const raw = getSqliteFrom(database);
  if (
    !raw
      .query(
        `SELECT 1 FROM pragma_foreign_key_list('oauth_apps') WHERE "table" = 'oauth_providers'`,
      )
      .get()
  ) {
    return;
  }
  const enabled = raw
    .query("SELECT 1 FROM pragma_foreign_keys WHERE foreign_keys = 1")
    .get();
  raw.exec("PRAGMA foreign_keys = OFF");
  try {
    raw.transaction(() => {
      raw.exec(`
        CREATE TABLE oauth_apps_new (
          id TEXT PRIMARY KEY,
          provider_key TEXT NOT NULL,
          client_id TEXT NOT NULL,
          client_secret_credential_path TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO oauth_apps_new
          SELECT id, provider_key, client_id, client_secret_credential_path, created_at, updated_at
          FROM oauth_apps;
        DROP TABLE oauth_apps;
        ALTER TABLE oauth_apps_new RENAME TO oauth_apps;
        CREATE UNIQUE INDEX idx_oauth_apps_provider_client ON oauth_apps(provider_key, client_id);
      `);

      // Drop redundant copies so a future catalog URL change takes effect.
      // Keep workspace overrides and providers outside the catalog.
      const removeDefault = raw.prepare(`
        DELETE FROM oauth_providers
        WHERE provider_key = ? AND (base_url IS NULL OR base_url = ?)
      `);
      for (const provider of Object.values(BUILTIN_PROVIDERS)) {
        removeDefault.run(provider.provider, provider.baseUrl ?? null);
      }
    })();
  } finally {
    if (enabled) {
      raw.exec("PRAGMA foreign_keys = ON");
    }
  }
}
