import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { useMemorySecureKeyMap } from "../__tests__/helpers/secure-keys.js";
import * as secureKeysModule from "../security/secure-keys.js";

// The REAL secure-keys module pinned to a live memory backend; the spies are
// pass-through so the storage-call assertions observe the real writes/deletes.
const secureKeyValues = useMemorySecureKeyMap();
const realSetSecureKeyAsync = secureKeysModule.setSecureKeyAsync;
const realDeleteSecureKeyAsync = secureKeysModule.deleteSecureKeyAsync;
const setSecureKeyAsync = spyOn(secureKeysModule, "setSecureKeyAsync");
const deleteSecureKeyAsync = spyOn(secureKeysModule, "deleteSecureKeyAsync");

import { resetDbForTesting } from "../__tests__/db-test-helpers.js";
import {
  getMockFetchCalls,
  mockFetch,
  resetMockFetch,
} from "../__tests__/mock-fetch.js";
import { getDb } from "../persistence/db-connection.js";
import { getSqliteFrom } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { migrateOAuthProvidersTokenAuthMethodDefault } from "../persistence/migrations/216-oauth-providers-token-auth-method.js";
import { resetTestTables } from "../persistence/raw-query.js";
import { oauthProviders } from "../persistence/schema/oauth.js";
import {
  createConnection,
  deleteApp,
  deleteConnection,
  deleteProvider,
  disconnectOAuthProvider,
  getActiveConnection,
  getActiveConnections,
  getApp,
  getAppByProviderAndClientId,
  getConnection,
  getConnectionByProvider,
  getProvider,
  isProviderConnected,
  listActiveConnectionsByProvider,
  listConnections,
  listProviders,
  registerProvider,
  updateConnection,
  updateProvider,
  upsertApp,
} from "./oauth-store.js";
import { BUILTIN_PROVIDERS } from "./provider-catalog.js";
await initializeDb();

/** Create an app linked to the given provider. Returns the app row. */
async function createTestApp(provider = "github", clientId = "client-1") {
  return await upsertApp(provider, clientId);
}

beforeEach(() => {
  // Clear OAuth tables between tests instead of full DB reset + migration.
  // Delete in FK-dependency order: connections → apps → providers.
  resetTestTables("oauth_connections", "oauth_apps", "oauth_providers");
  deleteSecureKeyAsync.mockClear();
  setSecureKeyAsync.mockClear();
  setSecureKeyAsync.mockImplementation(realSetSecureKeyAsync);
  deleteSecureKeyAsync.mockImplementation(realDeleteSecureKeyAsync);
  secureKeyValues.clear();
  resetMockFetch();
});

afterAll(() => {
  resetDbForTesting();
});

// ---------------------------------------------------------------------------
// Provider operations
// ---------------------------------------------------------------------------

describe("provider operations", () => {
  describe("built-in providers", () => {
    test("lookups, lists and app registration work without provider rows", async () => {
      expect(listProviders().map((p) => p.provider)).toEqual(
        Object.keys(BUILTIN_PROVIDERS),
      );
      for (const provider of listProviders()) {
        expect(getProvider(provider.provider)).toEqual(provider);
      }
      await upsertApp("google", "client");
      expect(getDb().select().from(oauthProviders).all()).toEqual([]);
    });

    test("custom rows coexist with built-ins and stale catalog fields are ignored", async () => {
      const google = getProvider("google")!;
      const baseUrl = "https://proxy.internal.example/google";
      getDb()
        .insert(oauthProviders)
        .values({
          ...google,
          baseUrl,
          authorizeUrl: "stale",
          defaultScopes: "[]",
        })
        .run();
      const custom = registerProvider({
        provider: "custom",
        authorizeUrl: "auth",
        tokenExchangeUrl: "token",
        defaultScopes: [],
      });
      expect(getProvider("google")).toEqual({ ...google, baseUrl });
      expect(listProviders().filter((p) => p.provider === "google")).toEqual([
        { ...google, baseUrl },
      ]);
      expect(listProviders()).toContainEqual(custom);
      expect(() =>
        registerProvider({
          provider: "google",
          authorizeUrl: "auth",
          tokenExchangeUrl: "token",
          defaultScopes: [],
        }),
      ).toThrow(/already exists/);
      await upsertApp("custom", "client");
      expect(() => deleteProvider("custom")).toThrow(/still has apps/);
    });

    test("catalog supplies Google, Twitter, and Linear with revoke config and leaves other providers null", () => {
      const google = getProvider("google");
      expect(google).toBeDefined();
      expect(google!.revokeUrl).toBe("https://oauth2.googleapis.com/revoke");
      expect(JSON.parse(google!.revokeBodyTemplate!)).toEqual({
        token: "{access_token}",
      });

      const twitter = getProvider("twitter");
      expect(twitter).toBeDefined();
      expect(twitter!.revokeUrl).toBe("https://api.x.com/2/oauth2/revoke");
      expect(JSON.parse(twitter!.revokeBodyTemplate!)).toEqual({
        token: "{access_token}",
        token_type_hint: "access_token",
        client_id: "{client_id}",
      });

      const linear = getProvider("linear");
      expect(linear).toBeDefined();
      expect(linear!.revokeUrl).toBe("https://api.linear.app/oauth/revoke");
      expect(JSON.parse(linear!.revokeBodyTemplate!)).toEqual({
        token: "{access_token}",
      });

      const slack = getProvider("slack");
      expect(slack).toBeDefined();
      expect(slack!.revokeUrl).toBeNull();
      expect(slack!.revokeBodyTemplate).toBeNull();

      const github = getProvider("github");
      expect(github).toBeDefined();
      expect(github!.revokeUrl).toBeNull();

      const outlook = getProvider("outlook");
      expect(outlook).toBeDefined();
      expect(outlook!.revokeUrl).toBeNull();
    });

    test("catalog supplies google with a host-only base URL", () => {
      const google = getProvider("google");
      expect(google!.baseUrl).toBe("https://www.googleapis.com");
    });

    test("migration 216 backfills NULL token_endpoint_auth_method to client_secret_post", () => {
      // Use raw SQLite to bypass Drizzle's NOT NULL enforcement and insert
      // a legacy-shaped row with NULL token_endpoint_auth_method.
      const db = getDb();
      const raw = getSqliteFrom(db);
      raw.exec(`
        INSERT INTO oauth_providers (
          provider_key, auth_url, token_url, token_endpoint_auth_method,
          default_scopes, scope_policy, available_scopes, scope_separator,
          requires_client_secret, created_at, updated_at
        ) VALUES (
          'legacy-null-provider',
          'https://example.com/authorize',
          'https://example.com/token',
          NULL,
          '[]',
          '{}',
          NULL,
          ' ',
          1,
          ${Date.now()},
          ${Date.now()}
        )
      `);

      // Run the migration directly
      migrateOAuthProvidersTokenAuthMethodDefault(db);

      // Verify the row was backfilled
      const row = raw
        .prepare<
          { token_endpoint_auth_method: string },
          []
        >(`SELECT token_endpoint_auth_method FROM oauth_providers WHERE provider_key = 'legacy-null-provider'`)
        .get()!;
      expect(row.token_endpoint_auth_method).toBe("client_secret_post");
    });

    test("migration 216 is idempotent — running twice on backfilled rows is a no-op", () => {
      registerProvider({
        provider: "already-set-provider",
        authorizeUrl: "https://example.com/authorize",
        tokenExchangeUrl: "https://example.com/token",
        tokenEndpointAuthMethod: "client_secret_basic",
        defaultScopes: [],
      });

      const db = getDb();
      migrateOAuthProvidersTokenAuthMethodDefault(db);
      migrateOAuthProvidersTokenAuthMethodDefault(db);

      const row = getProvider("already-set-provider");
      expect(row!.tokenEndpointAuthMethod).toBe("client_secret_basic");
    });
  });

  describe("getProvider", () => {
    test("returns the correct row", () => {
      registerProvider({
        provider: "custom-github",
        authorizeUrl: "https://github.com/authorize",
        tokenExchangeUrl: "https://github.com/token",
        defaultScopes: ["repo"],
      });

      const row = getProvider("custom-github");
      expect(row).toBeDefined();
      expect(row!.provider).toBe("custom-github");
    });

    test("returns undefined for unknown keys", () => {
      expect(getProvider("nonexistent")).toBeUndefined();
    });
  });

  describe("registerProvider", () => {
    test("creates a new row", () => {
      const row = registerProvider({
        provider: "custom-linear",
        authorizeUrl: "https://linear.app/oauth/authorize",
        tokenExchangeUrl: "https://api.linear.app/oauth/token",
        defaultScopes: ["read"],
      });

      expect(row.provider).toBe("custom-linear");
      expect(row.authorizeUrl).toBe("https://linear.app/oauth/authorize");

      const fetched = getProvider("custom-linear");
      expect(fetched).toBeDefined();
      expect(fetched!.provider).toBe("custom-linear");
    });

    test("throws for duplicate provider_key", () => {
      registerProvider({
        provider: "custom-linear",
        authorizeUrl: "https://linear.app/oauth/authorize",
        tokenExchangeUrl: "https://api.linear.app/oauth/token",
        defaultScopes: ["read"],
      });

      expect(() =>
        registerProvider({
          provider: "custom-linear",
          authorizeUrl: "https://linear.app/oauth/authorize",
          tokenExchangeUrl: "https://api.linear.app/oauth/token",
          defaultScopes: ["read"],
        }),
      ).toThrow(/already exists.*linear/);
    });

    test("persists scopeSeparator and round-trips via getProvider", () => {
      registerProvider({
        provider: "custom-linear",
        authorizeUrl: "https://linear.app/oauth/authorize",
        tokenExchangeUrl: "https://api.linear.app/oauth/token",
        defaultScopes: ["read"],

        scopeSeparator: ";",
      });

      const fetched = getProvider("custom-linear");
      expect(fetched).toBeDefined();
      expect(fetched!.scopeSeparator).toBe(";");
    });

    test("scopeSeparator defaults to ' ' when omitted", () => {
      registerProvider({
        provider: "custom-linear",
        authorizeUrl: "https://linear.app/oauth/authorize",
        tokenExchangeUrl: "https://api.linear.app/oauth/token",
        defaultScopes: ["read"],
      });

      const fetched = getProvider("custom-linear");
      expect(fetched).toBeDefined();
      expect(fetched!.scopeSeparator).toBe(" ");
    });

    test("persists refreshUrl and round-trips via getProvider", () => {
      registerProvider({
        provider: "custom-linear",
        authorizeUrl: "https://linear.app/oauth/authorize",
        tokenExchangeUrl: "https://api.linear.app/oauth/token",
        refreshUrl: "https://api.linear.app/oauth/refresh",
        defaultScopes: ["read"],
      });

      const fetched = getProvider("custom-linear");
      expect(fetched).toBeDefined();
      expect(fetched!.refreshUrl).toBe("https://api.linear.app/oauth/refresh");
    });

    test("refreshUrl defaults to null when omitted", () => {
      registerProvider({
        provider: "custom-linear",
        authorizeUrl: "https://linear.app/oauth/authorize",
        tokenExchangeUrl: "https://api.linear.app/oauth/token",
        defaultScopes: ["read"],
      });

      const fetched = getProvider("custom-linear");
      expect(fetched).toBeDefined();
      expect(fetched!.refreshUrl).toBeNull();
    });

    test("persists revokeUrl and revokeBodyTemplate and round-trips via getProvider", () => {
      registerProvider({
        provider: "custom-linear",
        authorizeUrl: "https://linear.app/oauth/authorize",
        tokenExchangeUrl: "https://api.linear.app/oauth/token",
        revokeUrl: "https://api.linear.app/oauth/revoke",
        revokeBodyTemplate: { token: "{access_token}" },
        defaultScopes: ["read"],
      });

      const fetched = getProvider("custom-linear");
      expect(fetched).toBeDefined();
      expect(fetched!.revokeUrl).toBe("https://api.linear.app/oauth/revoke");
      expect(JSON.parse(fetched!.revokeBodyTemplate!)).toEqual({
        token: "{access_token}",
      });
    });

    test("applies client_secret_post default when tokenEndpointAuthMethod is omitted", () => {
      const row = registerProvider({
        provider: "custom-default-test",
        authorizeUrl: "https://example.com/authorize",
        tokenExchangeUrl: "https://example.com/token",
        defaultScopes: [],

        // Note: tokenEndpointAuthMethod intentionally omitted
      });
      expect(row.tokenEndpointAuthMethod).toBe("client_secret_post");

      const fetched = getProvider("custom-default-test");
      expect(fetched!.tokenEndpointAuthMethod).toBe("client_secret_post");
    });

    test("preserves explicit client_secret_basic when registering a provider", () => {
      const row = registerProvider({
        provider: "custom-basic-test",
        authorizeUrl: "https://example.com/authorize",
        tokenExchangeUrl: "https://example.com/token",
        defaultScopes: [],

        tokenEndpointAuthMethod: "client_secret_basic",
      });
      expect(row.tokenEndpointAuthMethod).toBe("client_secret_basic");
    });

    test("defaults tokenExchangeBodyFormat to 'form' when omitted", () => {
      const row = registerProvider({
        provider: "no-body-format-test",
        authorizeUrl: "https://example.com/authorize",
        tokenExchangeUrl: "https://example.com/token",
        defaultScopes: [],

        // Note: tokenExchangeBodyFormat intentionally omitted
      });
      expect(row.tokenExchangeBodyFormat).toBe("form");

      const fetched = getProvider("no-body-format-test");
      expect(fetched!.tokenExchangeBodyFormat).toBe("form");
    });

    test("persists explicit tokenExchangeBodyFormat 'json' when registering a provider", () => {
      const row = registerProvider({
        provider: "json-body-format-test",
        authorizeUrl: "https://example.com/authorize",
        tokenExchangeUrl: "https://example.com/token",
        defaultScopes: [],

        tokenExchangeBodyFormat: "json",
      });
      expect(row.tokenExchangeBodyFormat).toBe("json");
    });

    test("stores logoUrl when provided", () => {
      registerProvider({
        provider: "custom-notion",
        authorizeUrl: "https://api.notion.com/v1/oauth/authorize",
        tokenExchangeUrl: "https://api.notion.com/v1/oauth/token",
        defaultScopes: ["read"],

        logoUrl: "https://cdn.simpleicons.org/notion",
      });

      const fetched = getProvider("custom-notion");
      expect(fetched).toBeDefined();
      expect(fetched!.logoUrl).toBe("https://cdn.simpleicons.org/notion");
    });

    test("defaults logoUrl to null when omitted", () => {
      registerProvider({
        provider: "custom-linear",
        authorizeUrl: "https://linear.app/oauth/authorize",
        tokenExchangeUrl: "https://api.linear.app/oauth/token",
        defaultScopes: ["read"],
      });

      const fetched = getProvider("custom-linear");
      expect(fetched).toBeDefined();
      expect(fetched!.logoUrl).toBeNull();
    });
  });

  describe("updateProvider", () => {
    test("updates scopeSeparator on an existing row", () => {
      registerProvider({
        provider: "custom-github",
        authorizeUrl: "https://github.com/authorize",
        tokenExchangeUrl: "https://github.com/token",
        defaultScopes: ["repo"],
      });

      const before = getProvider("custom-github");
      expect(before!.scopeSeparator).toBe(" ");

      const updated = updateProvider("custom-github", { scopeSeparator: "," });
      expect(updated).toBeDefined();
      expect(updated!.scopeSeparator).toBe(",");

      const fetched = getProvider("custom-github");
      expect(fetched!.scopeSeparator).toBe(",");
    });

    test("coerces empty-string scopeSeparator to default ' '", () => {
      // An empty separator would join scopes into a single concatenated token
      // (e.g. ["read","write"].join("") === "readwrite") which is never a
      // valid OAuth authorize URL value. Coerce to the default.
      registerProvider({
        provider: "custom-github",
        authorizeUrl: "https://github.com/authorize",
        tokenExchangeUrl: "https://github.com/token",
        defaultScopes: ["repo"],

        scopeSeparator: ",",
      });

      expect(getProvider("custom-github")!.scopeSeparator).toBe(",");

      const updated = updateProvider("custom-github", { scopeSeparator: "" });
      expect(updated).toBeDefined();
      expect(updated!.scopeSeparator).toBe(" ");
      expect(getProvider("custom-github")!.scopeSeparator).toBe(" ");
    });

    test("sets refreshUrl on an existing row where it was previously null", () => {
      registerProvider({
        provider: "custom-github",
        authorizeUrl: "https://github.com/authorize",
        tokenExchangeUrl: "https://github.com/token",
        defaultScopes: ["repo"],
      });

      const before = getProvider("custom-github");
      expect(before!.refreshUrl).toBeNull();

      const updated = updateProvider("custom-github", {
        refreshUrl: "https://github.com/login/oauth/refresh",
      });
      expect(updated).toBeDefined();
      expect(updated!.refreshUrl).toBe(
        "https://github.com/login/oauth/refresh",
      );

      const fetched = getProvider("custom-github");
      expect(fetched!.refreshUrl).toBe(
        "https://github.com/login/oauth/refresh",
      );
    });

    test("leaves refreshUrl unchanged when not passed to updateProvider", () => {
      registerProvider({
        provider: "custom-github",
        authorizeUrl: "https://github.com/authorize",
        tokenExchangeUrl: "https://github.com/token",
        refreshUrl: "https://github.com/login/oauth/refresh",
        defaultScopes: ["repo"],
      });

      expect(getProvider("custom-github")!.refreshUrl).toBe(
        "https://github.com/login/oauth/refresh",
      );

      // Update a different field — refreshUrl should be left alone.
      const updated = updateProvider("custom-github", {
        displayLabel: "GitHub (updated)",
      });
      expect(updated).toBeDefined();
      expect(updated!.refreshUrl).toBe(
        "https://github.com/login/oauth/refresh",
      );
      expect(updated!.displayLabel).toBe("GitHub (updated)");
    });

    test("sets revokeUrl on an existing row where it was previously null", () => {
      registerProvider({
        provider: "custom-github",
        authorizeUrl: "https://github.com/authorize",
        tokenExchangeUrl: "https://github.com/token",
        defaultScopes: ["repo"],
      });

      const before = getProvider("custom-github");
      expect(before!.revokeUrl).toBeNull();

      const updated = updateProvider("custom-github", {
        revokeUrl: "https://github.com/login/oauth/revoke",
      });
      expect(updated).toBeDefined();
      expect(updated!.revokeUrl).toBe("https://github.com/login/oauth/revoke");

      const fetched = getProvider("custom-github");
      expect(fetched!.revokeUrl).toBe("https://github.com/login/oauth/revoke");
    });

    test("sets revokeBodyTemplate on an existing row and JSON round-trips", () => {
      registerProvider({
        provider: "custom-github",
        authorizeUrl: "https://github.com/authorize",
        tokenExchangeUrl: "https://github.com/token",
        defaultScopes: ["repo"],
      });

      const before = getProvider("custom-github");
      expect(before!.revokeBodyTemplate).toBeNull();

      const updated = updateProvider("custom-github", {
        revokeBodyTemplate: {
          token: "{access_token}",
          client_id: "{client_id}",
        },
      });
      expect(updated).toBeDefined();
      expect(JSON.parse(updated!.revokeBodyTemplate!)).toEqual({
        token: "{access_token}",
        client_id: "{client_id}",
      });

      const fetched = getProvider("custom-github");
      expect(JSON.parse(fetched!.revokeBodyTemplate!)).toEqual({
        token: "{access_token}",
        client_id: "{client_id}",
      });
    });

    test("leaves revokeUrl and revokeBodyTemplate unchanged when not passed to updateProvider", () => {
      registerProvider({
        provider: "custom-github",
        authorizeUrl: "https://github.com/authorize",
        tokenExchangeUrl: "https://github.com/token",
        revokeUrl: "https://github.com/login/oauth/revoke",
        revokeBodyTemplate: { token: "{access_token}" },
        defaultScopes: ["repo"],
      });

      expect(getProvider("custom-github")!.revokeUrl).toBe(
        "https://github.com/login/oauth/revoke",
      );
      expect(
        JSON.parse(getProvider("custom-github")!.revokeBodyTemplate!),
      ).toEqual({
        token: "{access_token}",
      });

      // Update a different field — revoke fields should be left alone.
      const updated = updateProvider("custom-github", {
        displayLabel: "GitHub (updated)",
      });
      expect(updated).toBeDefined();
      expect(updated!.revokeUrl).toBe("https://github.com/login/oauth/revoke");
      expect(JSON.parse(updated!.revokeBodyTemplate!)).toEqual({
        token: "{access_token}",
      });
      expect(updated!.displayLabel).toBe("GitHub (updated)");
    });

    test("coerces empty string tokenEndpointAuthMethod to client_secret_post", () => {
      registerProvider({
        provider: "update-empty-test",
        authorizeUrl: "https://example.com/authorize",
        tokenExchangeUrl: "https://example.com/token",
        tokenEndpointAuthMethod: "client_secret_basic",
        defaultScopes: [],
      });

      expect(getProvider("update-empty-test")!.tokenEndpointAuthMethod).toBe(
        "client_secret_basic",
      );

      const updated = updateProvider("update-empty-test", {
        tokenEndpointAuthMethod: "",
      });
      expect(updated).toBeDefined();
      expect(updated!.tokenEndpointAuthMethod).toBe("client_secret_post");

      const row = getProvider("update-empty-test");
      expect(row!.tokenEndpointAuthMethod).toBe("client_secret_post");
    });

    test("coerces empty string tokenExchangeBodyFormat to 'form'", () => {
      registerProvider({
        provider: "update-empty-body-format-test",
        authorizeUrl: "https://example.com/authorize",
        tokenExchangeUrl: "https://example.com/token",
        tokenExchangeBodyFormat: "json",
        defaultScopes: [],
      });

      expect(
        getProvider("update-empty-body-format-test")!.tokenExchangeBodyFormat,
      ).toBe("json");

      const updated = updateProvider("update-empty-body-format-test", {
        tokenExchangeBodyFormat: "",
      });
      expect(updated).toBeDefined();
      expect(updated!.tokenExchangeBodyFormat).toBe("form");

      const row = getProvider("update-empty-body-format-test");
      expect(row!.tokenExchangeBodyFormat).toBe("form");
    });

    test("sets logoUrl on an existing row where it was previously null", () => {
      registerProvider({
        provider: "custom-linear",
        authorizeUrl: "https://linear.app/oauth/authorize",
        tokenExchangeUrl: "https://api.linear.app/oauth/token",
        defaultScopes: ["read"],
      });

      expect(getProvider("custom-linear")!.logoUrl).toBeNull();

      const updated = updateProvider("custom-linear", {
        logoUrl: "https://cdn.simpleicons.org/linear",
      });
      expect(updated).toBeDefined();
      expect(updated!.logoUrl).toBe("https://cdn.simpleicons.org/linear");

      const fetched = getProvider("custom-linear");
      expect(fetched!.logoUrl).toBe("https://cdn.simpleicons.org/linear");
    });

    test("clears logoUrl when passed null", () => {
      registerProvider({
        provider: "custom-notion",
        authorizeUrl: "https://api.notion.com/v1/oauth/authorize",
        tokenExchangeUrl: "https://api.notion.com/v1/oauth/token",
        defaultScopes: ["read"],

        logoUrl: "https://cdn.simpleicons.org/notion",
      });

      expect(getProvider("custom-notion")!.logoUrl).toBe(
        "https://cdn.simpleicons.org/notion",
      );

      const updated = updateProvider("custom-notion", { logoUrl: null });
      expect(updated).toBeDefined();
      expect(updated!.logoUrl).toBeNull();

      expect(getProvider("custom-notion")!.logoUrl).toBeNull();
    });

    test("leaves logoUrl unchanged when not passed to updateProvider", () => {
      registerProvider({
        provider: "custom-notion",
        authorizeUrl: "https://api.notion.com/v1/oauth/authorize",
        tokenExchangeUrl: "https://api.notion.com/v1/oauth/token",
        defaultScopes: ["read"],

        logoUrl: "https://cdn.simpleicons.org/notion",
      });

      expect(getProvider("custom-notion")!.logoUrl).toBe(
        "https://cdn.simpleicons.org/notion",
      );

      // Update a different field — logoUrl should be left alone.
      const updated = updateProvider("custom-notion", {
        displayLabel: "Notion (updated)",
      });
      expect(updated).toBeDefined();
      expect(updated!.logoUrl).toBe("https://cdn.simpleicons.org/notion");
      expect(updated!.displayLabel).toBe("Notion (updated)");
    });
  });

  describe("scopeSeparator empty-string coercion", () => {
    test("registerProvider coerces empty-string scopeSeparator to ' '", () => {
      registerProvider({
        provider: "custom-linear",
        authorizeUrl: "https://linear.app/oauth/authorize",
        tokenExchangeUrl: "https://api.linear.app/oauth/token",
        defaultScopes: ["read"],

        scopeSeparator: "",
      });

      const row = getProvider("custom-linear");
      expect(row!.scopeSeparator).toBe(" ");
    });
  });
});

// ---------------------------------------------------------------------------
// App operations
// ---------------------------------------------------------------------------

describe("app operations", () => {
  describe("upsertApp", () => {
    test("creates a new app and returns it with a UUID", async () => {
      const app = await upsertApp("github", "client-abc");

      expect(app.id).toBeTruthy();
      // UUID v4 format check
      expect(app.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(app.provider).toBe("github");
      expect(app.clientId).toBe("client-abc");
      expect(app.createdAt).toBeGreaterThan(0);
      expect(app.updatedAt).toBeGreaterThan(0);
    });

    test("returns the existing app when called again with same (provider, clientId)", async () => {
      const first = await upsertApp("github", "client-abc");
      const second = await upsertApp("github", "client-abc");

      expect(second.id).toBe(first.id);
      expect(second.createdAt).toBe(first.createdAt);
    });

    test("stores clientSecret in secure storage on new app creation", async () => {
      const app = await upsertApp("github", "client-abc", {
        clientSecretValue: "my-secret",
      });

      expect(setSecureKeyAsync).toHaveBeenCalledTimes(1);
      expect(setSecureKeyAsync).toHaveBeenCalledWith(
        `oauth_app/${app.id}/client_secret`,
        "my-secret",
      );
      expect(app.clientSecretCredentialPath).toBe(
        `oauth_app/${app.id}/client_secret`,
      );
    });

    test("stores clientSecret in secure storage when upserting an existing app", async () => {
      const first = await upsertApp("github", "client-abc");
      setSecureKeyAsync.mockClear();

      await upsertApp("github", "client-abc", {
        clientSecretValue: "updated-secret",
      });

      expect(setSecureKeyAsync).toHaveBeenCalledTimes(1);
      expect(setSecureKeyAsync).toHaveBeenCalledWith(
        first.clientSecretCredentialPath,
        "updated-secret",
      );
    });

    test("throws when setSecureKeyAsync returns false", async () => {
      setSecureKeyAsync.mockResolvedValueOnce(false);

      await expect(
        upsertApp("github", "client-abc", { clientSecretValue: "bad-secret" }),
      ).rejects.toThrow("Failed to store client_secret in secure storage");
    });

    test("accepts clientSecretCredentialPath and verifies existence", async () => {
      secureKeyValues.set("custom/path", "stored-secret");

      const app = await upsertApp("github", "client-abc", {
        clientSecretCredentialPath: "custom/path",
      });

      expect(app.clientSecretCredentialPath).toBe("custom/path");
      // Should not have called setSecureKeyAsync since we only provided a path
      expect(setSecureKeyAsync).not.toHaveBeenCalled();
    });

    test("throws when clientSecretCredentialPath points to nonexistent secret", async () => {
      await expect(
        upsertApp("github", "client-abc", {
          clientSecretCredentialPath: "nonexistent/path",
        }),
      ).rejects.toThrow("No secret found at credential path: nonexistent/path");
    });

    test("throws when both clientSecretValue and clientSecretCredentialPath are provided", async () => {
      await expect(
        upsertApp("github", "client-abc", {
          clientSecretValue: "my-secret",
          clientSecretCredentialPath: "custom/path",
        }),
      ).rejects.toThrow(
        "Cannot provide both clientSecretValue and clientSecretCredentialPath",
      );
    });

    test("records default clientSecretCredentialPath when neither value nor path is provided", async () => {
      const app = await upsertApp("github", "client-abc");

      expect(app.clientSecretCredentialPath).toBe(
        `oauth_app/${app.id}/client_secret`,
      );
    });

    test("updates clientSecretCredentialPath on existing row when path is provided", async () => {
      const first = await upsertApp("github", "client-abc");
      expect(first.clientSecretCredentialPath).toBe(
        `oauth_app/${first.id}/client_secret`,
      );

      secureKeyValues.set("new/custom/path", "stored-secret");
      const updated = await upsertApp("github", "client-abc", {
        clientSecretCredentialPath: "new/custom/path",
      });

      expect(updated.id).toBe(first.id);
      expect(updated.clientSecretCredentialPath).toBe("new/custom/path");
    });
  });

  describe("getApp", () => {
    test("returns the correct row by id", async () => {
      const app = await createTestApp("github", "client-1");
      const fetched = getApp(app.id);

      expect(fetched).toBeDefined();
      expect(fetched!.id).toBe(app.id);
      expect(fetched!.provider).toBe("github");
      expect(fetched!.clientId).toBe("client-1");
    });

    test("returns undefined for unknown id", () => {
      expect(getApp("nonexistent-id")).toBeUndefined();
    });
  });

  describe("getAppByProviderAndClientId", () => {
    test("returns the correct row", async () => {
      const app = await createTestApp("github", "client-1");
      const fetched = getAppByProviderAndClientId("github", "client-1");

      expect(fetched).toBeDefined();
      expect(fetched!.id).toBe(app.id);
    });

    test("returns undefined for unknown combination", () => {
      expect(
        getAppByProviderAndClientId("github", "nonexistent"),
      ).toBeUndefined();
    });
  });

  describe("deleteApp", () => {
    test("removes the row and returns true", async () => {
      const app = await createTestApp("github", "client-1");
      const deleted = await deleteApp(app.id);

      expect(deleted).toBe(true);
      expect(getApp(app.id)).toBeUndefined();
    });

    test("cleans up client_secret from secure storage using stored path", async () => {
      const app = await createTestApp("github", "client-1");
      deleteSecureKeyAsync.mockClear();

      await deleteApp(app.id);

      expect(deleteSecureKeyAsync).toHaveBeenCalledWith(
        app.clientSecretCredentialPath,
      );
    });

    test("uses custom clientSecretCredentialPath when deleting", async () => {
      secureKeyValues.set("custom/secret/path", "the-secret");
      const app = await upsertApp("github", "client-1", {
        clientSecretCredentialPath: "custom/secret/path",
      });
      deleteSecureKeyAsync.mockClear();

      await deleteApp(app.id);

      expect(deleteSecureKeyAsync).toHaveBeenCalledWith("custom/secret/path");
    });

    test("returns false for nonexistent id", async () => {
      expect(await deleteApp("nonexistent-id")).toBe(false);
    });

    test("throws when deleteSecureKeyAsync returns error", async () => {
      const app = await createTestApp("github", "client-1");
      deleteSecureKeyAsync.mockResolvedValueOnce("error");

      await expect(deleteApp(app.id)).rejects.toThrow(
        /failed to remove client_secret from secure storage/i,
      );

      // DB row should already be deleted (delete happens before secure key cleanup)
      expect(getApp(app.id)).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// Connection operations
// ---------------------------------------------------------------------------

describe("connection operations", () => {
  describe("createConnection", () => {
    test("creates a row with status='active'", async () => {
      const app = await createTestApp("github", "client-1");
      const conn = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo", "user"],
        hasRefreshToken: true,
        accountInfo: "user@example.com",
        label: "Primary GitHub",
        metadata: { login: "octocat" },
      });

      expect(conn.id).toBeTruthy();
      expect(conn.oauthAppId).toBe(app.id);
      expect(conn.provider).toBe("github");
      expect(conn.status).toBe("active");
      expect(JSON.parse(conn.grantedScopes)).toEqual(["repo", "user"]);
      expect(conn.hasRefreshToken).toBe(1);
      expect(conn.accountInfo).toBe("user@example.com");
      expect(conn.label).toBe("Primary GitHub");
      expect(JSON.parse(conn.metadata!)).toEqual({ login: "octocat" });
      expect(conn.createdAt).toBeGreaterThan(0);
    });
  });

  describe("getConnection", () => {
    test("returns the correct row", async () => {
      const app = await createTestApp("github", "client-1");
      const conn = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      const fetched = getConnection(conn.id);
      expect(fetched).toBeDefined();
      expect(fetched!.id).toBe(conn.id);
      expect(fetched!.provider).toBe("github");
    });

    test("returns undefined for unknown id", () => {
      expect(getConnection("nonexistent-id")).toBeUndefined();
    });
  });

  describe("getActiveConnection", () => {
    test("returns the most recent active connection with no filters", async () => {
      const app = await createTestApp("github", "client-1");

      createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
        createdAt: 1000,
      });

      const conn2 = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo", "user"],
        hasRefreshToken: true,
        createdAt: 2000,
      });

      const result = getActiveConnection("github");
      expect(result).toBeDefined();
      expect(result!.id).toBe(conn2.id);
    });

    test("narrows by account when provided", async () => {
      const app = await createTestApp("github", "client-1");

      const conn1 = createConnection({
        oauthAppId: app.id,
        provider: "github",
        accountInfo: "user1@example.com",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
        createdAt: 1000,
      });

      createConnection({
        oauthAppId: app.id,
        provider: "github",
        accountInfo: "user2@example.com",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
        createdAt: 2000,
      });

      const result = getActiveConnection("github", {
        account: "user1@example.com",
      });
      expect(result).toBeDefined();
      expect(result!.id).toBe(conn1.id);
    });

    test("narrows by clientId when provided", async () => {
      const app1 = await createTestApp("github", "client-a");
      const app2 = await createTestApp("github", "client-b");

      const conn1 = createConnection({
        oauthAppId: app1.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
        createdAt: 1000,
      });

      createConnection({
        oauthAppId: app2.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
        createdAt: 2000,
      });

      const result = getActiveConnection("github", { clientId: "client-a" });
      expect(result).toBeDefined();
      expect(result!.id).toBe(conn1.id);
    });

    test("returns undefined when clientId has no matching app", async () => {
      const app = await createTestApp("github", "client-1");

      createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      const result = getActiveConnection("github", {
        clientId: "nonexistent",
      });
      expect(result).toBeUndefined();
    });

    test("skips revoked connections", async () => {
      const app = await createTestApp("github", "client-1");

      const conn = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });
      updateConnection(conn.id, { status: "revoked" });

      const result = getActiveConnection("github");
      expect(result).toBeUndefined();
    });

    test("returns undefined when no connections exist", () => {
      expect(getActiveConnection("github")).toBeUndefined();
    });
  });

  describe("getActiveConnections account selectors", () => {
    test("selects an unlabelled connection by its exact ID", async () => {
      const app = await createTestApp("github", "client-1");
      const selected = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
        createdAt: 1000,
      });
      createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
        createdAt: 2000,
      });

      expect(selected.accountInfo).toBeNull();
      expect(getActiveConnections("github", { account: selected.id })).toEqual([
        selected,
      ]);
      expect(getActiveConnection("github", { account: selected.id })?.id).toBe(
        selected.id,
      );
      expect(
        getActiveConnections("github", { account: selected.id.slice(0, -1) }),
      ).toEqual([]);
    });

    test("prefers matching labels over an ID while preserving newest-first order", async () => {
      const app = await createTestApp("github", "client-1");
      const idMatch = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
        createdAt: 3000,
      });
      const olderLabelMatch = createConnection({
        oauthAppId: app.id,
        provider: "github",
        accountInfo: idMatch.id,
        grantedScopes: ["repo"],
        hasRefreshToken: false,
        createdAt: 1000,
      });
      const newerLabelMatch = createConnection({
        oauthAppId: app.id,
        provider: "github",
        accountInfo: idMatch.id,
        grantedScopes: ["repo"],
        hasRefreshToken: false,
        createdAt: 2000,
      });

      expect(getActiveConnections("github", { account: idMatch.id })).toEqual([
        newerLabelMatch,
        olderLabelMatch,
      ]);
    });

    test("keeps ID fallback inside provider, client and active-status filters", async () => {
      const app = await createTestApp("github", "client-1");
      const otherApp = await createTestApp("github", "client-2");
      await createTestApp("google", "client-1");
      const selected = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });
      const labelMatch = createConnection({
        oauthAppId: otherApp.id,
        provider: "github",
        accountInfo: selected.id,
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      expect(
        getActiveConnections("github", {
          account: selected.id,
          clientId: "client-1",
        }),
      ).toEqual([selected]);
      expect(
        getActiveConnections("github", {
          account: selected.id,
          clientId: "client-2",
        }),
      ).toEqual([labelMatch]);
      expect(
        getActiveConnections("github", {
          account: labelMatch.id,
          clientId: "client-1",
        }),
      ).toEqual([]);
      expect(getActiveConnections("google", { account: selected.id })).toEqual(
        [],
      );
      expect(
        getActiveConnections("github", {
          account: selected.id,
          clientId: "missing-client",
        }),
      ).toEqual([]);

      updateConnection(selected.id, { status: "revoked" });
      expect(
        getActiveConnections("github", {
          account: selected.id,
          clientId: "client-1",
        }),
      ).toEqual([]);
    });
  });

  describe("getConnectionByProvider", () => {
    test("returns the most recent active connection", async () => {
      const app = await createTestApp("github", "client-1");

      // Create two connections with explicit timestamps so ordering is deterministic
      createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
        createdAt: 1000,
      });

      const conn2 = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo", "user"],
        hasRefreshToken: true,
        createdAt: 2000,
      });

      const result = getConnectionByProvider("github");
      expect(result).toBeDefined();
      expect(result!.id).toBe(conn2.id);
    });

    test("skips connections with status='revoked'", async () => {
      const app = await createTestApp("github", "client-1");

      const conn1 = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      const conn2 = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo", "user"],
        hasRefreshToken: true,
      });

      // Revoke the most recent connection
      updateConnection(conn2.id, { status: "revoked" });

      const result = getConnectionByProvider("github");
      expect(result).toBeDefined();
      expect(result!.id).toBe(conn1.id);
    });

    test("skips connections with status='expired'", async () => {
      const app = await createTestApp("github", "client-1");

      const conn = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      updateConnection(conn.id, { status: "expired" });

      const result = getConnectionByProvider("github");
      expect(result).toBeUndefined();
    });

    test("returns undefined when no active connections exist", () => {
      expect(getConnectionByProvider("github")).toBeUndefined();
    });
  });

  describe("listActiveConnectionsByProvider", () => {
    test("returns all active connections for a provider", async () => {
      const app = await createTestApp("github", "client-1");

      createConnection({
        oauthAppId: app.id,
        provider: "github",
        accountInfo: "user1@example.com",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      createConnection({
        oauthAppId: app.id,
        provider: "github",
        accountInfo: "user2@example.com",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      const results = listActiveConnectionsByProvider("github");
      expect(results).toHaveLength(2);
    });

    test("excludes revoked connections", async () => {
      const app = await createTestApp("github", "client-1");

      createConnection({
        oauthAppId: app.id,
        provider: "github",
        accountInfo: "user1@example.com",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      const conn2 = createConnection({
        oauthAppId: app.id,
        provider: "github",
        accountInfo: "user2@example.com",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });
      updateConnection(conn2.id, { status: "revoked" });

      const results = listActiveConnectionsByProvider("github");
      expect(results).toHaveLength(1);
      expect(results[0]!.accountInfo).toBe("user1@example.com");
    });

    test("returns empty array when no active connections exist", () => {
      const results = listActiveConnectionsByProvider("github");
      expect(results).toHaveLength(0);
    });
  });

  describe("isProviderConnected", () => {
    test("returns true when active connection has an access token in secure storage", async () => {
      const app = await createTestApp("github", "client-1");
      const conn = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      secureKeyValues.set(`oauth_connection/${conn.id}/access_token`, "tok");

      expect(await isProviderConnected("github")).toBe(true);
    });

    test("returns false when active connection exists but access token is missing", async () => {
      const app = await createTestApp("github", "client-1");
      createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      // No secure key set — simulates failed token write
      expect(await isProviderConnected("github")).toBe(false);
    });

    test("returns false when no connection exists", async () => {
      expect(await isProviderConnected("github")).toBe(false);
    });

    test("returns false when connection is revoked even with token in store", async () => {
      const app = await createTestApp("github", "client-1");
      const conn = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      updateConnection(conn.id, { status: "revoked" });
      secureKeyValues.set(`oauth_connection/${conn.id}/access_token`, "tok");

      expect(await isProviderConnected("github")).toBe(false);
    });
  });

  describe("updateConnection", () => {
    test("modifies specific fields", async () => {
      const app = await createTestApp("github", "client-1");
      const conn = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      const updated = updateConnection(conn.id, {
        status: "revoked",
        label: "Revoked account",
        grantedScopes: ["repo", "user", "gist"],
        hasRefreshToken: true,
        metadata: { reason: "user-requested" },
      });

      expect(updated).toBe(true);

      const fetched = getConnection(conn.id);
      expect(fetched).toBeDefined();
      expect(fetched!.status).toBe("revoked");
      expect(fetched!.label).toBe("Revoked account");
      expect(JSON.parse(fetched!.grantedScopes)).toEqual([
        "repo",
        "user",
        "gist",
      ]);
      expect(fetched!.hasRefreshToken).toBe(1);
      expect(JSON.parse(fetched!.metadata!)).toEqual({
        reason: "user-requested",
      });
      expect(fetched!.updatedAt).toBeGreaterThanOrEqual(conn.createdAt);
    });

    test("updates oauthAppId to a different app", async () => {
      const app1 = await createTestApp("github", "client-1");
      const app2 = await upsertApp("github", "client-2");

      const conn = createConnection({
        oauthAppId: app1.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      expect(getConnection(conn.id)!.oauthAppId).toBe(app1.id);

      const updated = updateConnection(conn.id, { oauthAppId: app2.id });
      expect(updated).toBe(true);

      const fetched = getConnection(conn.id);
      expect(fetched).toBeDefined();
      expect(fetched!.oauthAppId).toBe(app2.id);
    });

    test("returns false for nonexistent id", () => {
      expect(updateConnection("nonexistent-id", { status: "revoked" })).toBe(
        false,
      );
    });
  });

  describe("listConnections", () => {
    test("returns all connections when no filter is given", async () => {
      const ghApp = await createTestApp("github", "client-1");
      const googApp = await upsertApp("google", "client-2");

      createConnection({
        oauthAppId: ghApp.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });
      createConnection({
        oauthAppId: googApp.id,
        provider: "google",
        grantedScopes: ["email"],
        hasRefreshToken: true,
      });

      const all = listConnections();
      expect(all).toHaveLength(2);
    });

    test("filters by provider key", async () => {
      const ghApp = await createTestApp("github", "client-1");
      const googApp = await upsertApp("google", "client-2");

      createConnection({
        oauthAppId: ghApp.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });
      createConnection({
        oauthAppId: googApp.id,
        provider: "google",
        grantedScopes: ["email"],
        hasRefreshToken: true,
      });

      const ghConns = listConnections("github");
      expect(ghConns).toHaveLength(1);
      expect(ghConns[0].provider).toBe("github");

      const googConns = listConnections("google");
      expect(googConns).toHaveLength(1);
      expect(googConns[0].provider).toBe("google");
    });

    test("returns empty array when no connections exist", () => {
      expect(listConnections()).toEqual([]);
    });
  });

  describe("deleteConnection", () => {
    test("removes the row and returns true", async () => {
      const app = await createTestApp("github", "client-1");
      const conn = createConnection({
        oauthAppId: app.id,
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      });

      const deleted = deleteConnection(conn.id);
      expect(deleted).toBe(true);
      expect(getConnection(conn.id)).toBeUndefined();
    });

    test("returns false for nonexistent id", () => {
      expect(deleteConnection("nonexistent-id")).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// disconnectOAuthProvider
// ---------------------------------------------------------------------------

describe("disconnectOAuthProvider", () => {
  /**
   * Seed a provider with revokeUrl and (optionally) a revokeBodyTemplate.
   */
  function seedProviderWithRevoke(
    provider: string,
    revokeUrl: string | null,
    revokeBodyTemplate?: Record<string, string>,
  ): void {
    registerProvider({
      provider,
      authorizeUrl: `https://${provider}.example.com/authorize`,
      tokenExchangeUrl: `https://${provider}.example.com/token`,
      defaultScopes: ["read"],

      ...(revokeUrl ? { revokeUrl } : {}),
      ...(revokeBodyTemplate ? { revokeBodyTemplate } : {}),
    });
  }

  test("returns 'not-found' when no connection exists for the provider", async () => {
    const result = await disconnectOAuthProvider("github");
    expect(result).toBe("not-found");
    expect(deleteSecureKeyAsync).not.toHaveBeenCalled();
    // No upstream call should be made when there is no connection at all.
    expect(getMockFetchCalls().length).toBe(0);
  });

  test("returns 'disconnected' and deletes connection row and secure keys when connection exists", async () => {
    const app = await createTestApp("github", "client-1");
    const conn = createConnection({
      oauthAppId: app.id,
      provider: "github",
      grantedScopes: ["repo"],
      hasRefreshToken: true,
    });

    const result = await disconnectOAuthProvider("github");
    expect(result).toBe("disconnected");

    // Verify secure keys were deleted
    expect(deleteSecureKeyAsync).toHaveBeenCalledTimes(2);
    expect(deleteSecureKeyAsync).toHaveBeenCalledWith(
      `oauth_connection/${conn.id}/access_token`,
    );
    expect(deleteSecureKeyAsync).toHaveBeenCalledWith(
      `oauth_connection/${conn.id}/refresh_token`,
    );

    // Verify connection row was deleted
    expect(getConnection(conn.id)).toBeUndefined();
  });

  test("calls upstream revoke when provider has revokeUrl and access token exists", async () => {
    seedProviderWithRevoke(
      "custom-google",
      "https://oauth2.googleapis.com/revoke",
      {
        token: "{access_token}",
        client_id: "{client_id}",
      },
    );
    const app = await upsertApp("custom-google", "client-1");
    const conn = createConnection({
      oauthAppId: app.id,
      provider: "custom-google",
      grantedScopes: ["email"],
      hasRefreshToken: true,
    });
    secureKeyValues.set(
      `oauth_connection/${conn.id}/access_token`,
      "fake-token-xyz",
    );

    mockFetch(
      "https://oauth2.googleapis.com/revoke",
      { method: "POST" },
      { status: 200, body: {} },
    );

    const result = await disconnectOAuthProvider("custom-google");
    expect(result).toBe("disconnected");

    const calls = getMockFetchCalls();
    expect(calls.length).toBe(1);
    expect(calls[0]!.path).toContain("https://oauth2.googleapis.com/revoke");

    const body = String(calls[0]!.init.body ?? "");
    const params = new URLSearchParams(body);
    expect(params.get("token")).toBe("fake-token-xyz");
    expect(params.get("client_id")).toBe("client-1");
  });

  test("skips upstream revoke when provider has no revokeUrl", async () => {
    // GitHub has no revoke URL.
    const app = await createTestApp("github", "client-1");
    const conn = createConnection({
      oauthAppId: app.id,
      provider: "github",
      grantedScopes: ["repo"],
      hasRefreshToken: false,
    });
    secureKeyValues.set(
      `oauth_connection/${conn.id}/access_token`,
      "github-token",
    );

    const result = await disconnectOAuthProvider("github");
    expect(result).toBe("disconnected");
    expect(getMockFetchCalls().length).toBe(0);
  });

  test("skips upstream revoke when no access token exists in secure storage", async () => {
    seedProviderWithRevoke(
      "custom-google",
      "https://oauth2.googleapis.com/revoke",
      {
        token: "{access_token}",
      },
    );
    const app = await upsertApp("custom-google", "client-1");
    createConnection({
      oauthAppId: app.id,
      provider: "custom-google",
      grantedScopes: ["email"],
      hasRefreshToken: false,
    });
    // No access token seeded into secureKeyValues.

    const result = await disconnectOAuthProvider("custom-google");
    expect(result).toBe("disconnected");
    expect(getMockFetchCalls().length).toBe(0);
  });

  test("continues local cleanup when upstream revoke returns non-2xx", async () => {
    seedProviderWithRevoke(
      "custom-google",
      "https://oauth2.googleapis.com/revoke",
      {
        token: "{access_token}",
      },
    );
    const app = await upsertApp("custom-google", "client-1");
    const conn = createConnection({
      oauthAppId: app.id,
      provider: "custom-google",
      grantedScopes: ["email"],
      hasRefreshToken: true,
    });
    secureKeyValues.set(
      `oauth_connection/${conn.id}/access_token`,
      "fake-token-xyz",
    );

    mockFetch(
      "https://oauth2.googleapis.com/revoke",
      { method: "POST" },
      { status: 400, body: { error: "invalid_token" } },
    );

    const result = await disconnectOAuthProvider("custom-google");
    expect(result).toBe("disconnected");
    expect(getMockFetchCalls().length).toBe(1);
    // Local cleanup still happened
    expect(deleteSecureKeyAsync).toHaveBeenCalledWith(
      `oauth_connection/${conn.id}/access_token`,
    );
    expect(getConnection(conn.id)).toBeUndefined();
  });

  test("continues local cleanup when upstream revoke throws (network error)", async () => {
    seedProviderWithRevoke(
      "custom-google",
      "https://oauth2.googleapis.com/revoke",
      {
        token: "{access_token}",
      },
    );
    const app = await upsertApp("custom-google", "client-1");
    const conn = createConnection({
      oauthAppId: app.id,
      provider: "custom-google",
      grantedScopes: ["email"],
      hasRefreshToken: true,
    });
    secureKeyValues.set(
      `oauth_connection/${conn.id}/access_token`,
      "fake-token-xyz",
    );

    // 500 exercises the same swallow path as a network error.
    mockFetch(
      "https://oauth2.googleapis.com/revoke",
      { method: "POST" },
      { status: 500, body: { error: "server_error" } },
    );

    const result = await disconnectOAuthProvider("custom-google");
    expect(result).toBe("disconnected");
    expect(getConnection(conn.id)).toBeUndefined();
  });

  test("substitutes {access_token} and {client_id} in body template values", async () => {
    seedProviderWithRevoke(
      "custom-google",
      "https://oauth2.googleapis.com/revoke",
      {
        token: "{access_token}",
        client_id: "{client_id}",
        token_type_hint: "access_token",
      },
    );
    const app = await upsertApp("custom-google", "client-substitution");
    const conn = createConnection({
      oauthAppId: app.id,
      provider: "custom-google",
      grantedScopes: ["email"],
      hasRefreshToken: false,
    });
    secureKeyValues.set(
      `oauth_connection/${conn.id}/access_token`,
      "tok-substitution",
    );

    mockFetch(
      "https://oauth2.googleapis.com/revoke",
      { method: "POST" },
      { status: 200, body: {} },
    );

    await disconnectOAuthProvider("custom-google");

    const calls = getMockFetchCalls();
    expect(calls.length).toBe(1);
    const body = String(calls[0]!.init.body ?? "");
    const params = new URLSearchParams(body);
    expect(params.get("token")).toBe("tok-substitution");
    expect(params.get("client_id")).toBe("client-substitution");
    expect(params.get("token_type_hint")).toBe("access_token");
  });

  test("treats $-prefixed patterns in access token as literal text (String.replace gotcha)", async () => {
    // String.prototype.replace interprets $-prefixed patterns in the
    // replacement string as special sequences ($& = matched substring,
    // $' = after match, $` = before match, $$ = literal $). If the access
    // token contains "$&", a naive `.replace("{access_token}", accessToken)`
    // would expand it to "{access_token}" (the matched string) instead of
    // substituting literally. This test guards against that by asserting
    // the captured body contains the literal "tok$&abc" — which only holds
    // when we use a function-replacement callback that preserves literal
    // semantics and mirrors Python's str.replace() behavior.
    seedProviderWithRevoke("custom-google", "https://revoke.example.com/r", {
      token: "{access_token}",
    });
    const app = await upsertApp("custom-google", "client-1");
    const conn = createConnection({
      oauthAppId: app.id,
      provider: "custom-google",
      grantedScopes: ["email"],
      hasRefreshToken: false,
    });
    secureKeyValues.set(`oauth_connection/${conn.id}/access_token`, "tok$&abc");

    mockFetch(
      "https://revoke.example.com/r",
      { method: "POST" },
      { status: 200, body: {} },
    );

    await disconnectOAuthProvider("custom-google");

    const calls = getMockFetchCalls();
    expect(calls.length).toBe(1);
    const body = String(calls[0]!.init.body ?? "");
    const params = new URLSearchParams(body);
    // The literal access token — not the $&-expanded version, which would
    // be "tok{access_token}abc" (where $& matched "{access_token}").
    expect(params.get("token")).toBe("tok$&abc");
  });

  test("replaces all occurrences of {access_token} in body template values (matching Python str.replace)", async () => {
    // Python's str.replace(old, new) replaces ALL occurrences by default,
    // whereas JavaScript's String.prototype.replace with a string pattern
    // only replaces the FIRST occurrence. The cloud's try_revoke_token
    // is implemented in Python, so any template value containing repeated
    // placeholders must have ALL of them substituted to preserve parity.
    // This test guards against a regression to .replace(), which would
    // leave the second {access_token} as a literal placeholder.
    seedProviderWithRevoke("custom-google", "https://revoke.example.com/r", {
      token: "token={access_token}&also={access_token}",
    });
    const app = await upsertApp("custom-google", "client-1");
    const conn = createConnection({
      oauthAppId: app.id,
      provider: "custom-google",
      grantedScopes: ["email"],
      hasRefreshToken: false,
    });
    secureKeyValues.set(`oauth_connection/${conn.id}/access_token`, "fake-abc");

    mockFetch(
      "https://revoke.example.com/r",
      { method: "POST" },
      { status: 200, body: {} },
    );

    await disconnectOAuthProvider("custom-google");

    const calls = getMockFetchCalls();
    expect(calls.length).toBe(1);
    const body = String(calls[0]!.init.body ?? "");
    const params = new URLSearchParams(body);
    // Both {access_token} placeholders must be substituted. With the buggy
    // .replace() (single-occurrence), this would be
    // "token=fake-abc&also={access_token}" instead.
    expect(params.get("token")).toBe("token=fake-abc&also=fake-abc");
  });

  test("coerces non-string body template values to strings", async () => {
    registerProvider({
      provider: "custom-google",
      authorizeUrl: "https://google.example.com/authorize",
      tokenExchangeUrl: "https://google.example.com/token",
      defaultScopes: ["email"],

      revokeUrl: "https://oauth2.googleapis.com/revoke",
      revokeBodyTemplate: {
        token: "{access_token}",
        // expires_in is a number — must be coerced via String(value).
        expires_in: 3600,
      },
    });
    const app = await upsertApp("custom-google", "client-1");
    const conn = createConnection({
      oauthAppId: app.id,
      provider: "custom-google",
      grantedScopes: ["email"],
      hasRefreshToken: false,
    });
    secureKeyValues.set(
      `oauth_connection/${conn.id}/access_token`,
      "fake-token-xyz",
    );

    mockFetch(
      "https://oauth2.googleapis.com/revoke",
      { method: "POST" },
      { status: 200, body: {} },
    );

    await disconnectOAuthProvider("custom-google");

    const calls = getMockFetchCalls();
    expect(calls.length).toBe(1);
    const body = String(calls[0]!.init.body ?? "");
    const params = new URLSearchParams(body);
    expect(params.get("token")).toBe("fake-token-xyz");
    expect(params.get("expires_in")).toBe("3600");
  });

  test("revokes BEFORE deleting tokens from secure storage", async () => {
    seedProviderWithRevoke(
      "custom-google",
      "https://oauth2.googleapis.com/revoke",
      {
        token: "{access_token}",
      },
    );
    const app = await upsertApp("custom-google", "client-1");
    const conn = createConnection({
      oauthAppId: app.id,
      provider: "custom-google",
      grantedScopes: ["email"],
      hasRefreshToken: true,
    });
    secureKeyValues.set(
      `oauth_connection/${conn.id}/access_token`,
      "fake-token-xyz",
    );

    const order: string[] = [];

    // Wrap the mockFetch entry's response handler by registering a fetch
    // mock that records the call order via the existing mockFetch helper.
    // The mock fetch records to getMockFetchCalls; we tag ordering by
    // pushing a marker as soon as the response is constructed below.
    mockFetch(
      "https://oauth2.googleapis.com/revoke",
      { method: "POST" },
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    // Wrap delete to record its order. We replace the mock implementation
    // for the duration of this test only.
    deleteSecureKeyAsync.mockImplementation(async (key) => {
      order.push("delete");
      return realDeleteSecureKeyAsync(key);
    });

    // Wrap fetch one more layer: tap into the actual fetch call to record
    // ordering. We do this by overriding globalThis.fetch with a wrapper
    // that calls through to the existing mock and records ordering first.
    const wrappedFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        order.push("fetch");
        return wrappedFetch(input, init);
      },
      { preconnect: wrappedFetch.preconnect },
    );

    try {
      const result = await disconnectOAuthProvider("custom-google");
      expect(result).toBe("disconnected");
    } finally {
      // Restore the wrapper layer; resetMockFetch in beforeEach will reset
      // the underlying mock for the next test.
      globalThis.fetch = wrappedFetch;
      deleteSecureKeyAsync.mockImplementation(realDeleteSecureKeyAsync);
    }

    expect(order[0]).toBe("fetch");
    expect(order).toContain("delete");
    expect(order.indexOf("fetch")).toBeLessThan(order.indexOf("delete"));
  });
});

// ---------------------------------------------------------------------------
// FK constraint enforcement
// ---------------------------------------------------------------------------

describe("FK constraints", () => {
  test("creating an app with a nonexistent provider_key fails", async () => {
    await expect(
      upsertApp("nonexistent-provider", "client-1"),
    ).rejects.toThrow();
  });

  test("creating a connection with a nonexistent oauth_app_id fails", () => {
    expect(() =>
      createConnection({
        oauthAppId: "nonexistent-app-id",
        provider: "github",
        grantedScopes: ["repo"],
        hasRefreshToken: false,
      }),
    ).toThrow();
  });
});
