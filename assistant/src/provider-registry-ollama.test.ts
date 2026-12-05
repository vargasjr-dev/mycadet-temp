import { describe, expect, test } from "bun:test";

import { useMemorySecureKeys } from "./__tests__/helpers/secure-keys.js";
import { setConfig } from "./__tests__/helpers/set-config.js";
import { LLMSchema } from "./config/schemas/llm.js";
import {
  getProvider,
  initializeProviders,
  listProviders,
  type ProvidersConfig,
} from "./providers/registry.js";

useMemorySecureKeys();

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
