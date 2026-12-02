/**
 * The web catalog is derived from the daemon's canonical catalog at import
 * time (via @mycadet/assistant-api), so field parity needs no guard — there
 * is no mirror to drift. What can still drift is the web-local presentation
 * layer: the provider display-name and cloud-auth maps, and the picker lists
 * in constants.ts / provider-editor-constants.ts. Those are what these tests
 * pin, against the canonical catalog itself.
 */

import { describe, expect, test } from "bun:test";

import { INFERENCE_PROVIDERS } from "@/domains/settings/ai/constants";
import { CONNECTION_PROVIDERS } from "@/domains/settings/ai/provider-editor-constants";
import {
  CODEX_SUBSCRIPTION_MODEL_IDS,
  PROVIDER_CATALOG,
} from "@mycadet/assistant-api";

import {
  DEFAULT_MODEL_BY_PROVIDER,
  getDefaultModelForProvider,
  MODELS_BY_PROVIDER,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SUPPORTS_PLATFORM_AUTH,
  getModelsForProvider,
  catalogModelSupportsText,
  getTextGenerationModelsForProvider,
  getCloudUpstreamForModel,
  providerOffersTextGeneration,
  CADET_SERVED_PROVIDERS,
} from "./llm-model-catalog";

describe("chatgpt identity catalog", () => {
  test("serves the openai catalog restricted to the Codex set", () => {
    const models = getModelsForProvider("chatgpt");
    expect(models.length).toBeGreaterThan(0);
    const openaiIds = new Set(getModelsForProvider("openai").map((m) => m.id));
    for (const m of models) {
      expect(openaiIds.has(m.id)).toBe(true);
      expect(CODEX_SUBSCRIPTION_MODEL_IDS.has(m.id)).toBe(true);
    }
    expect(models.some((m) => m.id === "gpt-5.4-nano")).toBe(false);
    expect(models.some((m) => m.id === "gpt-5.4")).toBe(false);
    expect(models.some((m) => m.id === "gpt-5.4-mini")).toBe(false);
  });

  test("defaults to the Balanced profile's model on the chatgpt column", () => {
    expect(getDefaultModelForProvider("chatgpt")).toBe("gpt-5.6-luna");
  });
});

describe("presentation maps track the canonical catalog", () => {
  const catalogProviderIds = PROVIDER_CATALOG.map((provider) => provider.id);
  // Intentional asymmetry: openai-compatible has a per-connection model
  // list, so its (empty) catalog entry is excluded from picker comparisons.
  const pickerProviderIds = catalogProviderIds.filter(
    (id) => id !== "openai-compatible" && id !== "cadet",
  );

  test("cadet picker is the union of served catalogs, including GPU models", () => {
    // MODELS_BY_PROVIDER.cadet lists the Cadet-hosted GPU models; the picker
    // still exposes the union of every served catalog through
    // getModelsForProvider("cadet").
    expect(MODELS_BY_PROVIDER.cadet?.map((model) => model.id)).toEqual([
      "accounts/fireworks/models/glm-5p3-flash",
    ]);
    // GLM 5.3 Flash is dual-hosted (Fireworks upstream + Cadet entry), so the
    // cloud upstream resolves to the first served catalog carrying the id.
    expect(
      getCloudUpstreamForModel("accounts/fireworks/models/glm-5p3-flash"),
    ).toBe("fireworks");
    const cadetModels = getModelsForProvider("cadet");
    const servedIds = new Set<string>(
      CADET_SERVED_PROVIDERS.flatMap((p) =>
        (MODELS_BY_PROVIDER[p] ?? []).map((m) => m.id),
      ),
    );
    for (const model of cadetModels) {
      expect(servedIds.has(model.id)).toBe(true);
    }
    const labels = cadetModels.map((m) => m.displayName);
    expect(new Set(labels).size).toBe(labels.length);
    const servedLabels = new Set(
      CADET_SERVED_PROVIDERS.flatMap((p) =>
        (MODELS_BY_PROVIDER[p] ?? []).map((m) => m.displayName),
      ),
    );
    expect(new Set(labels)).toEqual(servedLabels);
  });

  test("getCloudUpstreamForModel derives the serving provider", () => {
    expect(getCloudUpstreamForModel("claude-opus-4-8")).toBe("anthropic");
    expect(getCloudUpstreamForModel("accounts/fireworks/models/glm-5p3")).toBe(
      "fireworks",
    );
    expect(getCloudUpstreamForModel("not-a-real-model")).toBeUndefined();
  });

  test("structured-decision models stay visible on the provider row but not in text pickers", () => {
    expect(
      getModelsForProvider("typesafe").some(
        (model) => model.id === "jev-latest",
      ),
    ).toBe(true);
    expect(catalogModelSupportsText("typesafe", "jev-latest")).toBe(false);
    expect(providerOffersTextGeneration("typesafe")).toBe(false);
    expect(providerOffersTextGeneration("anthropic")).toBe(true);
    expect(providerOffersTextGeneration("openai-compatible")).toBe(true);
    expect(getTextGenerationModelsForProvider("typesafe")).toEqual([]);
    expect(
      getModelsForProvider("typesafe").some(
        (model) => model.id === "jev-latest",
      ),
    ).toBe(true);
  });

  test("provider display names match the canonical catalog", () => {
    // The display-name map deliberately covers every daemon provider
    // (including daemon-only ones like ollama) — the same stale-map drift
    // class as the original MiniMax bug.
    for (const provider of PROVIDER_CATALOG) {
      expect(
        PROVIDER_DISPLAY_NAMES[provider.id],
        `PROVIDER_DISPLAY_NAMES["${provider.id}"] drifted from the catalog`,
      ).toBe(provider.displayName);
    }
  });

  test("provider cloud-auth support matches the canonical catalog", () => {
    // Like the display-name map, this covers every daemon provider so the
    // connection editor can filter auth types for daemon-only providers.
    // Normalized to boolean: missing entries on either side mean `false`.
    for (const provider of PROVIDER_CATALOG) {
      expect(
        PROVIDER_SUPPORTS_PLATFORM_AUTH[provider.id],
        `PROVIDER_SUPPORTS_PLATFORM_AUTH["${provider.id}"] drifted from the catalog`,
      ).toBe(provider.supportsCloudAuth === true);
    }
  });

  test("INFERENCE_PROVIDERS covers every web catalog provider", () => {
    // The call-site overrides picker is driven by INFERENCE_PROVIDERS in
    // constants.ts. It must list exactly the catalog providers (minus the
    // free-form openai-compatible escape hatch) or a provider becomes
    // unselectable there. Order is not asserted: the list's order is the
    // picker's display order (a UI choice, with index 0 as the default
    // fallback), not the catalog's.
    const inferenceProviderIds: string[] = [...INFERENCE_PROVIDERS];
    expect(inferenceProviderIds.sort()).toEqual([...pickerProviderIds].sort());
  });

  test("CONNECTION_PROVIDERS covers every canonical catalog provider except cadet", () => {
    // The connection-creation picker is driven by CONNECTION_PROVIDERS in
    // provider-editor-constants.ts. Unlike INFERENCE_PROVIDERS, it
    // intentionally includes daemon-only providers (ollama) and the
    // free-form openai-compatible escape hatch — any daemon provider can
    // back a connection — so it must list exactly the canonical catalog's
    // provider ids or a provider becomes un-creatable as a connection.
    // `cadet` is excluded: those models use the assistant API key on the
    // existing cloud connection and have no BYOK create path.
    // Order is not asserted: the list's order is the picker's display order.
    const connectionProviderIds: string[] = [...CONNECTION_PROVIDERS];
    expect(connectionProviderIds.sort()).toEqual(
      catalogProviderIds.filter((id) => id !== "cadet").sort(),
    );
  });

  test("every provider has a default model entry", () => {
    for (const provider of PROVIDER_CATALOG) {
      expect(DEFAULT_MODEL_BY_PROVIDER[provider.id]).toBeDefined();
    }
  });
});
