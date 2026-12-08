import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { afterEach, beforeEach } from "bun:test";

import { PROVIDER_CATALOG } from "@mycadet/shared/providers/llm-catalog";
import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { invalidateConfigCache } from "../../config/loader.js";
import { projectProviderForWire } from "./config-model.js";
import { ModelSetContext, setImageGenModel } from "./config-model.js";

/**
 * Regression guard for the wire contract declared in
 * `daemon/message-types/conversations.ts#ModelInfo.allProviders`. The
 * daemon's `PROVIDER_CATALOG` carries richer metadata (capability flags,
 * pricing, subtitle, setupMode, setupHint, envVar, credentialsGuide), but
 * clients source that metadata from the bundled `LLMProviderRegistry`
 * JSON, so only the legacy fields belong on the wire. The Swift generated
 * DTO declares the same legacy-only shape and silently discards any
 * extras — this test keeps the daemon honest about what it sends.
 */
describe("projectProviderForWire", () => {
  const LEGACY_WIRE_KEYS = new Set([
    "id",
    "displayName",
    "models",
    "defaultModel",
    "apiKeyUrl",
    "apiKeyPlaceholder",
  ]);

  test("drops rich catalog fields (subtitle, setupMode, envVar, credentialsGuide, setupHint)", () => {
    for (const entry of PROVIDER_CATALOG) {
      const wire = projectProviderForWire(entry);
      const keys = Object.keys(wire);
      for (const key of keys) {
        expect(LEGACY_WIRE_KEYS.has(key)).toBe(true);
      }
      expect(keys).not.toContain("subtitle");
      expect(keys).not.toContain("setupMode");
      expect(keys).not.toContain("setupHint");
      expect(keys).not.toContain("envVar");
      expect(keys).not.toContain("credentialsGuide");
    }
  });

  test("drops rich CatalogModel fields (capability flags, pricing, context windows)", () => {
    for (const entry of PROVIDER_CATALOG) {
      const wire = projectProviderForWire(entry);
      for (const model of wire.models) {
        expect(Object.keys(model).sort()).toEqual(["displayName", "id"]);
      }
    }
  });

  test("preserves legacy wire fields exactly", () => {
    const anthropic = PROVIDER_CATALOG.find((p) => p.id === "anthropic");
    expect(anthropic).toBeDefined();
    const wire = projectProviderForWire(anthropic!);
    expect(wire.id).toBe(anthropic!.id);
    expect(wire.displayName).toBe(anthropic!.displayName);
    expect(wire.defaultModel).toBe(anthropic!.defaultModel);
    expect(wire.apiKeyUrl).toBe(anthropic!.apiKeyUrl);
    expect(wire.apiKeyPlaceholder).toBe(anthropic!.apiKeyPlaceholder);
    expect(wire.models.length).toBe(anthropic!.models.length);
  });

  test("projects Gemini 3 text models onto the wire catalog", () => {
    const gemini = PROVIDER_CATALOG.find((p) => p.id === "gemini");
    expect(gemini).toBeDefined();
    const wire = projectProviderForWire(gemini!);
    const modelIds = wire.models.map((model) => model.id);
    const expectedGemini3ModelIds = [
      "gemini-3.8-flash",
      "gemini-3.7-flash",
      "gemini-3.6-flash",
      "gemini-3.5-flash",
      "gemini-3.5-flash-lite",
      "gemini-3.1-pro-preview",
      "gemini-3.1-pro-preview-customtools",
      "gemini-3-flash-preview",
      "gemini-3.1-flash-lite-preview",
      "gemini-3.1-flash-lite",
    ];

    expect(modelIds.filter((id) => id.startsWith("gemini-3"))).toEqual(
      expectedGemini3ModelIds,
    );
  });

  test("omits apiKeyUrl/apiKeyPlaceholder when source entry has none (keyless providers)", () => {
    const ollama = PROVIDER_CATALOG.find((p) => p.id === "ollama");
    expect(ollama).toBeDefined();
    // Sanity-check the fixture: ollama is the keyless provider.
    expect(ollama!.apiKeyUrl).toBeUndefined();
    expect(ollama!.apiKeyPlaceholder).toBeUndefined();

    const wire = projectProviderForWire(ollama!);
    expect("apiKeyUrl" in wire).toBe(false);
    expect("apiKeyPlaceholder" in wire).toBe(false);
  });

  test("JSON round-trip exposes only the legacy wire keys", () => {
    for (const entry of PROVIDER_CATALOG) {
      const wire = projectProviderForWire(entry);
      const serialized = jsonObjectSchema.parse(
        JSON.parse(JSON.stringify(wire)),
      );
      for (const key of Object.keys(serialized)) {
        expect(LEGACY_WIRE_KEYS.has(key)).toBe(true);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const WORKSPACE_DIR = process.env.CADET_WORKSPACE_DIR!;
const CONFIG_PATH = join(WORKSPACE_DIR, "config.json");

function ensureTestDir(): void {
  const dirs = [WORKSPACE_DIR, join(WORKSPACE_DIR, "data")];
  for (const dir of dirs) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }
}

function writeConfig(obj: unknown): void {
  writeFileSync(CONFIG_PATH, JSON.stringify(obj));
}

const imageGenerationConfigSchema = z.object({
  services: z.object({
    "image-generation": z.object({ provider: z.string(), model: z.string() }),
  }),
});

function readImageGenerationConfig() {
  return imageGenerationConfigSchema.parse(
    JSON.parse(readFileSync(CONFIG_PATH, "utf8")),
  ).services["image-generation"];
}

function makeCtx(): ModelSetContext {
  return {
    suppressConfigReload: false,
    setSuppressConfigReload: () => {},
    updateConfigFingerprint: () => {},
    debounceTimers: {
      // No-op scheduler: the test asserts the persisted config shape, not
      // the debounce behaviour. Firing the callback synchronously would
      // mutate state after the assertion; dropping it keeps the test
      // deterministic.
      schedule: (_key: string, _fn: () => void, _ms: number) => {},
    },
  };
}

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  ensureTestDir();
  writeConfig({});
  invalidateConfigCache();
});

afterEach(() => {
  try {
    writeConfig({});
    invalidateConfigCache();
  } catch {
    // best-effort cleanup
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("setImageGenModel — provider derived from model prefix", () => {
  test("gemini model writes provider=gemini", () => {
    setImageGenModel("gemini-3.1-flash-image-preview", makeCtx());

    const imageGen = readImageGenerationConfig();
    expect(imageGen.model).toBe("gemini-3.1-flash-image-preview");
    expect(imageGen.provider).toBe("gemini");
  });

  test("gpt-image-2 writes provider=openai", () => {
    setImageGenModel("gpt-image-2", makeCtx());

    const imageGen = readImageGenerationConfig();
    expect(imageGen.model).toBe("gpt-image-2");
    expect(imageGen.provider).toBe("openai");
  });

  test("dall-e-3 writes provider=openai", () => {
    setImageGenModel("dall-e-3", makeCtx());

    const imageGen = readImageGenerationConfig();
    expect(imageGen.model).toBe("dall-e-3");
    expect(imageGen.provider).toBe("openai");
  });

  test("switching from gemini to openai flips provider in place", () => {
    setImageGenModel("gemini-3.1-flash-image-preview", makeCtx());
    let imageGen = readImageGenerationConfig();
    expect(imageGen.provider).toBe("gemini");

    setImageGenModel("gpt-image-2", makeCtx());
    imageGen = readImageGenerationConfig();
    expect(imageGen.model).toBe("gpt-image-2");
    expect(imageGen.provider).toBe("openai");
  });
});

describe("setImageGenModel with provider openrouter", () => {
  test("a model change leaves provider openrouter untouched", () => {
    writeConfig({
      services: {
        "image-generation": {
          provider: "openrouter",
          model: "google/gemini-3.1-flash-image-preview",
        },
      },
    });

    setImageGenModel("openai/gpt-image-2", makeCtx());

    const imageGen = readImageGenerationConfig();
    expect(imageGen.model).toBe("openai/gpt-image-2");
    expect(imageGen.provider).toBe("openrouter");
  });

  test("a google/ slug does not rewrite provider to gemini", () => {
    writeConfig({
      services: {
        "image-generation": {
          provider: "openrouter",
          model: "openai/gpt-image-2",
        },
      },
    });

    setImageGenModel("google/gemini-3.1-flash-image-preview", makeCtx());

    const imageGen = readImageGenerationConfig();
    expect(imageGen.provider).toBe("openrouter");
  });
});

describe("setImageGenModel with provider local", () => {
  test("a checkpoint id leaves provider local untouched", () => {
    writeConfig({
      services: {
        "image-generation": {
          provider: "local",
          model: "sd_xl_base_1.0",
        },
      },
    });

    setImageGenModel("juggernautXL.safetensors", makeCtx());

    const imageGen = readImageGenerationConfig();
    expect(imageGen.model).toBe("juggernautXL.safetensors");
    expect(imageGen.provider).toBe("local");
  });

  test("a gemini-prefixed id does not rewrite provider to gemini", () => {
    writeConfig({
      services: {
        "image-generation": { provider: "local", model: "server default" },
      },
    });

    setImageGenModel("gemini-3.1-flash-image-preview", makeCtx());

    const imageGen = readImageGenerationConfig();
    expect(imageGen.provider).toBe("local");
  });
});

describe("setImageGenModel with provider cadet", () => {
  test("a model change leaves provider cadet untouched", () => {
    writeConfig({
      services: {
        "image-generation": { provider: "cadet", model: "gpt-image-2" },
      },
    });

    setImageGenModel("gemini-3-pro-image-preview", makeCtx());

    const imageGen = readImageGenerationConfig();
    expect(imageGen.model).toBe("gemini-3-pro-image-preview");
    expect(imageGen.provider).toBe("cadet");
  });
});
