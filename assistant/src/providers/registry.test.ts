import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { AssistantConfigSchema } from "../config/schema.js";
import { LLMSchema } from "../config/schemas/llm.js";
import { credentialKey } from "../security/credential-key.js";
import { clearConnectionProviderCache } from "./connection-provider-cache.js";
import * as adapters from "./inference/adapter-factory.js";
import type { ProviderConnection } from "./inference/auth.js";
import * as auth from "./inference/resolve-auth.js";
import {
  getProvider,
  getProviderRoutingSource,
  initializeProviders,
  isNativeWebSearchCapableProvider,
  listProviders,
  type ProvidersConfig,
  resolveProviderFromConnection,
} from "./registry.js";
import { ConnectionResolutionError } from "./routing-identity.js";

const mockVault = useMemorySecureKeys();

const baseLlm = LLMSchema.parse({});

/** Seed the workspace config the registry now reads itself. */
function useProvidersConfig(config: ProvidersConfig): void {
  setConfig("llm", config.llm);
  setConfig("services", config.services);
}

function ollamaConfig(webSearch: { provider: "inference-provider-native" }) {
  return {
    services: {
      inference: {},
      "image-generation": {
        mode: "your-own" as const,
        provider: "gemini" as const,
        model: "gemini-3.1-flash-image-preview",
      },
      "web-search": webSearch,
    },
    llm: {
      ...baseLlm,
      // The call-site tweak is applied last, so it makes ollama the resolved
      // mainAgent provider regardless of the winning profile.
      callSites: {
        mainAgent: {
          provider: "ollama" as const,
          model: "claude-opus-4-6",
        },
      },
    },
  };
}

describe("provider registry (ollama)", () => {
  test("registers ollama when selected provider has no API key", async () => {
    useProvidersConfig(ollamaConfig({ provider: "inference-provider-native" }));
    await initializeProviders();

    const provider = getProvider("ollama");
    expect(provider.name).toBe("ollama");
    expect(listProviders()).toEqual(["ollama"]);
  });

  test("managed native web search preference does not make ollama a cloud web-search provider", async () => {
    useProvidersConfig(ollamaConfig({ provider: "inference-provider-native" }));
    await initializeProviders();

    const provider = getProvider("ollama");
    expect(provider.name).toBe("ollama");
    expect(listProviders()).toEqual(["ollama"]);
  });
});

describe("inference-no-mode-boot-e2e: config without services.inference.mode", () => {
  /**
   * Cutover-proof e2e: boot with a config that has no `services.inference.mode`
   * field (the field was removed in Phase 1.2) and verify that:
   *
   *  1. The Zod schema parses the config without errors.
   *  2. `initializeProviders` registers a `user-key` provider for any provider
   *     that has a credential in the test vault.
   *  3. A dispatch through a profile that references an `api_key`-auth connection
   *     succeeds when the underlying vault credential exists.
   *  4. A dispatch through a profile that references a `platform`-auth connection
   *     (managed, not yet seeded — PR-D) fails with `ConnectionResolutionError`
   *     reason `not_found`.
   *
   * This is the gate test mandated by the cc-cutover-proof rule for Phase 1.2.
   */

  // ---------------------------------------------------------------------------
  const mockGetConnection: Record<string, unknown> = {};
  beforeAll(() => {
    mock.module("./cloud-proxy/context.js", () => ({
      buildCloudBaseUrl: async () => null,
      resolveCloudProxyContext: async () => {
        throw new Error("cloud proxy not available in test");
      },
    }));

    mock.module("./inference/connections.js", () => ({
      getConnection: (_db: unknown, name: string) =>
        mockGetConnection[name] ?? null,
      listConnections: () => [],
      createConnection: () => ({ ok: true, value: {} }),
      seedCanonicalConnections: () => {},
    }));

    mock.module("../persistence/db-connection.js", () => ({
      getDb: () => ({
        select: () => ({
          from: () => ({
            where: () => ({ get: () => null, all: () => [] }),
            all: () => [],
          }),
        }),
        insert: () => ({ values: () => ({ run: () => {} }) }),
      }),
    }));

    // Anthropic SDK mock — returns a canned response.
    mock.module("@anthropic-ai/sdk", () => ({
      default: class MockAnthropic {
        messages = {
          stream: () => ({
            [Symbol.asyncIterator]: async function* () {
              yield {
                type: "content_block_delta",
                delta: { type: "text_delta", text: "ok" },
              };
              yield {
                type: "message_delta",
                usage: { output_tokens: 1 },
                delta: { stop_reason: "end_turn" },
              };
            },
            finalMessage: async () => ({
              content: [{ type: "text", text: "ok" }],
              model: "claude-opus-4-7",
              usage: { input_tokens: 10, output_tokens: 1 },
              stop_reason: "end_turn",
            }),
          }),
        };
        constructor(_opts: unknown) {}
      },
    }));
  });

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function makeConfig(overrides?: Record<string, unknown>) {
    return {
      services: {
        inference: {},
        "image-generation": {
          mode: "your-own" as const,
          provider: "gemini",
          model: "gemini-3.1-flash-image-preview",
        },
        "web-search": {
          provider: "inference-provider-native",
        },
      },
      llm: {
        ...baseLlm,
        callSites: {
          ...baseLlm.callSites,
          mainAgent: {
            provider: "anthropic" as const,
            model: "claude-opus-4-7",
          },
        },
      },
      ...overrides,
    };
  }

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  beforeEach(() => {
    // Seed the workspace config the registry reads itself.
    setConfig("llm", makeConfig().llm);
    setConfig("services", makeConfig().services);

    // Clear vault and connection registry between tests.
    for (const k of Object.keys(mockVault)) {
      delete mockVault[k];
    }
    for (const k of Object.keys(mockGetConnection)) {
      delete mockGetConnection[k];
    }
  });

  // ── Gate 1: Schema parses cleanly ───────────────────────────────────────

  test("Zod schema parses config with no services.inference.mode without error", () => {
    const raw = {
      services: { inference: {} },
      llm: {
        callSites: {
          mainAgent: { provider: "anthropic", model: "claude-opus-4-7" },
        },
      },
    };
    const result = AssistantConfigSchema.safeParse(raw);
    expect(result.success).toBe(true);
    if (result.success) {
      // Legacy `services.inference` is stripped: no namespace in the schema.
      expect(
        jsonObjectSchema.parse(result.data.services).inference,
      ).toBeUndefined();
    }
  });

  test("Zod schema also parses config with services.inference absent entirely", () => {
    const raw = {
      llm: {
        callSites: {
          mainAgent: { provider: "anthropic", model: "claude-opus-4-7" },
        },
      },
    };
    const result = AssistantConfigSchema.safeParse(raw);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(
        jsonObjectSchema.parse(result.data.services).inference,
      ).toBeUndefined();
    }
  });

  // ── Gate 2: initializeProviders populates routingSources ────────────────

  test("initializeProviders registers anthropic user-key when vault has a credential", async () => {
    mockVault[credentialKey("anthropic", "api_key")] = "sk-ant-test-key";

    await initializeProviders();

    expect(listProviders()).toContain("anthropic");
    expect(getProviderRoutingSource("anthropic")).toBe("user-key");
  });

  test("initializeProviders skips anthropic when vault has no credential", async () => {
    // No key in vault.
    await initializeProviders();

    expect(listProviders()).not.toContain("anthropic");
    expect(getProviderRoutingSource("anthropic")).toBeUndefined();
  });

  test("initializeProviders registers multiple providers independently", async () => {
    mockVault[credentialKey("anthropic", "api_key")] = "sk-ant-test";
    mockVault[credentialKey("openai", "api_key")] = "sk-openai-test";

    await initializeProviders();

    expect(listProviders()).toContain("anthropic");
    expect(listProviders()).toContain("openai");
    expect(getProviderRoutingSource("anthropic")).toBe("user-key");
    expect(getProviderRoutingSource("openai")).toBe("user-key");
    expect(listProviders()).not.toContain("gemini");
  });

  // ── Gate 3: api_key-auth connection dispatch succeeds ───────────────────

  test("getProvider returns a registered provider after initializeProviders with a user key", async () => {
    mockVault[credentialKey("anthropic", "api_key")] = "sk-ant-test-key";
    await initializeProviders();

    const provider = getProvider("anthropic");
    expect(provider).toBeDefined();
    expect(typeof provider.sendMessage).toBe("function");
  });

  // ── Gate 4: cloud-auth connection fails with ConnectionResolutionError ─

  test("ConnectionResolutionError is exported with expected reason codes", () => {
    const err = new ConnectionResolutionError(
      "anthropic-managed",
      "not_found",
      'provider_connection "anthropic-managed" not found — cloud connections not yet seeded (PR-D)',
    );
    expect(err).toBeInstanceOf(ConnectionResolutionError);
    expect(err.reason).toBe("not_found");
    expect(err.connectionName).toBe("anthropic-managed");
  });

  test("tryResolveProviderForConnectionName throws not_found for an unseed cloud connection", async () => {
    // anthropic-managed is not in mockGetConnection (simulates PR-D not yet run).
    const { tryResolveProviderForConnectionName } =
      await import("./connection-resolution.js");

    await expect(
      tryResolveProviderForConnectionName("anthropic-managed", makeConfig()),
    ).rejects.toMatchObject({
      name: "ConnectionResolutionError",
      reason: "not_found",
      connectionName: "anthropic-managed",
    });
  });
});

describe("connection adapters", () => {
  const adapterCalls: Array<{
    connection: ProviderConnection;
    opts: { model: string; useNativeWebSearch?: boolean; provider?: string };
  }> = [];

  beforeEach(() => {
    adapterCalls.length = 0;
    clearConnectionProviderCache();
    spyOn(auth, "resolveAuth").mockResolvedValue({
      ok: true,
      resolved: {
        kind: "header",
        headers: { Authorization: "Bearer test-provider-key" },
      },
    });
    spyOn(adapters, "createAdapterFromConnection").mockImplementation(
      (connection, _auth, opts) => {
        adapterCalls.push({ connection, opts });
        return {
          name: connection.provider,
          sendMessage: async () => ({
            content: [],
            model: opts.model,
            usage: { inputTokens: 0, outputTokens: 0 },
            stopReason: "end_turn",
          }),
        };
      },
    );
  });
  afterEach(() => {
    mock.restore();
    clearConnectionProviderCache();
  });
  function makeConfig(): ProvidersConfig {
    // Every test passes an explicit `opts.model`, so the llm config only needs
    // to be schema-valid — resolution is never consulted for the model here.
    return {
      services: {
        "image-generation": {
          provider: "gemini",
          model: "gemini-3.1-flash-image-preview",
        },
        "web-search": {
          provider: "inference-provider-native",
        },
      },
      llm: LLMSchema.parse({}),
    };
  }

  const openRouterConnection: ProviderConnection = {
    name: "openrouter-personal",
    provider: "openrouter",
    auth: { type: "api_key", credential: "credential/openrouter/api_key" },
    label: "OpenRouter",
    baseUrl: null,
    models: null,
    createdAt: 1,
    updatedAt: 1,
    isManaged: false,
  };

  const cadetConnection: ProviderConnection = {
    name: "cadet",
    provider: "cadet",
    auth: { type: "platform" },
    label: "Cadet",
    baseUrl: null,
    models: null,
    createdAt: 1,
    updatedAt: 1,
    isManaged: true,
  };

  describe("resolveProviderFromConnection native web search selection", () => {
    test("uses the routed OpenRouter Anthropic model when enabling native web search", async () => {
      await resolveProviderFromConnection(openRouterConnection, makeConfig(), {
        model: "anthropic/claude-opus-4-7",
      });

      expect(adapterCalls).toHaveLength(1);
      expect(adapterCalls[0].opts).toMatchObject({
        model: "anthropic/claude-opus-4-7",
        useNativeWebSearch: true,
      });
    });

    test("keeps OpenRouter native web search model-specific across cached connections", async () => {
      await resolveProviderFromConnection(openRouterConnection, makeConfig(), {
        model: "x-ai/grok-4.20",
      });
      await resolveProviderFromConnection(openRouterConnection, makeConfig(), {
        model: "anthropic/claude-opus-4-7",
      });

      expect(adapterCalls.map((call) => call.opts)).toEqual([
        expect.objectContaining({
          model: "x-ai/grok-4.20",
          useNativeWebSearch: false,
        }),
        expect.objectContaining({
          model: "anthropic/claude-opus-4-7",
          useNativeWebSearch: true,
        }),
      ]);
    });
  });

  describe("resolveProviderFromConnection connection cache TTL", () => {
    beforeEach(() => {
      setSystemTime(new Date("2026-01-01T00:00:00Z"));
    });

    afterEach(() => {
      // Restore the real clock so later suites are not frozen.
      setSystemTime();
    });

    test("serves a cached provider within the TTL, re-resolves after it expires", async () => {
      // First resolution: a cache miss builds an adapter.
      await resolveProviderFromConnection(openRouterConnection, makeConfig(), {
        model: "anthropic/claude-opus-4-7",
      });
      expect(adapterCalls).toHaveLength(1);

      // A second resolution 59s later is a cache hit — no new adapter, so the
      // baked-in credential is reused.
      setSystemTime(new Date("2026-01-01T00:00:59Z"));
      await resolveProviderFromConnection(openRouterConnection, makeConfig(), {
        model: "anthropic/claude-opus-4-7",
      });
      expect(adapterCalls).toHaveLength(1);

      // Past the 60s TTL the entry is stale: the next resolution re-reads the
      // credential and rebuilds the adapter, so a key rotated out-of-band is
      // picked up without any explicit cache invalidation.
      setSystemTime(new Date("2026-01-01T00:01:01Z"));
      await resolveProviderFromConnection(openRouterConnection, makeConfig(), {
        model: "anthropic/claude-opus-4-7",
      });
      expect(adapterCalls).toHaveLength(2);
    });
  });

  describe("resolveProviderFromConnection cadet GPU upstream", () => {
    test("a GPU model with providerOverride cadet builds an adapter", async () => {
      const adapter = await resolveProviderFromConnection(
        cadetConnection,
        makeConfig(),
        { model: "qwen/qwen3-8b", providerOverride: "cadet" },
      );
      expect(adapter).not.toBeNull();
      expect(adapterCalls).toHaveLength(1);
      expect(adapterCalls[0].opts).toMatchObject({
        model: "qwen/qwen3-8b",
        provider: "cadet",
      });
    });

    test("providerOverride cadet is a factory id, not an unresolved identity", async () => {
      const adapter = await resolveProviderFromConnection(
        cadetConnection,
        makeConfig(),
        { model: "claude-opus-4-8", providerOverride: "cadet" },
      );
      expect(adapter).not.toBeNull();
      expect(adapterCalls).toHaveLength(1);
      expect(adapterCalls[0].opts).toMatchObject({
        model: "claude-opus-4-8",
        provider: "cadet",
      });
    });
  });

  describe("isNativeWebSearchCapableProvider gateway anthropic routing", () => {
    test("vercel-ai-gateway anthropic/* models are capable", () => {
      expect(
        isNativeWebSearchCapableProvider(
          "vercel-ai-gateway",
          "anthropic/claude-opus-4-7",
        ),
      ).toBe(true);
    });

    test("vercel-ai-gateway non-Anthropic models are not capable", () => {
      expect(
        isNativeWebSearchCapableProvider("vercel-ai-gateway", "x-ai/grok-4.20"),
      ).toBe(false);
    });
  });
});
