import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";

import type { DrizzleDb } from "../persistence/db-connection.js";
import { migrateCreateProviderConnections } from "../persistence/migrations/243-provider-connections.js";
import { migrateProviderConnectionStatusLabel } from "../persistence/migrations/244-provider-connection-status-label.js";
import { migrateProviderConnectionBaseUrlAndModels } from "../persistence/migrations/250-provider-connection-base-url-and-models.js";
import { schema } from "../persistence/schema/index.js";
import {
  CLOUD_ROUTABLE_PROVIDERS,
  formatCadetModel,
  getCloudUpstream,
  parseCadetModel,
} from "./cadet-model-routing.js";
import { isCadetCloudConnection } from "./cadet-model-routing.js";
import { createAdapterFromConnection } from "./inference/adapter-factory.js";
import type { Auth, ProviderConnection } from "./inference/auth.js";
import type { ResolvedAuth } from "./inference/auth.js";
import { effectiveConnectionAuth } from "./inference/auth.js";
import {
  createConnection,
  getConnection,
  listConnections,
} from "./inference/connections.js";

describe("cadet-model-routing", () => {
  test("round-trips a slashy native Fireworks id losslessly", () => {
    const native = "accounts/fireworks/models/minimax-m3";
    const encoded = formatCadetModel("fireworks", native);
    expect(encoded).toBe("fireworks/accounts/fireworks/models/minimax-m3");
    expect(parseCadetModel(encoded)).toEqual({
      provider: "fireworks",
      model: native,
    });
  });

  test("round-trips a bare Anthropic id", () => {
    const encoded = formatCadetModel("anthropic", "claude-fable-5");
    expect(parseCadetModel(encoded)).toEqual({
      provider: "anthropic",
      model: "claude-fable-5",
    });
  });

  test("format rejects a non-cloud provider", () => {
    expect(() => formatCadetModel("openrouter", "x")).toThrow();
    expect(() => formatCadetModel("fireworks", "")).toThrow();
  });

  test("parse returns null for non-routed strings", () => {
    expect(parseCadetModel("claude-opus-4-8")).toBeNull(); // no slash
    expect(parseCadetModel("openrouter/whatever")).toBeNull(); // not managed
    expect(parseCadetModel("minimax/minimax-m3")).toBeNull(); // not managed
    expect(parseCadetModel("fireworks/")).toBeNull(); // empty model
    expect(parseCadetModel("/foo")).toBeNull(); // empty provider
  });

  test("getCloudUpstream resolves a bare catalog id to its owner", () => {
    expect(getCloudUpstream("claude-fable-5")).toBe("anthropic");
    // The cadet catalog's model id is fireworks-shaped, so the shared id
    // resolves to its first catalog owner and the cadet prefix pins cadet.
    expect(getCloudUpstream("accounts/fireworks/models/glm-5p3-flash")).toBe(
      "fireworks",
    );
    expect(
      getCloudUpstream("cadet/accounts/fireworks/models/glm-5p3-flash"),
    ).toBe("cadet");
  });

  test("getCloudUpstream resolves a routing string by its prefix", () => {
    expect(
      getCloudUpstream("fireworks/accounts/fireworks/models/minimax-m3"),
    ).toBe("fireworks");
  });

  test("getCloudUpstream returns null for non-managed owners", () => {
    expect(getCloudUpstream("MiniMax-M3")).toBeNull(); // minimax, not managed
    expect(getCloudUpstream("openrouter/whatever")).toBeNull();
  });

  test("getCloudUpstream returns null for unknown models", () => {
    expect(getCloudUpstream("not-a-real-model")).toBeNull();
    expect(getCloudUpstream("")).toBeNull();
  });

  test("getCloudUpstream rejects managed-prefixed strings whose model is not cataloged under that provider", () => {
    expect(getCloudUpstream("anthropic/definitely-not-a-model")).toBeNull();
    expect(getCloudUpstream("openai/accounts/foo/bar")).toBeNull();
  });

  test("managed set matches the cloud proxy table", () => {
    // Guards against drift if PLATFORM_PROVIDER_META changes.
    expect([...CLOUD_ROUTABLE_PROVIDERS].sort()).toEqual([
      "anthropic",
      "cadet",
      "fireworks",
      "gemini",
      "openai",
      "together",
      "typesafe",
    ]);
  });
});

function setupDb(): DrizzleDb {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA journal_mode=WAL");
  const db = drizzle(sqlite, { schema });
  migrateCreateProviderConnections(db);
  migrateProviderConnectionStatusLabel(db);
  migrateProviderConnectionBaseUrlAndModels(db);
  return db;
}

const cadetConnection: ProviderConnection = {
  name: "cadet",
  provider: "cadet",
  auth: { type: "platform" },
  label: "Cadet",
  baseUrl: null,
  models: null,
  createdAt: 0,
  updatedAt: 0,
  isManaged: true,
};

const resolvedAuth: ResolvedAuth = {
  kind: "header",
  headers: { Authorization: "Bearer test-key" },
  baseUrl: "https://test-cloud.mycadet.ai/v1/runtime-proxy/fireworks",
};

describe("cadet connection routing", () => {
  test("isCadetCloudConnection identifies the sentinel connection", () => {
    expect(isCadetCloudConnection(cadetConnection)).toBe(true);
    // The provider column alone decides: a concrete provider is never the
    // cloud route (platform auth always pairs with provider "cadet";
    // DB migration 361 reconciles stored rows).
    expect(isCadetCloudConnection({ provider: "fireworks" })).toBe(false);
    expect(isCadetCloudConnection({ provider: "cadet" })).toBe(true);
  });

  test("the cadet sentinel does not dispatch without an override", () => {
    // No `provider` override → the connection column is the routing
    // sentinel and must not build an adapter, even though Cadet-hosted
    // GPU models share this catalog id.
    const adapter = createAdapterFromConnection(cadetConnection, resolvedAuth, {
      model: "accounts/fireworks/models/kimi-k2p5",
    });
    expect(adapter).toBeNull();
  });

  test("provider override routes the cadet connection to the real upstream", () => {
    const adapter = createAdapterFromConnection(cadetConnection, resolvedAuth, {
      model: "accounts/fireworks/models/kimi-k2p5",
      provider: "fireworks",
    });
    expect(adapter).not.toBeNull();
  });

  test("provider override cadet routes GPU models through CadetProvider", () => {
    const adapter = createAdapterFromConnection(
      cadetConnection,
      {
        kind: "header",
        headers: { Authorization: "Bearer test-key" },
        baseUrl: "https://test-cloud.mycadet.ai/v1/runtime-proxy/cadet",
      },
      {
        model: "glm-5p3-flash",
        provider: "cadet",
      },
    );
    expect(adapter).not.toBeNull();
    expect(adapter?.name).toBe("cadet");
  });
});

describe("effectiveConnectionAuth", () => {
  test("a cadet row dispatches on platform auth regardless of the stored variant", () => {
    for (const stored of [
      { type: "api_key", credential: "vault/x" },
      { type: "none" },
      { type: "platform" },
    ] satisfies Auth[]) {
      expect(
        effectiveConnectionAuth({ provider: "cadet", auth: stored }),
      ).toEqual({ type: "platform" });
    }
  });

  test("payload-carrying rows keep their stored auth verbatim", () => {
    const keyed: Auth = { type: "api_key", credential: "vault/anthropic" };
    expect(
      effectiveConnectionAuth({ provider: "anthropic", auth: keyed }),
    ).toBe(keyed);
    const subscription: Auth = {
      type: "oauth_subscription",
      credential: "vault/openai",
    };
    expect(
      effectiveConnectionAuth({ provider: "openai", auth: subscription }),
    ).toBe(subscription);
  });

  test("a deliberately keyed keyless provider keeps its key", () => {
    // Keyless means no key REQUIRED, not no key possible: the ollama adapter
    // accepts one, so stored api_key auth on an ollama row is payload and
    // must never be derived away.
    const keyed: Auth = { type: "api_key", credential: "vault/ollama" };
    expect(effectiveConnectionAuth({ provider: "ollama", auth: keyed })).toBe(
      keyed,
    );
  });
});

describe("cadet connection persistence (DB round-trip)", () => {
  // Guards the P1: a persisted `provider: "cadet"` row must survive the DB
  // loaders and create route, which validate against VALID_CONNECTION_PROVIDERS.
  // Without the sentinel on that allowlist these all reject the row and the
  // routing above never runs on a real config.
  test("createConnection accepts a cadet sentinel row", () => {
    const db = setupDb();
    const result = createConnection(db, {
      name: "cadet",
      provider: "cadet",
      auth: { type: "platform" },
      label: "Cadet",
    });
    expect(result.ok).toBe(true);
  });

  test("getConnection loads a persisted cadet row (not dropped as invalid)", () => {
    const db = setupDb();
    createConnection(db, {
      name: "cadet",
      provider: "cadet",
      auth: { type: "platform" },
    });
    const loaded = getConnection(db, "cadet");
    expect(loaded).not.toBeNull();
    expect(loaded?.provider).toBe("cadet");
    expect(isCadetCloudConnection(loaded!)).toBe(true);
  });

  test("listConnections includes a persisted cadet row", () => {
    const db = setupDb();
    createConnection(db, {
      name: "cadet",
      provider: "cadet",
      auth: { type: "platform" },
    });
    const names = listConnections(db).map((c) => c.name);
    expect(names).toContain("cadet");
  });
});
