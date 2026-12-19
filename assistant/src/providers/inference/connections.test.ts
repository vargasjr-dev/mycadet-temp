/**
 * Tests for provider_connections: migration, CRUD, and
 * mix-and-match E2E (two profiles, same provider, different connections).
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";
import { z } from "zod";

import type { DrizzleDb } from "../../persistence/db-connection.js";
import { getSqliteFrom } from "../../persistence/db-connection.js";
import { migrateCreateProviderConnections } from "../../persistence/migrations/243-provider-connections.js";
import { migrateProviderConnectionStatusLabel } from "../../persistence/migrations/244-provider-connection-status-label.js";
import { migrateProviderConnectionBaseUrlAndModels } from "../../persistence/migrations/250-provider-connection-base-url-and-models.js";
import { migrateDropProviderConnectionStatus } from "../../persistence/migrations/265-drop-provider-connection-status.js";
import { schema } from "../../persistence/schema/index.js";
import { AuthSchema } from "./auth.js";
import {
  createConnection,
  deleteConnection,
  getConnection,
  listConnections,
  seedCanonicalConnections,
  updateConnection,
} from "./connections.js";

// ---------------------------------------------------------------------------
// Setup — each test gets a fresh in-memory DB
// ---------------------------------------------------------------------------

function setupDb(): { db: DrizzleDb; raw: Database } {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA journal_mode=WAL");
  sqlite.exec("PRAGMA foreign_keys = ON");
  const db = drizzle(sqlite, { schema });
  const raw = getSqliteFrom(db);
  migrateCreateProviderConnections(db);
  migrateProviderConnectionStatusLabel(db);
  migrateProviderConnectionBaseUrlAndModels(db);
  migrateDropProviderConnectionStatus(db);
  return { db, raw };
}

// ---------------------------------------------------------------------------
// Migration idempotency
// ---------------------------------------------------------------------------

describe("migrateCreateProviderConnections", () => {
  test("creates the provider_connections table", () => {
    const { raw } = setupDb();
    const rows = z
      .array(z.looseObject({ name: z.string() }))
      .parse(raw.query("SELECT name FROM provider_connections").all());
    expect(Array.isArray(rows)).toBe(true);
  });

  test("seedCanonicalConnections seeds the provider-agnostic cadet connection", () => {
    const { db } = setupDb();
    seedCanonicalConnections(db);
    const cadet = getConnection(db, "cadet");
    expect(cadet).not.toBeNull();
    expect(cadet?.provider).toBe("cadet");
    expect(cadet?.auth.type).toBe("platform");
    // Derived from MANAGED_CONNECTION_NAMES → write-protected at the route layer.
    expect(cadet?.isManaged).toBe(true);
  });

  test("seedCanonicalConnections is idempotent", () => {
    const { db } = setupDb();
    // Run twice — should not throw or create duplicate cadet rows.
    seedCanonicalConnections(db);
    seedCanonicalConnections(db);
    const managed = listConnections(db, { provider: "cadet" });
    expect(managed.filter((c) => c.name === "cadet").length).toBe(1);
  });

  test("seedCanonicalConnections does not clobber a user connection named cadet", () => {
    const { db } = setupDb();
    // `cadet` was not reserved before consolidation, so an install may already
    // have a BYOK connection keyed `cadet`. Seeding must not rewrite it to the
    // cloud-auth sentinel.
    createConnection(db, {
      name: "cadet",
      provider: "anthropic",
      auth: { type: "api_key", credential: "credential/anthropic/api_key" },
    });

    seedCanonicalConnections(db);

    const conn = getConnection(db, "cadet");
    expect(conn?.provider).toBe("anthropic");
    expect(conn?.auth.type).toBe("api_key");
  });
});

// ---------------------------------------------------------------------------
// Connection CRUD
// ---------------------------------------------------------------------------

describe("Connection CRUD", () => {
  test("createConnection — happy path", () => {
    const { db } = setupDb();
    const result = createConnection(db, {
      name: "my-anthropic",
      provider: "anthropic",
      auth: { type: "api_key", credential: "credential/anthropic/api_key" },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.connection.name).toBe("my-anthropic");
    expect(result.connection.provider).toBe("anthropic");
    expect(result.connection.auth.type).toBe("api_key");
  });

  test("createConnection — rejects unknown provider", () => {
    const { db } = setupDb();
    const result = createConnection(db, {
      name: "bad-conn",
      provider: "unknown-llm",
      auth: { type: "none" },
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("invalid_provider");
  });

  test("createConnection — rejects duplicate name", () => {
    const { db } = setupDb();
    createConnection(db, {
      name: "dup-conn",
      provider: "openai",
      auth: { type: "platform" },
    });
    const result = createConnection(db, {
      name: "dup-conn",
      provider: "openai",
      auth: { type: "platform" },
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("already_exists");
  });

  test("getConnection — returns null for unknown name", () => {
    const { db } = setupDb();
    expect(getConnection(db, "nonexistent")).toBeNull();
  });

  test("listConnections — filters by provider", () => {
    const { db } = setupDb();
    createConnection(db, {
      name: "test-openai",
      provider: "openai",
      auth: { type: "api_key", credential: "credential/openai/api_key" },
    });
    const openai = listConnections(db, { provider: "openai" });
    expect(openai.every((c) => c.provider === "openai")).toBe(true);
  });

  test("updateConnection — happy path", () => {
    const { db } = setupDb();
    createConnection(db, {
      name: "updatable",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    const result = updateConnection(db, "updatable", {
      auth: { type: "api_key", credential: "credential/anthropic/api_key" },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.connection.auth.type).toBe("api_key");
    const fetched = getConnection(db, "updatable");
    expect(fetched?.auth.type).toBe("api_key");
  });

  test("updateConnection: provider correction rides an auth rewrite", () => {
    // The ChatGPT sign-in flow stamps provider "openai" when it writes
    // subscription auth, so a claiming row with another provider cannot
    // strand the fresh token behind derived platform auth.
    const { db } = setupDb();
    createConnection(db, {
      name: "chatgpt-subscription",
      provider: "cadet",
      auth: { type: "platform" },
    });
    const result = updateConnection(db, "chatgpt-subscription", {
      auth: {
        type: "oauth_subscription",
        credential: "credential/chatgpt/access_token",
      },
      provider: "openai",
    });
    expect(result.ok).toBe(true);
    const fetched = getConnection(db, "chatgpt-subscription");
    expect(fetched?.provider).toBe("openai");
    expect(fetched?.auth.type).toBe("oauth_subscription");
  });

  test("updateConnection: rejects an unknown provider", () => {
    const { db } = setupDb();
    createConnection(db, {
      name: "updatable-provider",
      provider: "anthropic",
      auth: { type: "api_key", credential: "credential/anthropic/api_key" },
    });
    const result = updateConnection(db, "updatable-provider", {
      auth: { type: "api_key", credential: "credential/anthropic/api_key" },
      provider: "not-a-provider",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("invalid_provider");
    }
  });

  test("updateConnection — rejects unknown name", () => {
    const { db } = setupDb();
    const result = updateConnection(db, "ghost", { auth: { type: "none" } });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("not_found");
  });

  test("deleteConnection — happy path", () => {
    const { db } = setupDb();
    createConnection(db, {
      name: "to-delete",
      provider: "gemini",
      auth: { type: "platform" },
    });
    const result = deleteConnection(db, "to-delete");
    expect(result.ok).toBe(true);
    expect(getConnection(db, "to-delete")).toBeNull();
  });

  test("deleteConnection — rejects unknown name", () => {
    const { db } = setupDb();
    const result = deleteConnection(db, "ghost");
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("not_found");
  });

  test("deleteConnection — rejects when profiles reference it (no --force)", () => {
    const { db } = setupDb();
    createConnection(db, {
      name: "referenced",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    const result = deleteConnection(db, "referenced", {
      force: false,
      referencingProfiles: ["profile-a", "profile-b"],
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe("has_references");
    if (result.error.code !== "has_references") {
      return;
    }
    expect(result.error.count).toBe(2);
  });

  test("deleteConnection --force removes even with references", () => {
    const { db } = setupDb();
    createConnection(db, {
      name: "force-delete",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    const result = deleteConnection(db, "force-delete", {
      force: true,
      referencingProfiles: ["some-profile"],
    });
    expect(result.ok).toBe(true);
    expect(getConnection(db, "force-delete")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Auth schema validation
// ---------------------------------------------------------------------------

describe("AuthSchema", () => {
  test("api_key variant requires credential", () => {
    const ok = AuthSchema.safeParse({
      type: "api_key",
      credential: "cred/foo/api_key",
    });
    expect(ok.success).toBe(true);

    const bad = AuthSchema.safeParse({ type: "api_key" }); // missing credential
    expect(bad.success).toBe(false);
  });

  test("platform variant has no extra fields", () => {
    const ok = AuthSchema.safeParse({ type: "platform" });
    expect(ok.success).toBe(true);
  });

  test("none variant parses", () => {
    const ok = AuthSchema.safeParse({ type: "none" });
    expect(ok.success).toBe(true);
  });

  test("oauth_subscription and service_account parse (v2 variants, runtime-rejected)", () => {
    expect(
      AuthSchema.safeParse({ type: "oauth_subscription", credential: "x" })
        .success,
    ).toBe(true);
    expect(
      AuthSchema.safeParse({ type: "service_account", credential: "x" })
        .success,
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Mix-and-match correctness
// ---------------------------------------------------------------------------

describe("Mix-and-match: two profiles, same provider, different connections", () => {
  test("getConnection returns the right auth for each connection name", () => {
    const { db } = setupDb();

    // Two connections for the same provider with distinct auth resolve
    // independently: one cloud-auth, one personal api_key.
    createConnection(db, {
      name: "anthropic-platform",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    createConnection(db, {
      name: "anthropic-personal",
      provider: "anthropic",
      auth: { type: "api_key", credential: "credential/anthropic/api_key" },
    });

    expect(getConnection(db, "anthropic-platform")?.auth.type).toBe("platform");
    expect(getConnection(db, "anthropic-personal")?.auth.type).toBe("api_key");

    // Both connections exist for the same provider.
    const anthropicConns = listConnections(db, { provider: "anthropic" });
    const names = anthropicConns.map((c) => c.name);
    expect(names).toContain("anthropic-platform");
    expect(names).toContain("anthropic-personal");

    // Auth is distinct per connection.
    const platform = anthropicConns.find(
      (c) => c.name === "anthropic-platform",
    );
    const personal = anthropicConns.find(
      (c) => c.name === "anthropic-personal",
    );
    expect(platform?.auth.type).toBe("platform");
    expect(personal?.auth.type).toBe("api_key");
  });
});

describe("connection CRUD label defaults", () => {
  test("new connection without label gets label=null", () => {
    const { db } = setupDb();
    const result = createConnection(db, {
      name: "my-conn",
      provider: "anthropic",
      auth: { type: "platform" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.connection.label).toBeNull();
    }
  });

  test("createConnection passes explicit label", () => {
    const { db } = setupDb();
    const result = createConnection(db, {
      name: "labeled-conn",
      provider: "openai",
      auth: { type: "platform" },
      label: "My OpenAI",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.connection.label).toBe("My OpenAI");
    }
  });

  test("getConnection returns label from DB", () => {
    const { db } = setupDb();
    createConnection(db, {
      name: "get-me",
      provider: "gemini",
      auth: { type: "platform" },
      label: "Gemini Pro",
    });

    const conn = getConnection(db, "get-me");
    expect(conn).not.toBeNull();
    expect(conn!.label).toBe("Gemini Pro");
  });

  test("updateConnection clears label when set to null", () => {
    const { db } = setupDb();
    createConnection(db, {
      name: "clear-label",
      provider: "openai",
      auth: { type: "platform" },
      label: "Old Label",
    });

    const result = updateConnection(db, "clear-label", {
      auth: { type: "platform" },
      label: null,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.connection.label).toBeNull();
    }
  });
});

describe("seedCanonicalConnections labels", () => {
  test("first boot seeds the default label on the cadet connection", () => {
    const { db } = setupDb();
    seedCanonicalConnections(db);

    const conns = listConnections(db);
    const byName = Object.fromEntries(conns.map((c) => [c.name, c]));

    expect(byName["cadet"]?.label).toBe("Cadet");
  });

  test("second boot preserves user-customized label", () => {
    const { db } = setupDb();
    seedCanonicalConnections(db);

    // User customizes the label.
    updateConnection(db, "cadet", {
      auth: { type: "platform" },
      label: "Work Cadet",
    });

    // Reboot.
    seedCanonicalConnections(db);

    const conn = getConnection(db, "cadet");
    expect(conn?.label).toBe("Work Cadet");
  });

  test("backfill fills null label on subsequent boot", () => {
    const { db } = setupDb();
    seedCanonicalConnections(db);

    // User clears the label (PATCH label: null).
    updateConnection(db, "cadet", {
      auth: { type: "platform" },
      label: null,
    });

    // Subsequent boots refill it — there's no distinction between "user
    // explicitly cleared" and "pre-seed row that never had one". Treating
    // both as "fill with default" is intentional; users who want a blank
    // label aren't a real cohort and we'd rather guarantee the default is
    // present for everyone.
    seedCanonicalConnections(db);

    const conn = getConnection(db, "cadet");
    expect(conn?.label).toBe("Cadet");
  });
});

describe("ollama connection CRUD", () => {
  test("create without baseUrl leaves it null and does not require models", () => {
    const { db } = setupDb();
    const result = createConnection(db, {
      name: "ollama-local",
      provider: "ollama",
      auth: { type: "none" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.connection.baseUrl).toBeNull();
      expect(result.connection.models).toBeNull();
    }
  });

  test("create persists an optional baseUrl", () => {
    const { db } = setupDb();
    const result = createConnection(db, {
      name: "ollama-remote",
      provider: "ollama",
      auth: { type: "none" },
      baseUrl: "http://192.168.1.50:11434/v1",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.connection.baseUrl).toBe("http://192.168.1.50:11434/v1");
      expect(result.connection.models).toBeNull();
    }

    const fetched = getConnection(db, "ollama-remote");
    expect(fetched).not.toBeNull();
    expect(fetched!.baseUrl).toBe("http://192.168.1.50:11434/v1");
  });

  test("update can change and then clear baseUrl", () => {
    const { db } = setupDb();
    createConnection(db, {
      name: "ollama-local",
      provider: "ollama",
      auth: { type: "none" },
    });

    const updated = updateConnection(db, "ollama-local", {
      auth: { type: "none" },
      baseUrl: "http://127.0.0.1:11434/v1",
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.connection.baseUrl).toBe("http://127.0.0.1:11434/v1");
    }

    const cleared = updateConnection(db, "ollama-local", {
      auth: { type: "none" },
      baseUrl: null,
    });
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.connection.baseUrl).toBeNull();
    }
  });
});

describe("openai-compatible connection CRUD", () => {
  test("create requires base_url", () => {
    const { db } = setupDb();
    const result = createConnection(db, {
      name: "my-vllm",
      provider: "openai-compatible",
      auth: { type: "api_key", credential: "cred-vllm" },
      models: [{ id: "my-model" }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("base_url_required");
    }
  });

  test("create requires at least one model", () => {
    const { db } = setupDb();
    const result = createConnection(db, {
      name: "my-vllm",
      provider: "openai-compatible",
      auth: { type: "api_key", credential: "cred-vllm" },
      baseUrl: "http://localhost:8080/v1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("models_required");
    }
  });

  test("create rejects empty models array", () => {
    const { db } = setupDb();
    const result = createConnection(db, {
      name: "my-vllm",
      provider: "openai-compatible",
      auth: { type: "api_key", credential: "cred-vllm" },
      baseUrl: "http://localhost:8080/v1",
      models: [],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("models_required");
    }
  });

  test("create persists baseUrl and models; round-trips via getConnection", () => {
    const { db } = setupDb();
    const models = [
      { id: "llama-3-70b" },
      { id: "mistral-7b", displayName: "Mistral 7B" },
    ];
    const result = createConnection(db, {
      name: "my-vllm",
      provider: "openai-compatible",
      auth: { type: "api_key", credential: "cred-vllm" },
      baseUrl: "http://localhost:8080/v1",
      models,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.connection.baseUrl).toBe("http://localhost:8080/v1");
      expect(result.connection.models).toEqual(models);
    }

    const fetched = getConnection(db, "my-vllm");
    expect(fetched).not.toBeNull();
    expect(fetched!.baseUrl).toBe("http://localhost:8080/v1");
    expect(fetched!.models).toEqual(models);
  });

  test("non-openai-compatible providers leave baseUrl/models null", () => {
    const { db } = setupDb();
    const result = createConnection(db, {
      name: "my-anthropic",
      provider: "anthropic",
      auth: { type: "api_key", credential: "cred-anthropic" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.connection.baseUrl).toBeNull();
      expect(result.connection.models).toBeNull();
    }
  });

  test("updateConnection can change models without re-supplying baseUrl", () => {
    const { db } = setupDb();
    createConnection(db, {
      name: "my-vllm",
      provider: "openai-compatible",
      auth: { type: "api_key", credential: "cred-vllm" },
      baseUrl: "http://localhost:8080/v1",
      models: [{ id: "llama-3-70b" }],
    });

    const result = updateConnection(db, "my-vllm", {
      auth: { type: "api_key", credential: "cred-vllm" },
      models: [{ id: "llama-3-70b" }, { id: "mistral-7b" }],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.connection.baseUrl).toBe("http://localhost:8080/v1");
      expect(result.connection.models).toEqual([
        { id: "llama-3-70b" },
        { id: "mistral-7b" },
      ]);
    }
  });

  test("updateConnection rejects clearing models on openai-compatible", () => {
    const { db } = setupDb();
    createConnection(db, {
      name: "my-vllm",
      provider: "openai-compatible",
      auth: { type: "api_key", credential: "cred-vllm" },
      baseUrl: "http://localhost:8080/v1",
      models: [{ id: "llama-3-70b" }],
    });

    const result = updateConnection(db, "my-vllm", {
      auth: { type: "api_key", credential: "cred-vllm" },
      models: [],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("models_required");
    }
  });

  test("listConnections includes baseUrl and models", () => {
    const { db } = setupDb();
    createConnection(db, {
      name: "my-vllm",
      provider: "openai-compatible",
      auth: { type: "api_key", credential: "cred-vllm" },
      baseUrl: "http://localhost:8080/v1",
      models: [{ id: "llama-3-70b" }],
    });

    const connections = listConnections(db, {
      provider: "openai-compatible",
    });
    expect(connections.length).toBe(1);
    expect(connections[0]!.baseUrl).toBe("http://localhost:8080/v1");
    expect(connections[0]!.models).toEqual([{ id: "llama-3-70b" }]);
  });
});
