import { describe, expect, test } from "bun:test";

import { DEFAULT_PROVIDER_CHOICES } from "../config/schemas/llm.js";
import { PLATFORM_PROVIDER_META } from "../providers/cloud-proxy/constants.js";
import {
  catalogModelSupportsText,
  getCatalogProviderForModel,
  isModelInCatalog,
  PROVIDER_CATALOG,
  supportsForcedToolChoiceWithThinking,
} from "../providers/model-catalog.js";
import { resolvePricing, resolvePricingForUsage } from "../util/pricing.js";

/**
 * Invariant guards for the daemon LLM provider catalog
 * (`assistant/src/providers/model-catalog.ts`) — the single source of truth
 * every client derives from at import time (via @mycadet/assistant-api), so
 * there is no mirror to drift against. These tests pin the catalog's
 * internal consistency and its cross-checks against pricing.ts and
 * PLATFORM_PROVIDER_META instead.
 */

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("LLM catalog invariants", () => {
  // -----------------------------------------------------------------------
  // Structural sanity
  // -----------------------------------------------------------------------

  test("supportsCloudAuth mirrors PLATFORM_PROVIDER_META", () => {
    // The catalog field is derived from PLATFORM_PROVIDER_META at build
    // time. This test guards against future hand-edits to model-catalog.ts
    // that would let the two drift. Adding a provider to PLATFORM_PROVIDER_META
    // must auto-propagate; flipping `managed: true` to `false` (or vice
    // versa) must propagate too.
    for (const entry of PROVIDER_CATALOG) {
      const expectedSupportsManagedAuth =
        PLATFORM_PROVIDER_META[entry.id]?.managed === true;
      expect(entry.supportsCloudAuth).toBe(expectedSupportsManagedAuth);
    }
  });

  // -----------------------------------------------------------------------
  // Internal consistency
  // -----------------------------------------------------------------------

  test("every provider's defaultModel exists in its models list", () => {
    for (const entry of PROVIDER_CATALOG) {
      // Providers with an empty models list (e.g. openai-compatible) use
      // per-connection model identifiers instead of a static catalog.
      if (entry.models.length === 0) {
        continue;
      }
      const found = entry.models.some((m) => m.id === entry.defaultModel);
      expect(
        found,
        `defaultModel "${entry.defaultModel}" not in models for provider "${entry.id}"`,
      ).toBe(true);
    }
  });

  test("jev-latest opts out of chat text generation", () => {
    expect(catalogModelSupportsText("typesafe", "jev-latest")).toBe(false);
    // A managed Jev profile is configured as `cadet`; the routing identity
    // owns no catalog models, so the lookup must judge by the catalog owner.
    expect(catalogModelSupportsText("cadet", "jev-latest")).toBe(false);
    expect(catalogModelSupportsText("cadet", "claude-opus-5")).toBe(true);
    expect(catalogModelSupportsText("anthropic", "claude-opus-4-8")).toBe(true);
    expect(catalogModelSupportsText("openai-compatible", "local-model")).toBe(
      true,
    );
    expect(DEFAULT_PROVIDER_CHOICES).not.toContain("typesafe");
    expect(DEFAULT_PROVIDER_CHOICES).toContain("poolside");
  });

  test("cache pricing rates are positive when defined", () => {
    for (const entry of PROVIDER_CATALOG) {
      for (const model of entry.models) {
        if (!model.pricing) {
          continue;
        }
        if (model.pricing.cacheReadPer1mTokens !== undefined) {
          expect(
            model.pricing.cacheReadPer1mTokens,
            `${entry.id}/${model.id} cacheReadPer1mTokens must be positive`,
          ).toBeGreaterThan(0);
        }
        if (model.pricing.cacheWritePer1mTokens !== undefined) {
          expect(
            model.pricing.cacheWritePer1mTokens,
            `${entry.id}/${model.id} cacheWritePer1mTokens must be positive`,
          ).toBeGreaterThan(0);
        }
      }
    }
  });

  test("OpenRouter supportsCaching requires cache-read pricing", () => {
    const openrouter = PROVIDER_CATALOG.find(
      (entry) => entry.id === "openrouter",
    );
    expect(openrouter).toBeDefined();

    for (const model of openrouter!.models) {
      if (model.supportsCaching) {
        expect(
          model.pricing?.cacheReadPer1mTokens,
          `openrouter/${model.id} supportsCaching requires cacheReadPer1mTokens`,
        ).toBeGreaterThan(0);
      }
    }
  });

  test("OpenRouter cache-read pricing implies supportsCaching except xAI", () => {
    const openrouter = PROVIDER_CATALOG.find(
      (entry) => entry.id === "openrouter",
    );
    expect(openrouter).toBeDefined();

    for (const model of openrouter!.models) {
      if (model.pricing?.cacheReadPer1mTokens === undefined) {
        continue;
      }
      if (model.id.startsWith("x-ai/")) {
        expect(
          model.supportsCaching,
          `openrouter/${model.id} keeps supportsCaching false: OpenRouter xAI routes do not report cached tokens`,
        ).toBe(false);
        continue;
      }
      expect(
        model.supportsCaching,
        `openrouter/${model.id} publishes cacheReadPer1mTokens so supportsCaching must be true`,
      ).toBe(true);
    }
  });

  test("OpenRouter catalog drops ids OpenRouter no longer serves", () => {
    const openrouter = PROVIDER_CATALOG.find(
      (entry) => entry.id === "openrouter",
    );
    expect(openrouter).toBeDefined();
    const ids = new Set(openrouter!.models.map((model) => model.id));
    expect(ids.has("deepseek/deepseek-v3.2-speciale")).toBe(false);
    expect(ids.has("mistralai/devstral-2512")).toBe(false);
    expect(ids.has("openrouter/owl-alpha")).toBe(false);
  });

  test("every model default context is capped by its context window", () => {
    for (const entry of PROVIDER_CATALOG) {
      for (const model of entry.models) {
        expect(model.defaultContextWindowTokens).toBeGreaterThan(0);
        if (model.contextWindowTokens === undefined) {
          continue;
        }
        expect(
          model.defaultContextWindowTokens,
          `${entry.id}/${model.id} default context exceeds context window`,
        ).toBeLessThanOrEqual(model.contextWindowTokens);
      }
    }
  });

  test("ollama defaults stay at the local 32k window regardless of context caps", () => {
    const ollama = PROVIDER_CATALOG.find((entry) => entry.id === "ollama");
    for (const model of ollama?.models ?? []) {
      expect(
        model.defaultContextWindowTokens,
        `${model.id} default context`,
      ).toBe(32768);
    }
    expect(
      ollama?.models.find((model) => model.id === "qwen3:4b"),
    ).toMatchObject({ contextWindowTokens: 262144 });
    expect(
      ollama?.models.find((model) => model.id === "gemma4:e2b"),
    ).toMatchObject({ contextWindowTokens: 131072 });
  });

  test("OpenAI catalog includes long-context pricing metadata", () => {
    const openai = PROVIDER_CATALOG.find((entry) => entry.id === "openai");
    expect(
      openai?.models.find((model) => model.id === "gpt-5.5-pro"),
    ).toMatchObject({
      displayName: "GPT-5.5 Pro",
      contextWindowTokens: 1050000,
      defaultContextWindowTokens: 200000,
      maxOutputTokens: 128000,
      longContextPricingThresholdTokens: 272000,
      longContextMode: "native-model",
    });
    expect(
      openai?.models.find((model) => model.id === "gpt-5.4"),
    ).toMatchObject({
      displayName: "GPT-5.4",
      contextWindowTokens: 1050000,
      defaultContextWindowTokens: 200000,
      maxOutputTokens: 128000,
      longContextPricingThresholdTokens: 272000,
      longContextMode: "native-model",
    });
  });

  test("Fireworks catalog includes GLM 5.3", () => {
    expect(
      isModelInCatalog("fireworks", "accounts/fireworks/models/glm-5p3"),
    ).toBe(true);

    const fireworks = PROVIDER_CATALOG.find(
      (entry) => entry.id === "fireworks",
    );
    expect(
      fireworks?.models.find(
        (model) => model.id === "accounts/fireworks/models/glm-5p3",
      ),
    ).toMatchObject({
      displayName: "GLM 5.3",
      contextWindowTokens: 1040000,
      maxOutputTokens: 131072,
      supportsToolUse: true,
      supportsVision: false,
      pricing: {
        inputPer1mTokens: 1.4,
        outputPer1mTokens: 4.4,
        cacheReadPer1mTokens: 0.26,
      },
    });
  });

  test("MiniMax catalog includes MiniMax M3", () => {
    const minimax = PROVIDER_CATALOG.find((entry) => entry.id === "minimax");
    expect(
      minimax?.models.find((model) => model.id === "MiniMax-M3"),
    ).toMatchObject({
      displayName: "MiniMax M3",
      contextWindowTokens: 1000000,
      defaultContextWindowTokens: 200000,
      maxOutputTokens: 512000,
      longContextMode: "native-model",
      supportsThinking: true,
      supportsVision: true,
      supportsToolUse: true,
    });
  });

  // -----------------------------------------------------------------------
  // pricing.ts ↔ model-catalog.ts parity
  //
  // `assistant/src/util/pricing.ts` reads pricing from `PROVIDER_CATALOG`
  // (catalog-first) with a legacy fallback table for models we still bill
  // for but no longer advertise. These tests probe `resolvePricing` /
  // `resolvePricingForUsage` for every priced catalog model so any drift
  // between the catalog row and the resolver's output (including cache
  // discounts and long-context tier rates) fails CI.
  // -----------------------------------------------------------------------

  test("each priced catalog model has matching base rates in pricing.ts", () => {
    // 100k tokens stays below every long-context tier threshold in the
    // catalog (smallest threshold is 200k), so resolvePricing returns the
    // base rate uncontaminated by tier selection.
    const PROBE_TOKENS = 100_000;
    const TOKENS_PER_MILLION = 1_000_000;

    for (const provider of PROVIDER_CATALOG) {
      for (const model of provider.models) {
        if (!model.pricing) {
          continue;
        }

        const inputResult = resolvePricing(
          provider.id,
          model.id,
          PROBE_TOKENS,
          0,
        );
        expect(
          inputResult.pricingStatus,
          `${provider.id}/${model.id} unpriced in pricing.ts`,
        ).toBe("priced");
        const inputRate =
          (inputResult.estimatedCostUsd ?? 0) *
          (TOKENS_PER_MILLION / PROBE_TOKENS);
        expect(
          inputRate,
          `${provider.id}/${model.id} input rate drift`,
        ).toBeCloseTo(model.pricing.inputPer1mTokens, 6);

        const outputResult = resolvePricing(
          provider.id,
          model.id,
          0,
          PROBE_TOKENS,
        );
        const outputRate =
          (outputResult.estimatedCostUsd ?? 0) *
          (TOKENS_PER_MILLION / PROBE_TOKENS);
        expect(
          outputRate,
          `${provider.id}/${model.id} output rate drift`,
        ).toBeCloseTo(model.pricing.outputPer1mTokens, 6);
      }
    }
  });

  test("each priced catalog model has matching cache-read rate in pricing.ts", () => {
    const PROBE_TOKENS = 100_000;
    const TOKENS_PER_MILLION = 1_000_000;

    for (const provider of PROVIDER_CATALOG) {
      for (const model of provider.models) {
        const cacheReadCatalogRate = model.pricing?.cacheReadPer1mTokens;
        if (cacheReadCatalogRate === undefined) {
          continue;
        }

        const result = resolvePricingForUsage(provider.id, model.id, {
          directInputTokens: 0,
          outputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: PROBE_TOKENS,
          anthropicCacheCreation: null,
        });
        expect(
          result.pricingStatus,
          `${provider.id}/${model.id} unpriced in pricing.ts`,
        ).toBe("priced");
        const cacheReadResolvedRate =
          (result.estimatedCostUsd ?? 0) * (TOKENS_PER_MILLION / PROBE_TOKENS);
        expect(
          cacheReadResolvedRate,
          `${provider.id}/${model.id} cache-read rate drift`,
        ).toBeCloseTo(cacheReadCatalogRate, 6);
      }
    }
  });

  test("each priced catalog tier resolves at its tier rate", () => {
    const TOKENS_PER_MILLION = 1_000_000;

    for (const provider of PROVIDER_CATALOG) {
      for (const model of provider.models) {
        const tiers = model.pricing?.tiers;
        if (!tiers || tiers.length === 0) {
          continue;
        }

        for (const tier of tiers) {
          const probeTokens = tier.inputTokenThreshold + 1_000;
          const result = resolvePricingForUsage(provider.id, model.id, {
            directInputTokens: probeTokens,
            outputTokens: 0,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
            anthropicCacheCreation: null,
          });
          expect(
            result.pricingStatus,
            `${provider.id}/${model.id} unpriced at tier ${tier.inputTokenThreshold}`,
          ).toBe("priced");
          const resolvedRate =
            (result.estimatedCostUsd ?? 0) * (TOKENS_PER_MILLION / probeTokens);
          expect(
            resolvedRate,
            `${provider.id}/${model.id} input rate drift at tier ${tier.inputTokenThreshold}`,
          ).toBeCloseTo(tier.inputPer1mTokens, 6);
        }
      }
    }
  });

  test("getCatalogProviderForModel breaks shared-ID ties by catalog order", () => {
    // OpenRouter and the Vercel AI Gateway both list this ID; OpenRouter comes
    // first in PROVIDER_CATALOG, so model→provider inference must keep
    // returning "openrouter" for configs that predate the gateway.
    expect(getCatalogProviderForModel("anthropic/claude-sonnet-4.6")).toBe(
      "openrouter",
    );
  });

  test("getCatalogProviderForModel resolves gateway-unique IDs", () => {
    expect(getCatalogProviderForModel("xai/grok-4.3")).toBe(
      "vercel-ai-gateway",
    );
  });

  test("getCatalogProviderForModel returns undefined for unknown IDs", () => {
    expect(getCatalogProviderForModel("unknown/model")).toBeUndefined();
  });

  test("forced tool choice with thinking is scoped to OpenRouter Kimi K2.6", () => {
    expect(
      supportsForcedToolChoiceWithThinking(
        "openrouter",
        "moonshotai/kimi-k2.6",
      ),
    ).toBe(false);
    expect(
      supportsForcedToolChoiceWithThinking(
        "openrouter",
        "moonshotai/kimi-k2.6-20260420",
      ),
    ).toBe(false);
    expect(
      supportsForcedToolChoiceWithThinking(
        "vercel-ai-gateway",
        "moonshotai/kimi-k2.6",
      ),
    ).toBe(true);
    expect(
      supportsForcedToolChoiceWithThinking("openrouter", "unknown/model"),
    ).toBe(true);
    expect(
      supportsForcedToolChoiceWithThinking("unknown-provider", "unknown/model"),
    ).toBe(true);
  });

  test("Gemini 2.5 Pro catalog context matches provider limits", () => {
    const gemini = PROVIDER_CATALOG.find((entry) => entry.id === "gemini");
    expect(
      gemini?.models.find((model) => model.id === "gemini-2.5-pro"),
    ).toMatchObject({
      displayName: "Gemini 2.5 Pro",
      contextWindowTokens: 1048576,
      defaultContextWindowTokens: 200000,
      maxOutputTokens: 65536,
      longContextPricingThresholdTokens: 200000,
      longContextMode: "native-model",
    });
  });
});
