import { beforeEach } from "bun:test";

import { resolveAccessTokenKey } from "../../oauth/credential-token-resolver.js";
import { getDb } from "../../persistence/db-connection.js";
import {
  oauthApps,
  oauthConnections,
  oauthProviders,
} from "../../persistence/schema/oauth.js";
import { useMemorySecureKeys } from "./secure-keys.js";
import { useWorkspaceDatabase } from "./workspace-database.js";
export function useOAuthConnections() {
  useWorkspaceDatabase();
  const keys = useMemorySecureKeys();
  beforeEach(() => {
    getDb().delete(oauthConnections).run();
    getDb().delete(oauthApps).run();
    for (const k of Object.keys(keys)) {
      delete keys[k];
    }
  });
  function seedProvider(name: string, baseUrl?: string) {
    getDb()
      .insert(oauthProviders)
      .values({
        provider: name,
        displayLabel: name === "google" ? "Google" : name,
        description: "OAuth provider",
        authorizeUrl: "https://auth.example.com/authorize",
        tokenExchangeUrl: "https://oauth2.googleapis.com/token",
        baseUrl,
        createdAt: 1,
        updatedAt: 1,
      })
      .onConflictDoNothing()
      .run();
  }
  function app(provider: string, id: string, clientId: string) {
    const now = Date.now();
    seedProvider(provider);
    getDb()
      .insert(oauthApps)
      .values({
        id,
        provider,
        clientId,
        clientSecretCredentialPath: "oauth_app/" + id + "/client_secret",
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
  function connect(
    row: typeof oauthConnections.$inferInsert,
    token = "test-access-token",
  ) {
    getDb().insert(oauthConnections).values(row).run();
    keys[resolveAccessTokenKey(row.provider, row.id)] = token;
  }
  return { keys, app, connect, seedProvider };
}
