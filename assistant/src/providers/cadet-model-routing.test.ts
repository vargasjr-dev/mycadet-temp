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

import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import {
  resetFallbackBreaker,
  shouldSkipPrimary,
} from "../providers/fallback-breaker.js";
import { credentialKey } from "../security/credential-key.js";
import { setSecureKeyAsync } from "../security/secure-keys.js";
import { CallSiteRoutingProvider } from "./call-site-routing.js";
import type { Message, Provider, ProviderResponse } from "./types.js";

describe("cloud fallback dispatch", () => {
  /**
   * Managed backup-profile dispatch against a mocked cloud proxy.
   *
   * The primary test path includes `CallSiteRoutingProvider`, connection
   * selection, the real adapter factory, retry escalation, and provider clients.
   * Only the remote cloud proxy is replaced with a local HTTP server.
   */

  interface UpstreamRequest {
    path: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }

  const requests: UpstreamRequest[] = [];
  let anthropicMode: "serve" | "retired" | "unavailable" = "serve";

  const ANTHROPIC_PATH = "/v1/runtime-proxy/anthropic";
  const OPENAI_PATH = "/v1/runtime-proxy/openai";

  function anthropicCompletion(): Response {
    const events = [
      {
        type: "message_start",
        message: {
          id: "msg_fallback_01",
          type: "message",
          role: "assistant",
          content: [],
          model: "claude-opus-5",
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 7, output_tokens: 1 },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "served by the backup" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 4 },
      },
      { type: "message_stop" },
    ];
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const event of events) {
          controller.enqueue(
            encoder.encode(
              `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
            ),
          );
        }
        controller.close();
      },
    });
    return new Response(stream, {
      headers: { "Content-Type": "text/event-stream" },
    });
  }

  function upstreamUnavailable(): Response {
    return new Response(
      JSON.stringify({ error: { message: "upstream unavailable" } }),
      {
        status: 503,
        headers: { "content-type": "application/json", "retry-after": "0.01" },
      },
    );
  }

  function modelRetired(): Response {
    return new Response(
      JSON.stringify({
        type: "error",
        error: { type: "not_found_error", message: "model: unknown model id" },
      }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
  }

  let server: ReturnType<typeof Bun.serve> | undefined;

  const MESSAGES: Message[] = [
    { role: "user", content: [{ type: "text", text: "hi" }] },
  ];

  const ASSISTANT_API_KEY = credentialKey("cadet", "assistant_api_key");
  const BYOK_CREDENTIAL = credentialKey("anthropic", "api_key");

  const cadetConnection: ProviderConnection = {
    name: "cadet",
    provider: "cadet",
    auth: { type: "platform" },
    label: "Cadet",
    createdAt: 0,
    updatedAt: 0,
    isManaged: true,
    baseUrl: null,
    models: null,
  };

  const byokConnection: ProviderConnection = {
    name: "anthropic-personal",
    provider: "anthropic",
    auth: { type: "api_key", credential: BYOK_CREDENTIAL },
    label: "Anthropic (personal)",
    createdAt: 0,
    updatedAt: 0,
    isManaged: false,
    baseUrl: null,
    models: null,
  };

  function managedAuth(proxyPath: string): ResolvedAuth {
    if (server === undefined) {
      throw new Error("test proxy is not running");
    }
    return {
      kind: "header",
      headers: { Authorization: "Bearer test-assistant-key" },
      baseUrl: `http://127.0.0.1:${server.port}${proxyPath}`,
    };
  }

  function requestsTo(proxyPath: string): UpstreamRequest[] {
    return requests.filter((request) => request.path.startsWith(proxyPath));
  }

  function createManagedAdapter(upstream: string, model: string): Provider {
    const proxyPath =
      upstream === "openai"
        ? OPENAI_PATH
        : upstream === "anthropic"
          ? ANTHROPIC_PATH
          : null;
    if (proxyPath === null) {
      throw new Error(`unsupported test upstream: ${upstream}`);
    }
    const provider = createAdapterFromConnection(
      cadetConnection,
      managedAuth(proxyPath),
      {
        model,
        provider: upstream,
        streamTimeoutMs: 30_000,
      },
    );
    if (provider === null) {
      throw new Error(`failed to create ${upstream} test adapter`);
    }
    return provider;
  }

  /**
   * Construct the production wrapper order that calls use. The connection
   * resolver builds the cloud adapter for the provider/model selected by the
   * call-site router, so fallback eligibility sees the original call-site
   * options while the primary transport matches the resolved route.
   */
  function createRoutedCloudProvider(): Provider {
    const defaultProvider = createManagedAdapter("openai", "gpt-5.6-sol");
    return new CallSiteRoutingProvider(
      defaultProvider,
      async (connectionName, expectedProvider, model) => {
        if (connectionName !== "cadet" || model === undefined) {
          return null;
        }
        const upstream =
          expectedProvider === "cadet"
            ? getCloudUpstream(model)
            : expectedProvider;
        return upstream === undefined || upstream === null
          ? null
          : createManagedAdapter(upstream, model);
      },
      defaultProvider.routeAttribution,
    );
  }

  async function captureError(promise: Promise<unknown>): Promise<unknown> {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error("expected the promise to reject");
  }

  beforeAll(async () => {
    // CES is the only credential store now — pin the memory backend FIRST so
    // the seeded credentials below land somewhere real instead of reporting
    // unreachable in CI (no live CES sibling).
    useMemorySecureKeys();
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        let body: Record<string, unknown> = {};
        try {
          body = jsonObjectSchema.parse(await req.json());
        } catch {
          // The request path is sufficient for non-JSON probes.
        }
        requests.push({
          path: url.pathname,
          headers: Object.fromEntries(req.headers.entries()),
          body,
        });
        if (url.pathname.startsWith(ANTHROPIC_PATH)) {
          if (anthropicMode === "retired") {
            return modelRetired();
          }
          return anthropicMode === "unavailable"
            ? upstreamUnavailable()
            : anthropicCompletion();
        }
        return upstreamUnavailable();
      },
    });
    // The production fallback resolver re-resolves auth through
    // `resolveCloudBaseUrl()`, which reads the `cloud` config section (and then
    // `CADET_CLOUD_URL`, which the test preload pins to the hosted test
    // cloud). Seed the mock server under the key the schema actually defines,
    // so the backup adapter points at the mock instead of the real platform.
    setConfig("cloud", { baseUrl: `http://127.0.0.1:${server.port}` });
    await setSecureKeyAsync(ASSISTANT_API_KEY, "test-assistant-key");
    await setSecureKeyAsync(BYOK_CREDENTIAL, "test-byok-key");
  });

  afterAll(() => {
    server?.stop(true);
  });

  beforeEach(() => {
    resetFallbackBreaker();
  });

  afterEach(() => {
    requests.length = 0;
    anthropicMode = "serve";
  });

  describe("cloud fallback dispatch", () => {
    test("a cloud default outage is served through the routed backup profile", async () => {
      setConfig("llm", { activeProfile: "quality-optimized" });
      const provider = createRoutedCloudProvider();

      const response: ProviderResponse = await provider.sendMessage(MESSAGES, {
        config: { callSite: "mainAgent" },
      });

      expect(requestsTo(OPENAI_PATH).length).toBeGreaterThan(1);
      const backup = requestsTo(ANTHROPIC_PATH);
      expect(backup.length).toBe(1);
      expect(backup[0].body.model).toBe("claude-opus-5");
      expect(backup[0].body.max_tokens).toBe(32000);
      expect(backup[0].body.thinking).toMatchObject({ type: "adaptive" });
      expect(backup[0].headers["x-cadet-inference-profile"]).toBe(
        "quality-optimized-backup",
      );
      expect(response.actualInferenceProfile).toBe("quality-optimized-backup");
      expect(response.actualProvider).toBe("anthropic");
    });

    test.each([
      ["model", "gpt-5.6-sol"],
      ["provider", "openai"],
    ] as const)(
      "a persisted call-site %s pin never falls back",
      async (field, value) => {
        setConfig("llm", {
          activeProfile: "quality-optimized",
          callSites: { mainAgent: { [field]: value } },
        });
        const provider = createRoutedCloudProvider();

        const error = await captureError(
          provider.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
        );

        expect(error).toMatchObject({ provider: "openai" });
        expect(requestsTo(OPENAI_PATH).length).toBeGreaterThan(1);
        expect(requestsTo(ANTHROPIC_PATH)).toHaveLength(0);
        expect(shouldSkipPrimary({ upstream: "openai" })).toBe(false);
      },
    );

    test("a BYOK connection never installs automatic fallback routing", async () => {
      setConfig("llm", {
        profiles: {
          "byok-primary": {
            source: "user",
            provider: "anthropic",
            model: "claude-opus-5",
            maxTokens: 1024,
          },
        },
        activeProfile: "byok-primary",
      });
      anthropicMode = "retired";
      const provider = createAdapterFromConnection(
        byokConnection,
        {
          kind: "header",
          headers: { Authorization: "Bearer test-byok-key" },
          baseUrl: `http://127.0.0.1:${server?.port}${ANTHROPIC_PATH}`,
        },
        { model: "claude-opus-5", streamTimeoutMs: 30_000 },
      );
      expect(provider).not.toBeNull();

      const error = await captureError(
        provider!.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
      );

      expect(error).toMatchObject({ statusCode: 404 });
      expect(new Set(requests.map((request) => request.body.model))).toEqual(
        new Set(["claude-opus-5"]),
      );
    });

    test("a custom cloud profile has no automatic fallback contract", async () => {
      setConfig("llm", {
        profiles: {
          custom: {
            source: "user",
            provider: "cadet",
            model: "claude-opus-5",
            maxTokens: 1024,
          },
        },
        activeProfile: "custom",
      });
      anthropicMode = "retired";
      const provider = createRoutedCloudProvider();

      const error = await captureError(
        provider.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
      );

      expect(error).toMatchObject({ statusCode: 404 });
      expect(new Set(requests.map((request) => request.body.model))).toEqual(
        new Set(["claude-opus-5"]),
      );
    });

    test("a user shadow cannot change the code-owned backup route", async () => {
      setConfig("llm", {
        profiles: {
          "quality-optimized-backup": {
            source: "user",
            provider: "missing-connection-entry",
            model: "custom-model",
          },
        },
        activeProfile: "quality-optimized",
      });
      const provider = createRoutedCloudProvider();

      const response = await provider.sendMessage(MESSAGES, {
        config: { callSite: "mainAgent" },
      });

      const backup = requestsTo(ANTHROPIC_PATH);
      expect(backup).toHaveLength(1);
      expect(backup[0].body.model).toBe("claude-opus-5");
      expect(response.actualInferenceProfile).toBe("quality-optimized-backup");
    });

    test("a failed backup preserves the primary error and does not count as served", async () => {
      setConfig("llm", { activeProfile: "quality-optimized" });
      anthropicMode = "unavailable";
      const provider = createRoutedCloudProvider();

      const error = await captureError(
        provider.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
      );

      expect(error).toMatchObject({ provider: "openai" });
      expect(requestsTo(OPENAI_PATH).length).toBeGreaterThan(1);
      expect(requestsTo(ANTHROPIC_PATH).length).toBeGreaterThan(0);
      expect(shouldSkipPrimary({ upstream: "openai" })).toBe(false);
    });

    test("a served backup opens the breaker for the routed primary", async () => {
      setConfig("llm", { activeProfile: "quality-optimized" });
      const provider = createRoutedCloudProvider();

      await provider.sendMessage(MESSAGES, {
        config: { callSite: "mainAgent" },
      });
      expect(shouldSkipPrimary({ upstream: "openai" })).toBe(true);

      requests.length = 0;
      const response = await provider.sendMessage(MESSAGES, {
        config: { callSite: "mainAgent" },
      });

      expect(requestsTo(OPENAI_PATH)).toHaveLength(0);
      expect(requestsTo(ANTHROPIC_PATH)).toHaveLength(1);
      expect(response.actualInferenceProfile).toBe("quality-optimized-backup");
    });
  });
});
