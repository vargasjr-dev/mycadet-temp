import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";

import { schema } from "../schema/index.js";
import { createOAuthTables } from "./149-oauth-tables.js";
import { migrateOAuthAppsDropProviderForeignKey } from "./394-oauth-apps-drop-provider-foreign-key.js";

test("upgrading preserves apps, credentials, uniqueness and the connection FK", () => {
  const raw = new Database(":memory:");
  try {
    const db = drizzle(raw, { schema });
    createOAuthTables(db);
    raw.exec(`
    PRAGMA foreign_keys = ON;
    INSERT INTO oauth_providers (provider_key, auth_url, token_url, base_url, created_at, updated_at)
      VALUES ('google', 'auth', 'token', 'https://www.googleapis.com', 1, 2),
        ('github','auth','token','https://proxy.example.com',1,2),
        ('custom','auth','token',NULL,1,2);
    INSERT INTO oauth_apps VALUES ('app', 'google', 'client', 'secret/path', 1, 2);
    INSERT INTO oauth_connections (id, oauth_app_id, provider_key, created_at, updated_at)
      VALUES ('conn', 'app', 'google', 1, 2);
  `);
    migrateOAuthAppsDropProviderForeignKey(db);
    migrateOAuthAppsDropProviderForeignKey(db);
    expect(
      raw
        .query("SELECT provider_key FROM oauth_providers ORDER BY provider_key")
        .all(),
    ).toEqual([{ provider_key: "custom" }, { provider_key: "github" }]);
    expect(raw.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(raw.query("SELECT * FROM oauth_apps").get()).toEqual({
      id: "app",
      provider_key: "google",
      client_id: "client",
      client_secret_credential_path: "secret/path",
      created_at: 1,
      updated_at: 2,
    });
    expect(() =>
      raw.exec(
        "INSERT INTO oauth_apps VALUES ('app2','google','client','path',1,2)",
      ),
    ).toThrow(/unique/i);
    expect(() => raw.exec("DELETE FROM oauth_apps")).toThrow(/foreign key/i);
  } finally {
    raw.close();
  }
});
