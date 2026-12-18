import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { z } from "zod";

const WORKSPACE_DIR = process.env.CADET_WORKSPACE_DIR!;
const CONFIG_PATH = join(WORKSPACE_DIR, "config.json");

function ensureTestDir(): void {
  const dirs = [
    WORKSPACE_DIR,
    join(WORKSPACE_DIR, "data"),
    join(WORKSPACE_DIR, "data", "memory"),
    join(WORKSPACE_DIR, "data", "logs"),
  ];
  for (const dir of dirs) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }
}

afterAll(() => {
  mock.restore();
});

import { CADET_CLOUD_PROVIDER } from "../providers/cadet-model-routing.js";
import { repairLegacyByokProfiles } from "../workspace/byok-default-profile-ensure.js";
import { invalidateConfigCache } from "./loader.js";
import { LLMSchema } from "./schemas/llm.js";
import {
  repairInferenceProfiles,
  seedInferenceProfiles,
  type SeedInferenceProfilesOptions,
} from "./seed-inference-profiles.js";

type RawLLM = Record<string, unknown> & {
  default?: { provider: string; provider_connection?: string };
};

function writeConfig(obj: unknown): void {
  writeFileSync(CONFIG_PATH, JSON.stringify(obj, null, 2) + "\n");
}

function readLLM(): RawLLM {
  return z
    .object({
      llm: z.looseObject({
        default: z
          .object({
            provider: z.string(),
            provider_connection: z.string().optional(),
          })
          .optional(),
      }),
    })
    .parse(JSON.parse(readFileSync(CONFIG_PATH, "utf-8"))).llm;
}

function seed(
  config: Record<string, unknown>,
  options: SeedInferenceProfilesOptions = {},
): RawLLM {
  writeConfig(config);
  invalidateConfigCache();
  seedInferenceProfiles(options);
  invalidateConfigCache();
  return readLLM();
}

describe("seedInferenceProfiles / llm.default", () => {
  beforeEach(() => {
    ensureTestDir();
    if (existsSync(CONFIG_PATH)) {
      rmSync(CONFIG_PATH, { force: true });
    }
    delete process.env.IS_CLOUD;
    invalidateConfigCache();
  });

  afterEach(() => {
    delete process.env.IS_CLOUD;
    invalidateConfigCache();
  });

  test("profile repair and BYOK cleanup leave a model-only custom profile partial", () => {
    writeConfig({
      llm: {
        default: { provider: "anthropic", maxTokens: 12345 },
        profiles: { restored: { model: "claude-haiku-4-5-20251001" } },
      },
    });

    repairInferenceProfiles();
    repairLegacyByokProfiles();

    const restored = LLMSchema.parse(readLLM()).profiles.restored;
    expect(restored.model).toBe("claude-haiku-4-5-20251001");
    expect(restored.provider).toBeUndefined();
    expect(restored.maxTokens).toBeUndefined();
  });

  test("legacy BYOK cleanup restores the advisor after disabled stubs are removed", () => {
    const disabled = { provider: "cadet", status: "disabled" };
    writeConfig({
      llm: {
        default: { provider: "anthropic" },
        profiles: {
          balanced: { ...disabled, label: "Balanced (Managed)" },
          "quality-optimized": { ...disabled, label: "Quality (Managed)" },
          "cost-optimized": { ...disabled, label: "Speed (Managed)" },
        },
      },
    });

    repairInferenceProfiles();
    expect(readLLM().advisorProfile).toBeUndefined();
    repairLegacyByokProfiles();
    expect(readLLM().advisorProfile).toBe("quality-optimized");
    expect(readLLM().profiles).toEqual({});
  });

  test("platform hatch writes cadet", () => {
    process.env.IS_CLOUD = "true";
    const llm = seed({ llm: {} });
    expect(llm.default).toEqual({ provider: "cadet" });
  });

  test("platform hatch trusts an existing usable blob provider", () => {
    // Every real platform hatch either writes cadet (no overlay provider) or
    // carries the hatch's own choice; a usable blob is never overwritten.
    process.env.IS_CLOUD = "true";
    const llm = seed({ llm: { default: { provider: "anthropic" } } });
    expect(llm.default).toEqual({ provider: "anthropic" });
  });

  test("BYOK hatch with an anthropic key writes anthropic", () => {
    const llm = seed({ llm: { default: { provider: "anthropic" } } });
    expect(llm.default).toEqual({ provider: "anthropic" });
  });

  test("BYOK hatch with an openai key writes openai", () => {
    const llm = seed({ llm: { default: { provider: "openai" } } });
    expect(llm.default).toEqual({ provider: "openai" });
  });

  test("BYOK hatch with a non-matrix API-key provider keeps that provider", () => {
    const llm = seed({ llm: { default: { provider: "together" } } });
    expect(llm.default).toEqual({ provider: "together" });
  });

  test("BYOK hatch with a user-endpoint provider falls back to anthropic", () => {
    const llm = seed({ llm: { default: { provider: "openai-compatible" } } });
    expect(llm.default).toEqual({ provider: "anthropic" });
  });

  test("BYOK hatch with a router provider (litellm) keeps that provider", () => {
    const llm = seed({ llm: { default: { provider: "litellm" } } });
    expect(llm.default).toEqual({ provider: "litellm" });
  });

  test("BYOK hatch with provider ollama falls back to anthropic", () => {
    const llm = seed({ llm: { default: { provider: "ollama" } } });
    expect(llm.default).toEqual({ provider: "anthropic" });
  });

  test("BYOK hatch with no provider entered falls back to anthropic", () => {
    const llm = seed({ llm: {} });
    expect(llm.default).toEqual({ provider: "anthropic" });
  });

  test("BYOK hatch that selected a cloud connection writes cadet", () => {
    // The cloud-connection detection reads the active profile (a cloud
    // template name), not the blob — with no blob provider the seed writes
    // the resolved decision.
    const llm = seed(
      { llm: { activeProfile: "balanced" } },
      { preserveActiveProfile: true },
    );
    expect(llm.default).toEqual({ provider: "cadet" });
  });

  test("a pre-existing selection survives a cloud hatch untouched", () => {
    process.env.IS_CLOUD = "true";
    const llm = seed({ llm: { default: { provider: "anthropic" } } });
    expect(llm.default).toEqual({ provider: "anthropic" });
  });

  test("a pre-existing selection survives a BYOK hatch untouched", () => {
    const llm = seed({ llm: { default: { provider: "anthropic" } } });
    expect(llm.default).toEqual({ provider: "anthropic" });
  });

  test("a pre-existing selection survives a cloud-connection hatch untouched", () => {
    const llm = seed(
      {
        llm: {
          default: { provider: "anthropic" },
          activeProfile: "balanced",
        },
      },
      { preserveActiveProfile: true },
    );
    expect(llm.default).toEqual({ provider: "anthropic" });
  });

  test("a second boot preserves the config file and skips hatch defaults", () => {
    writeConfig({ llm: { default: { provider: "anthropic" } } });
    repairInferenceProfiles();
    const llm = readLLM();
    expect(llm.default).toEqual({ provider: "anthropic" });
    expect(llm.activeProfile).toBe("balanced");
    expect(llm.advisorProfile).toBe("quality-optimized");

    // A typed rewrite would discard this unknown key and change formatting.
    const original = JSON.stringify({ llm: { ...llm, futureOption: true } });
    writeFileSync(CONFIG_PATH, original);
    invalidateConfigCache();
    repairInferenceProfiles();
    repairLegacyByokProfiles();
    expect(readFileSync(CONFIG_PATH, "utf8")).toBe(original);
  });

  test("seeded config round-trips through LLMSchema.parse with the field intact", () => {
    const llm = seed({ llm: { default: { provider: "anthropic" } } });
    const parsed = LLMSchema.parse(llm);
    expect(parsed.default).toEqual({ provider: "anthropic" });
  });

  test("no connectionName is ever written", () => {
    process.env.IS_CLOUD = "true";
    const platformLLM = seed({ llm: { default: { provider: "anthropic" } } });
    expect(platformLLM.default?.provider_connection).toBeUndefined();

    delete process.env.IS_CLOUD;
    const byokLLM = seed({ llm: { default: { provider: "openai" } } });
    expect(byokLLM.default?.provider_connection).toBeUndefined();

    const fallbackLLM = seed({ llm: {} });
    expect(fallbackLLM.default?.provider_connection).toBeUndefined();
  });

  test("hatch with the cloud provider creates no personal connection", async () => {
    const { initializeDb } = await import("../persistence/db-init.js");
    const { getDb } = await import("../persistence/db-connection.js");
    const { providerConnections } =
      await import("../persistence/schema/inference.js");
    const { getConnection } =
      await import("../providers/inference/connections.js");
    await initializeDb();
    try {
      // A Cadet Cloud hatch: the modern overlay blob names the cloud
      // provider. The cloud column routes through the canonical
      // platform-backed row — a `cadet-personal` connection backed by a
      // user API key must not be created.
      seed(
        { llm: { default: { provider: CADET_CLOUD_PROVIDER } } },
        { db: getDb() },
      );
      expect(
        getConnection(getDb(), `${CADET_CLOUD_PROVIDER}-personal`),
      ).toBeNull();
      expect(getDb().select().from(providerConnections).all()).toEqual([]);
    } finally {
      getDb().delete(providerConnections).run();
    }
  });

  test("BYOK hatch via the modern overlay key still creates the personal connection", async () => {
    const { initializeDb } = await import("../persistence/db-init.js");
    const { getDb } = await import("../persistence/db-connection.js");
    const { providerConnections } =
      await import("../persistence/schema/inference.js");
    const { getConnection } =
      await import("../providers/inference/connections.js");
    await initializeDb();
    try {
      const llm = seed(
        { llm: { default: { provider: "anthropic" } } },
        { db: getDb() },
      );
      expect(llm.default).toEqual({ provider: "anthropic" });
      const conn = getConnection(getDb(), "anthropic-personal");
      expect(conn?.name).toBe("anthropic-personal");
      expect(conn?.provider).toBe("anthropic");
    } finally {
      getDb().delete(providerConnections).run();
    }
  });
});
