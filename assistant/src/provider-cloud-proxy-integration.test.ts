import { beforeEach, describe, expect, mock, test } from "bun:test";

import type {
  GenerateContentParameters,
  GoogleGenAIOptions,
} from "@google/genai";
import { z } from "zod";

import { jsonObjectSchema } from "./__tests__/helpers/json-object-schema.js";
import { useMemorySecureKeyMap } from "./__tests__/helpers/secure-keys.js";
import type { Services } from "./config/schemas/services.js";
import { PLATFORM_PROVIDER_META } from "./providers/cloud-proxy/provider-meta.js";
import { credentialKey } from "./security/credential-key.js";

// ---------------------------------------------------------------------------
// Mock @google/genai to capture constructor arguments for Gemini base URL
// assertions. Must be before importing the registry.
// ---------------------------------------------------------------------------
let lastGeminiConstructorOpts: GoogleGenAIOptions | null = null;
let lastGeminiGenerateContentStreamParams: GenerateContentParameters | null =
  null;

mock.module("@google/genai", () => ({
  GoogleGenAI: class MockGoogleGenAI {
    constructor(opts: GoogleGenAIOptions) {
      lastGeminiConstructorOpts = opts;
    }
    models = {
      generateContentStream: async (params: GenerateContentParameters) => {
        lastGeminiGenerateContentStreamParams = params;
        return {
          [Symbol.asyncIterator]: async function* () {
            /* no chunks */
          },
        };
      },
    };
  },
  ApiError: class FakeApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
      this.name = "ApiError";
    }
  },
}));

// ---------------------------------------------------------------------------
// Mock OpenAI SDK to capture OpenAI/Fireworks tool definitions and preserve
// constructor baseURL assertions. Must be before importing the registry.
// ---------------------------------------------------------------------------

mock.module("openai", () => {
  class FakeAPIError extends Error {
    status: number;
    headers: Record<string, string>;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
      this.headers = {};
      this.name = "APIError";
    }
  }

  class MockOpenAI {
    static APIError = FakeAPIError;
    clientOpts: Record<string, unknown>;
    baseURL: string;

    constructor(opts: Record<string, unknown>) {
      this.clientOpts = opts;
      this.baseURL = String(opts.baseURL ?? "");
    }

    chat = {
      completions: {
        create: (_params: Record<string, unknown>) => {
          return (async function* () {
            yield {
              choices: [
                {
                  delta: { content: "OK" },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
              model: "gpt-4o",
            };
          })();
        },
      },
    };
  }

  return {
    default: MockOpenAI,
  };
});

// ---------------------------------------------------------------------------
// Mock the underlying dependencies that the real context module relies on.
// This avoids mocking the context module directly and prevents mock conflicts
// with context.test.ts (which also mocks these same underlying deps).
// ---------------------------------------------------------------------------
const defaultWebSearchService: Services["web-search"] = {
  provider: "inference-provider-native",
};

mock.module("./config/env.js", () => ({
  resolveCloudBaseUrl: () => mockCloudBaseUrl,
  getCloudAssistantId: () => mockCloudAssistantId,
}));

// The REAL secure-keys module pinned to a live memory backend; managed
// credentials are seeded under their real credentialKey lookups.
const secureKeys = useMemorySecureKeyMap();

import { setConfig } from "./__tests__/helpers/set-config.js";
import { LLMSchema } from "./config/schemas/llm.js";
import type { ProvidersConfig } from "./providers/registry.js";
import {
  getProvider,
  getProviderRoutingSource,
  initializeProviders,
  listProviders,
} from "./providers/registry.js";
import type { Message } from "./providers/types.js";

/** Seed the workspace config the registry now reads itself. */
function useProvidersConfig(config: ProvidersConfig): void {
  setConfig("llm", config.llm);
  setConfig("services", config.services);
}

function makeProvidersConfig(
  provider: string,
  model: string,
  webSearch: Services["web-search"] = defaultWebSearchService,
): ProvidersConfig {
  return {
    services: {
      "image-generation": {
        provider: "gemini",
        model: "gemini-3.1-flash-image-preview",
      },
      "web-search": webSearch,
    },
    // The mainAgent call-site tweak is applied last by the resolver, so it
    // fully determines the provider/model the registry resolves at boot.
    llm: LLMSchema.parse({
      callSites: { mainAgent: { provider, model } },
    }),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PLATFORM_BASE = "https://test-cloud.mycadet.ai";
const MANAGED_API_KEY = "ast-managed-key-123";
const PLATFORM_ASSISTANT_ID = "assistant-abc123";

const DIRECT_OR_MANAGED_PROVIDER_KEYS: string[] = [
  "openai",
  "anthropic",
  "gemini",
  "fireworks",
  "openrouter",
];
const MANAGED_FALLBACK_PROVIDERS: string[] = [
  "anthropic",
  "cadet",
  "gemini",
  "openai",
  "fireworks",
  "together",
  "typesafe",
];

let mockCloudBaseUrl = "";
let mockCloudAssistantId = "";

function enableCloudProxy() {
  mockCloudBaseUrl = PLATFORM_BASE;
  mockCloudAssistantId = PLATFORM_ASSISTANT_ID;
  secureKeys.set(
    credentialKey("cadet", "platform_assistant_id"),
    PLATFORM_ASSISTANT_ID,
  );
  secureKeys.set(credentialKey("cadet", "assistant_api_key"), MANAGED_API_KEY);
}

function disableCloudProxy() {
  mockCloudBaseUrl = "";
  mockCloudAssistantId = "";
  secureKeys.delete(credentialKey("cadet", "platform_assistant_id"));
  secureKeys.delete(credentialKey("cadet", "assistant_api_key"));
}

const clientBaseUrlSchema = z.object({
  client: z.object({ baseURL: z.string() }),
});

function unwrapInnermostProvider(provider: unknown) {
  let current = provider;
  while (
    current &&
    typeof current === "object" &&
    "inner" in current &&
    current.inner
  ) {
    current = current.inner;
  }
  return clientBaseUrlSchema.parse(current);
}

/**
 * Set mock secure keys with a user key for every provider in `names`.
 */
let userKeyNames: string[] = [];
function setUserKeysFor(...names: string[]): void {
  for (const n of names) {
    const key = credentialKey(n, "api_key");
    secureKeys.set(key, `user-key-${n}`);
    userKeyNames.push(key);
  }
}
function clearUserKeys(): void {
  for (const key of userKeyNames) {
    secureKeys.delete(key);
  }
  userKeyNames = [];
}

function userMsg(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  disableCloudProxy();
  clearUserKeys();
  lastGeminiConstructorOpts = null;
  lastGeminiGenerateContentStreamParams = null;
  // Reset the workspace config to pure schema defaults (the default
  // web-search service — your-own / inference-provider-native — IS the
  // schema default, so only divergent tests seed `services`).
  setConfig("llm", {});
  setConfig("services", {});
});

describe("cloud proxy integration — credential precedence", () => {
  describe("user keys present → providers use direct connections (not proxy)", () => {
    test.each(DIRECT_OR_MANAGED_PROVIDER_KEYS)(
      "%s routes via user-key when user key is provided regardless of managed context",
      async (provider: string) => {
        enableCloudProxy();
        setUserKeysFor(provider);
        useProvidersConfig(makeProvidersConfig(provider, "test-model"));
        await initializeProviders();
        expect(listProviders()).toContain(provider);
        expect(getProviderRoutingSource(provider)).toBe("user-key");
      },
    );

    test("all five configured providers route via user-key when user keys exist", async () => {
      enableCloudProxy();
      setUserKeysFor(...DIRECT_OR_MANAGED_PROVIDER_KEYS);
      useProvidersConfig(makeProvidersConfig("anthropic", "test-model"));
      await initializeProviders();
      const registered = listProviders();
      for (const p of DIRECT_OR_MANAGED_PROVIDER_KEYS) {
        expect(registered).toContain(p);
        expect(getProviderRoutingSource(p)).toBe("user-key");
      }
    });

    test("user keys still route via user-key when managed context is disabled", async () => {
      disableCloudProxy();
      setUserKeysFor(...DIRECT_OR_MANAGED_PROVIDER_KEYS);
      useProvidersConfig(makeProvidersConfig("anthropic", "test-model"));
      await initializeProviders();
      const registered = listProviders();
      for (const p of DIRECT_OR_MANAGED_PROVIDER_KEYS) {
        expect(registered).toContain(p);
        expect(getProviderRoutingSource(p)).toBe("user-key");
      }
    });
  });

  describe("user keys absent + managed context available → providers use cloud proxy", () => {
    test.each(MANAGED_FALLBACK_PROVIDERS)(
      "%s routes via cloud-proxy when no user key",
      async (provider: string) => {
        enableCloudProxy();
        clearUserKeys();
        useProvidersConfig(makeProvidersConfig("anthropic", "test-model"));
        await initializeProviders();
        expect(listProviders()).toContain(provider);
        expect(getProviderRoutingSource(provider)).toBe("cloud-proxy");
      },
    );

    test("managed bootstrap registers every managed-routable catalog provider", async () => {
      enableCloudProxy();
      clearUserKeys();
      useProvidersConfig(makeProvidersConfig("anthropic", "test-model"));
      await initializeProviders();
      expect([...listProviders()].sort()).toEqual(
        [...MANAGED_FALLBACK_PROVIDERS].sort(),
      );
      for (const provider of MANAGED_FALLBACK_PROVIDERS) {
        expect(getProviderRoutingSource(provider)).toBe("cloud-proxy");
      }
      expect(getProviderRoutingSource("openrouter")).toBeUndefined();
    });

    test("managed typesafe sends System One through the typesafe proxy path with the assistant key", async () => {
      enableCloudProxy();
      clearUserKeys();
      useProvidersConfig(makeProvidersConfig("anthropic", "test-model"));
      await initializeProviders();

      const provider = getProvider("typesafe");
      const originalFetch = globalThis.fetch;
      let capturedUrl = "";
      let capturedHeaders = new Headers();
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          capturedUrl = String(input);
          capturedHeaders = new Headers(init?.headers);
          return new Response(
            JSON.stringify({
              model: "jev-latest",
              answers: {},
              usage: { input_tokens: 1, output_tokens: 0 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
        { preconnect: originalFetch.preconnect },
      );
      try {
        await provider.sendMessage([userMsg("hello")], {
          config: { model: "jev-latest" },
        });
      } finally {
        globalThis.fetch = originalFetch;
      }

      expect(capturedUrl).toBe(
        `${PLATFORM_BASE}/v1/runtime-proxy/typesafe/v1/systemone`,
      );
      expect(capturedHeaders.get("Authorization")).toBe(
        `Bearer ${MANAGED_API_KEY}`,
      );
    });

    test("managed anthropic uses anthropic proxy path", async () => {
      enableCloudProxy();
      clearUserKeys();
      useProvidersConfig(makeProvidersConfig("anthropic", "claude-opus-4-6"));
      await initializeProviders();

      const provider = getProvider("anthropic");

      const anthropicClient = unwrapInnermostProvider(provider).client;

      expect(anthropicClient).toBeDefined();
      const baseURL: string = anthropicClient.baseURL;
      expect(baseURL).toContain("/v1/runtime-proxy/anthropic");
    });

    test("managed openai uses openai proxy path", async () => {
      enableCloudProxy();
      clearUserKeys();
      useProvidersConfig(makeProvidersConfig("openai", "gpt-4o"));
      await initializeProviders();

      const provider = getProvider("openai");

      const openaiClient = unwrapInnermostProvider(provider).client;

      expect(openaiClient).toBeDefined();
      const baseURL: string = openaiClient.baseURL;
      expect(baseURL).toContain("/v1/runtime-proxy/openai");
    });

    test("managed gemini uses gemini proxy path", async () => {
      enableCloudProxy();
      clearUserKeys();
      useProvidersConfig(makeProvidersConfig("anthropic", "test-model"));
      await initializeProviders();

      expect(lastGeminiConstructorOpts).toBeDefined();
      const httpOptions = lastGeminiConstructorOpts?.httpOptions;
      expect(httpOptions).toBeDefined();
      expect(httpOptions!.baseUrl).toContain("/v1/runtime-proxy/gemini");
    });

    test("managed gemini receives attribution headers outside request JSON", async () => {
      enableCloudProxy();
      clearUserKeys();
      // The mainAgent call-site pin carries no model, so the override
      // profile's own identity is what the resolution and its headers report.
      useProvidersConfig({
        ...makeProvidersConfig("gemini", "gemini-3.1-pro"),
        llm: LLMSchema.parse({
          callSites: { mainAgent: { provider: "gemini" } },
          profiles: {
            "conversation-profile": {
              provider: "gemini",
              model: "gemini-3.1-flash",
              source: "user",
            },
          },
        }),
      });
      await initializeProviders();

      const provider = getProvider("gemini");
      const response = await provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        {
          config: {
            callSite: "mainAgent",
            overrideProfile: "conversation-profile",
          },
        },
      );

      const constructorHttpOptions = lastGeminiConstructorOpts?.httpOptions;
      expect(constructorHttpOptions?.baseUrl).toContain(
        "/v1/runtime-proxy/gemini",
      );
      const sentConfig = jsonObjectSchema.parse(
        lastGeminiGenerateContentStreamParams?.config,
      );
      expect(
        sentConfig.httpOptions === undefined
          ? undefined
          : jsonObjectSchema.parse(sentConfig.httpOptions).headers,
      ).toEqual({
        "X-Cadet-LLM-Call-Site": "mainAgent",
        "X-Cadet-Inference-Profile": "conversation-profile",
        "X-Cadet-Inference-Profile-Source": "conversation",
        "X-Cadet-Resolved-Provider": "gemini",
        "X-Cadet-Resolved-Model": "gemini-3.1-flash",
      });
      expect(sentConfig.usageAttributionHeaders).toBeUndefined();

      const rawRequest = z
        .object({ config: jsonObjectSchema.optional() })
        .parse(response.rawRequest);
      expect(rawRequest.config?.usageAttributionHeaders).toBeUndefined();
      expect(rawRequest.config?.httpOptions).toBeUndefined();
    });

    test("managed gemini omits attribution headers without callSite", async () => {
      enableCloudProxy();
      clearUserKeys();
      useProvidersConfig(makeProvidersConfig("gemini", "gemini-3.1-pro"));
      await initializeProviders();

      const provider = getProvider("gemini");
      await provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        { config: { model: "gemini-3.1-pro" } },
      );

      const sentConfig = jsonObjectSchema.parse(
        lastGeminiGenerateContentStreamParams?.config,
      );
      expect(
        sentConfig.httpOptions === undefined
          ? undefined
          : jsonObjectSchema.parse(sentConfig.httpOptions).headers,
      ).toBeUndefined();
      expect(sentConfig.usageAttributionHeaders).toBeUndefined();
    });
  });

  describe("neither user keys nor managed context → providers not initialized", () => {
    test.each(DIRECT_OR_MANAGED_PROVIDER_KEYS)(
      "%s is NOT registered when no user key and no managed context",
      async (provider: string) => {
        disableCloudProxy();
        clearUserKeys();
        useProvidersConfig(makeProvidersConfig("anthropic", "test-model"));
        await initializeProviders();
        expect(listProviders()).not.toContain(provider);
        expect(getProviderRoutingSource(provider)).toBeUndefined();
      },
    );

    test("registry is empty when no keys and no managed context (non-ollama primary)", async () => {
      disableCloudProxy();
      clearUserKeys();
      useProvidersConfig(makeProvidersConfig("anthropic", "test-model"));
      await initializeProviders();
      expect(listProviders()).toEqual([]);
    });
  });

  describe("mixed: some user keys + cloud fallback fills gaps", () => {
    test("user key for anthropic routes direct and cloud fallback fills openai, gemini, and fireworks", async () => {
      enableCloudProxy();
      setUserKeysFor("anthropic");
      useProvidersConfig(makeProvidersConfig("anthropic", "test-model"));
      await initializeProviders();
      const registered = listProviders();
      expect(registered).toContain("anthropic");
      expect(getProviderRoutingSource("anthropic")).toBe("user-key");
      expect(registered).toContain("openai");
      expect(getProviderRoutingSource("openai")).toBe("cloud-proxy");
      expect(registered).toContain("gemini");
      expect(getProviderRoutingSource("gemini")).toBe("cloud-proxy");
      expect(registered).toContain("fireworks");
      expect(getProviderRoutingSource("fireworks")).toBe("cloud-proxy");
      expect(registered).not.toContain("openrouter");
      expect(getProviderRoutingSource("openrouter")).toBeUndefined();
    });

    test("user key for openai routes direct while anthropic, gemini, and fireworks still bootstrap via cloud proxy", async () => {
      enableCloudProxy();
      setUserKeysFor("openai");
      useProvidersConfig(makeProvidersConfig("openai", "test-model"));
      await initializeProviders();
      const registered = listProviders();
      expect(registered).toContain("openai");
      expect(getProviderRoutingSource("openai")).toBe("user-key");
      expect(registered).toContain("anthropic");
      expect(getProviderRoutingSource("anthropic")).toBe("cloud-proxy");
      expect(registered).toContain("gemini");
      expect(getProviderRoutingSource("gemini")).toBe("cloud-proxy");
      expect(registered).toContain("fireworks");
      expect(getProviderRoutingSource("fireworks")).toBe("cloud-proxy");
      expect(registered).not.toContain("openrouter");
      expect(getProviderRoutingSource("openrouter")).toBeUndefined();
    });
  });
});

describe("cloud proxy integration — ollama exclusion", () => {
  test("ollama is never registered via cloud proxy fallback", async () => {
    enableCloudProxy();
    clearUserKeys();
    useProvidersConfig(makeProvidersConfig("anthropic", "test-model"));
    await initializeProviders();
    expect(listProviders()).not.toContain("ollama");
  });

  test("ollama registers only when explicitly configured as provider", async () => {
    enableCloudProxy();
    clearUserKeys();
    useProvidersConfig(makeProvidersConfig("ollama", "test-model"));
    await initializeProviders();
    expect(listProviders()).toContain("ollama");
  });

  test("ollama registers with explicit API key", async () => {
    enableCloudProxy();
    const ollamaKey = credentialKey("ollama", "api_key");
    secureKeys.set(ollamaKey, "ollama-key");
    userKeyNames.push(ollamaKey);
    useProvidersConfig(makeProvidersConfig("anthropic", "test-model"));
    await initializeProviders();
    expect(listProviders()).toContain("ollama");
  });

  test("ollama metadata is marked as non-managed", () => {
    const meta = PLATFORM_PROVIDER_META.ollama;
    expect(meta).toBeDefined();
    expect(meta.managed).toBe(false);
    expect(meta.proxyPath).toBeUndefined();
  });
});

describe("config mode flip → provider reinit", () => {
  test("re-running initializeProviders after managed→your-own flip switches gemini from cloud-proxy to user-key", async () => {
    // Phase 1: managed mode without user key → gemini registered as cloud-proxy.
    // This is the pre-patch state before PATCH /v1/config is called.
    enableCloudProxy();
    clearUserKeys();
    useProvidersConfig(makeProvidersConfig("gemini", "gemini-2.5-pro"));
    await initializeProviders();
    expect(getProviderRoutingSource("gemini")).toBe("cloud-proxy");

    // Phase 2: user has now saved a key (POST /v1/secrets), then PATCHed config
    // to mode=your-own. handlePatchConfig calls initializeProviders(getConfig())
    // after saving, which should re-register gemini using the user key.
    setUserKeysFor("gemini");
    useProvidersConfig(makeProvidersConfig("gemini", "gemini-2.5-pro"));
    await initializeProviders();
    expect(getProviderRoutingSource("gemini")).toBe("user-key");
  });

  test("without reinit after config patch, gemini source remains stale cloud-proxy", async () => {
    // Demonstrates the bug: if initializeProviders is NOT called after saving
    // config, the routing source stays cloud-proxy even after mode flip.
    enableCloudProxy();
    clearUserKeys();
    useProvidersConfig(makeProvidersConfig("gemini", "gemini-2.5-pro"));
    await initializeProviders();
    expect(getProviderRoutingSource("gemini")).toBe("cloud-proxy");

    // Flip mode but do NOT re-initialize providers (simulates skipping reinit).
    setUserKeysFor("gemini");
    // Source stays cloud-proxy because initializeProviders was not called.
    expect(getProviderRoutingSource("gemini")).toBe("cloud-proxy");
  });
});

describe("cloud proxy integration — constants integrity", () => {
  test("anthropic, openai, gemini, fireworks, together, and cadet have metadata with managed=true and a proxyPath", () => {
    for (const provider of [
      "anthropic",
      "openai",
      "gemini",
      "fireworks",
      "together",
      "cadet",
    ]) {
      const meta = PLATFORM_PROVIDER_META[provider];
      expect(meta).toBeDefined();
      expect(meta.managed).toBe(true);
      expect(meta.proxyPath).toBeTruthy();
      expect(meta.proxyPath).toMatch(/^\/v1\/runtime-proxy\//);
    }
  });

  test("anthropic routes through anthropic proxy path", () => {
    expect(PLATFORM_PROVIDER_META.anthropic.proxyPath).toBe(
      "/v1/runtime-proxy/anthropic",
    );
  });

  test("gemini routes through gemini proxy path", () => {
    expect(PLATFORM_PROVIDER_META.gemini.proxyPath).toBe(
      "/v1/runtime-proxy/gemini",
    );
  });

  test("openai routes through openai proxy path", () => {
    expect(PLATFORM_PROVIDER_META.openai.proxyPath).toBe(
      "/v1/runtime-proxy/openai",
    );
  });

  test("fireworks routes through fireworks proxy path", () => {
    expect(PLATFORM_PROVIDER_META.fireworks.proxyPath).toBe(
      "/v1/runtime-proxy/fireworks",
    );
  });

  test("together routes through together proxy path", () => {
    expect(PLATFORM_PROVIDER_META.together.proxyPath).toBe(
      "/v1/runtime-proxy/together",
    );
  });

  test("cadet routes through the cloud runtime-proxy path", () => {
    // The proxy path is the cloud's wire contract — renamed in
    // coordination with the cloud deploy, not here.
    expect(PLATFORM_PROVIDER_META.cadet.proxyPath).toBe(
      "/v1/runtime-proxy/cadet",
    );
  });

  test("openrouter is not cloud proxy capable", () => {
    expect(PLATFORM_PROVIDER_META.openrouter.managed).toBe(false);
    expect(PLATFORM_PROVIDER_META.openrouter.proxyPath).toBeUndefined();
  });
});
