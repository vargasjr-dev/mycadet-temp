/**
 * When IS_CLOUD=true and no config.json exists yet, getConfig() must
 * write all managed-capable service modes as "managed" instead of the
 * per-service schema default. When IS_CLOUD is absent/false, or when
 * config.json already exists, the Zod schema defaults and existing values
 * are preserved unchanged — note that `google-oauth` and `notion-oauth`
 * default to "managed" at the schema level (per JARVIS-966), while every
 * other managed-capable service defaults to "your-own".
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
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

import { enableMemoryV3LiveForNewWorkspacesMigration } from "../workspace/migrations/105-enable-memory-v3-live-for-new-workspaces.js";

// ---------------------------------------------------------------------------
// Mocks — declared before imports that depend on platform/logger
// ---------------------------------------------------------------------------

const WORKSPACE_DIR = process.env.CADET_WORKSPACE_DIR!;
const CONFIG_PATH = join(WORKSPACE_DIR, "config.json");

afterAll(() => {
  mock.restore();
});

import { Database } from "bun:sqlite";

import { drizzle } from "drizzle-orm/bun-sqlite";

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import type { DrizzleDb } from "../persistence/db-connection.js";
import { migrateCreateProviderConnections } from "../persistence/migrations/243-provider-connections.js";
import { migrateProviderConnectionStatusLabel } from "../persistence/migrations/244-provider-connection-status-label.js";
import { migrateProviderConnectionBaseUrlAndModels } from "../persistence/migrations/250-provider-connection-base-url-and-models.js";
import { schema } from "../persistence/schema/index.js";
import { getConnection } from "../providers/inference/connections.js";
import { getProviderDefaultModel } from "../providers/model-intents.js";
import { getConfigQuarantineNoticePath } from "../util/layout.js";
import { getConfigValidationResetNoticePath } from "../util/layout.js";
import { getObjectProperty } from "../util/object.js";
import {
  CODE_DEFAULT_PROFILE_ENTRIES,
  getEffectiveProfile,
  getEffectiveProfiles,
  getEffectiveProfilesForProvider,
} from "./default-profile-catalog.js";
import { resolveCallSiteConfig } from "./llm-resolver.js";
import {
  _recoverFromInvalidConfigForTests,
  _resetLastKnownGoodConfigForTests,
  getConfig,
  getConfigReadOnly,
  invalidateConfigCache,
} from "./loader.js";
import { deepMergeOverwrite } from "./loader.js";
import { loadRawConfig, saveRawConfig } from "./loader.js";
import { _writeQuarantineNotice } from "./loader.js";
import { withSuppressedConfigDiskWritesSync } from "./loader.js";
import { LLMSchema } from "./schemas/llm.js";
import {
  repairInferenceProfiles,
  seedInferenceProfiles,
} from "./seed-inference-profiles.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ensureTestDir(): void {
  const dirs = [
    WORKSPACE_DIR,
    join(WORKSPACE_DIR, "data"),
    join(WORKSPACE_DIR, "data", "memory"),
    join(WORKSPACE_DIR, "data", "memory", "knowledge"),
    join(WORKSPACE_DIR, "data", "logs"),
  ];
  for (const dir of dirs) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }
}

function resetWorkspace(): void {
  if (existsSync(WORKSPACE_DIR)) {
    for (const name of readdirSync(WORKSPACE_DIR)) {
      rmSync(join(WORKSPACE_DIR, name), { recursive: true, force: true });
    }
  }
  ensureTestDir();
}

const serviceSettingsSchema = z.looseObject({
  mode: z.string().optional(),
  provider: z.string().optional(),
});

function readConfig(): Record<string, unknown> {
  return JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
}

// When IS_CLOUD=true, every managed-capable service defaults to "managed".
// Without IS_CLOUD, services split by Zod schema default: google/notion-oauth
// resolve to "managed" (per JARVIS-966), the rest resolve to "your-own".
// web-search is deliberately absent: `provider` is its only axis, so the
// platform context injects no mode for it. image-generation is also absent:
// its managed axis is the provider ("cadet" proxies through the cloud),
// so the cloud context fills `provider: "cadet"` rather than a mode.
const MANAGED_SERVICES = [
  "google-oauth",
  "outlook-oauth",
  "linear-oauth",
  "github-oauth",
  "notion-oauth",
] as const;

/**
 * Services whose Zod schema default is `"managed"` rather than `"your-own"`.
 * For these, the fresh-write and in-memory paths produce `"managed"` even
 * when IS_CLOUD is false/unset — the schema default applies regardless of
 * deployment context. See `assistant/src/config/schemas/services.ts` and
 * JARVIS-966: managed mode is the optimization target for new users on
 * managed-capable infra, since the BYO flow requires a Google Cloud /
 * Notion integration setup that most users never complete.
 */
const SCHEMA_MANAGED_DEFAULT_SERVICES = [
  "google-oauth",
  "notion-oauth",
] as const;

// web-search is absent from both lists: it carries no mode at all.
// image-generation and web-search are absent from both lists: they carry
// no mode at all.
const SCHEMA_YOUR_OWN_DEFAULT_SERVICES = [
  "outlook-oauth",
  "linear-oauth",
  "github-oauth",
] as const;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("cloud-managed config defaults", () => {
  const originalIsPlatform = process.env.IS_CLOUD;

  beforeEach(() => {
    resetWorkspace();
    invalidateConfigCache();
  });

  afterEach(() => {
    invalidateConfigCache();
    // Restore env to its original value
    if (originalIsPlatform === undefined) {
      delete process.env.IS_CLOUD;
    } else {
      process.env.IS_CLOUD = originalIsPlatform;
    }
  });

  test("IS_CLOUD=true, no config file → all 6 cloud service modes written as 'managed', image-generation provider written as 'cadet'", () => {
    process.env.IS_CLOUD = "true";

    getConfig();

    expect(existsSync(CONFIG_PATH)).toBe(true);
    const written: { services?: Record<string, unknown> } = readConfig();
    expect(written.services).toBeDefined();
    const services = written.services!;
    for (const svc of MANAGED_SERVICES) {
      expect(serviceSettingsSchema.optional().parse(services[svc])?.mode).toBe(
        "managed",
      );
    }
    expect(
      serviceSettingsSchema.optional().parse(services["web-search"])?.provider,
    ).toBe("inference-provider-native");
    // image-generation's managed axis is its provider: the cloud context
    // fills "cadet" and never injects a cloud mode (the persisted mode is
    // the schema default).
    const imageGen = serviceSettingsSchema.parse(services["image-generation"]);
    expect(imageGen?.provider).toBe("cadet");
    expect(imageGen?.mode).not.toBe("managed");
  });

  test("IS_CLOUD=false, no config file → service modes follow schema defaults (your-own except google/notion-oauth which are managed)", () => {
    process.env.IS_CLOUD = "false";

    getConfig();

    expect(existsSync(CONFIG_PATH)).toBe(true);
    const written: { services?: Record<string, unknown> } = readConfig();
    expect(written.services).toBeDefined();
    const services = written.services!;
    for (const svc of SCHEMA_YOUR_OWN_DEFAULT_SERVICES) {
      expect(serviceSettingsSchema.optional().parse(services[svc])?.mode).toBe(
        "your-own",
      );
    }
    for (const svc of SCHEMA_MANAGED_DEFAULT_SERVICES) {
      expect(serviceSettingsSchema.optional().parse(services[svc])?.mode).toBe(
        "managed",
      );
    }
  });

  test("IS_CLOUD unset, no config file → service modes follow schema defaults (your-own except google/notion-oauth which are managed)", () => {
    delete process.env.IS_CLOUD;

    getConfig();

    expect(existsSync(CONFIG_PATH)).toBe(true);
    const written: { services?: Record<string, unknown> } = readConfig();
    expect(written.services).toBeDefined();
    const services = written.services!;
    for (const svc of SCHEMA_YOUR_OWN_DEFAULT_SERVICES) {
      expect(serviceSettingsSchema.optional().parse(services[svc])?.mode).toBe(
        "your-own",
      );
    }
    for (const svc of SCHEMA_MANAGED_DEFAULT_SERVICES) {
      expect(serviceSettingsSchema.optional().parse(services[svc])?.mode).toBe(
        "managed",
      );
    }
  });

  test("IS_CLOUD=true, config file already exists → existing service mode values are preserved", () => {
    process.env.IS_CLOUD = "true";

    // Write an existing config with image-generation mode explicitly set to "your-own"
    writeFileSync(
      CONFIG_PATH,
      JSON.stringify(
        {
          services: {
            "image-generation": { mode: "your-own" },
          },
        },
        null,
        2,
      ) + "\n",
    );

    const config = getConfig();

    const written: { services?: Record<string, unknown> } = readConfig();
    expect(written.services).toBeDefined();
    // The raw value must be preserved — backfill path, not fresh-write path.
    // (Migration 134 rewrites this legacy shape at daemon startup; the loader
    // itself must simply leave it alone.)
    expect(
      serviceSettingsSchema
        .optional()
        .parse(written.services!["image-generation"])?.mode,
    ).toBe("your-own");
    // The parsed config strips the legacy key and carries the filled
    // provider; no mode survives the schema.
    expect(config.services["image-generation"]).not.toHaveProperty("mode");
    expect(config.services["image-generation"].provider).toBe("cadet");
  });

  test("IS_CLOUD=true, config file with explicit notion-oauth mode='your-own' → preserved (schema default is 'managed')", () => {
    process.env.IS_CLOUD = "true";

    // notion-oauth's schema default is "managed" (per JARVIS-966), but an
    // explicit user choice of "your-own" must win — the fill-defaults pass
    // must never override an explicit value, even one that contradicts the
    // schema default. Mirror of the image-generation "your-own preserved"
    // test above, but for a service whose schema default is "managed".
    writeFileSync(
      CONFIG_PATH,
      JSON.stringify(
        {
          services: {
            "notion-oauth": { mode: "your-own" },
          },
        },
        null,
        2,
      ) + "\n",
    );

    const config = getConfig();

    const written: { services?: Record<string, unknown> } = readConfig();
    expect(written.services).toBeDefined();
    expect(
      serviceSettingsSchema.optional().parse(written.services!["notion-oauth"])
        ?.mode,
    ).toBe("your-own");
    expect(config.services["notion-oauth"].mode).toBe("your-own");
  });

  test("IS_CLOUD=true, config file exists without a services key → in-memory config has all managed modes", () => {
    // Regression guard for the cloud-managed boot order: by the time
    // `getConfig()` runs, earlier workspace migrations
    // have already written `config.json` (with `llm.profiles` etc.), so
    // `configFileExisted` is true even on a brand-new cloud-managed
    // assistant. Deployment-context defaults must still be applied to the
    // in-memory config for any leaf keys that are absent from disk.
    process.env.IS_CLOUD = "true";

    writeFileSync(
      CONFIG_PATH,
      JSON.stringify(
        {
          llm: {
            profiles: {
              balanced: { provider: "anthropic", model: "claude-sonnet-4.5" },
            },
            activeProfile: "balanced",
          },
        },
        null,
        2,
      ) + "\n",
    );

    const config = getConfig();

    // In-memory config has the deployment-context defaults applied for the
    // missing service-mode fields.
    for (const svc of MANAGED_SERVICES) {
      expect(serviceSettingsSchema.parse(config.services[svc]).mode).toBe(
        "managed",
      );
    }
    // ...and for image-generation's provider, whose fill is "cadet".
    expect(config.services["image-generation"].provider).toBe("cadet");

    // The on-disk file is NOT modified by the fill pass — disk reflects only
    // what was already there. Existing-file branch never re-writes config.json.
    const onDisk = readConfig();
    expect(onDisk["services"]).toBeUndefined();
  });

  test("IS_CLOUD=true, config file exists with an explicit image-generation provider → provider wins over the cadet fill", () => {
    process.env.IS_CLOUD = "true";

    // User has an explicit BYOK image-generation provider on disk. The fill
    // pass targets exactly that leaf (`provider: "cadet"`), so the explicit
    // value must win and no mode is injected — the effective mode is the
    // schema default.
    writeFileSync(
      CONFIG_PATH,
      JSON.stringify(
        {
          services: {
            "image-generation": { provider: "openai" },
          },
        },
        null,
        2,
      ) + "\n",
    );

    const config = getConfig();

    const imageGen = config.services["image-generation"]!;
    expect(imageGen.provider).toBe("openai");
    expect(imageGen).not.toHaveProperty("mode");
  });

  test("IS_CLOUD=false, config file exists without services key → in-memory config keeps schema defaults (your-own except google/notion-oauth which are managed)", () => {
    // Sanity guard: deployment-context defaults are a no-op when IS_CLOUD
    // is not enabled, regardless of whether config.json existed. The Zod
    // schema defaults still apply, so google-oauth and notion-oauth resolve
    // to "managed" while the remaining services resolve to "your-own".
    process.env.IS_CLOUD = "false";

    writeFileSync(
      CONFIG_PATH,
      JSON.stringify(
        {
          llm: {
            profiles: {
              balanced: { provider: "anthropic", model: "claude-sonnet-4.5" },
            },
            activeProfile: "balanced",
          },
        },
        null,
        2,
      ) + "\n",
    );

    const config = getConfig();

    for (const svc of SCHEMA_YOUR_OWN_DEFAULT_SERVICES) {
      expect(serviceSettingsSchema.parse(config.services[svc]).mode).toBe(
        "your-own",
      );
    }
    for (const svc of SCHEMA_MANAGED_DEFAULT_SERVICES) {
      expect(serviceSettingsSchema.parse(config.services[svc]).mode).toBe(
        "managed",
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Mocks — declared before imports that depend on platform/logger
// ---------------------------------------------------------------------------

// Restore all mocked modules after this file's tests complete to prevent
// cross-test contamination when running grouped with other test files.
afterAll(() => {
  mock.restore();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function writeConfig(obj: unknown): void {
  writeFileSync(CONFIG_PATH, JSON.stringify(obj, null, 2) + "\n");
}

/**
 * Mirror the config overlay's replacement flow: the hatch CLI config-sets
 * `llm.default.model` (when provided) and then `llm.default.provider`
 * through the assistant's config API, and the config-write route re-runs
 * the profile seeder in hatch mode on that first provider write (see
 * handleSetConfigByKey). The helper performs the same write-then-seed
 * sequence against the workspace config on disk.
 */
function applyHatchProviderSelection(options: {
  provider: string;
  model?: string;
  activeProfile?: string;
  profiles?: Record<string, unknown>;
  db?: DrizzleDb;
}): void {
  const raw = existsSync(CONFIG_PATH)
    ? jsonObjectSchema.parse(JSON.parse(readFileSync(CONFIG_PATH, "utf-8")))
    : {};
  const llm: Record<string, unknown> = {
    ...jsonObjectSchema.parse(raw.llm ?? {}),
  };
  const hadDefaultProviderBefore =
    getObjectProperty(llm.default, "provider") != null;
  if (options.profiles !== undefined) {
    llm.profiles = options.profiles;
  }
  if (options.activeProfile !== undefined) {
    llm.activeProfile = options.activeProfile;
  }
  llm.default = {
    ...jsonObjectSchema.parse(llm.default ?? {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    provider: options.provider,
  };
  writeFileSync(CONFIG_PATH, JSON.stringify({ ...raw, llm }, null, 2) + "\n");
  invalidateConfigCache();
  if (!hadDefaultProviderBefore) {
    seedInferenceProfiles({ db: options.db });
  }
}

/**
 * Profile names that must stay absent from `llm.profiles` after a BYOK
 * hatch: the default keys (no disabled stubs) and their `custom-*`
 * counterparts (no materialized copies).
 */
const LEGACY_HATCH_PROFILE_NAMES = [
  "balanced",
  "quality-optimized",
  "cost-optimized",
  "custom-balanced",
  "custom-quality-optimized",
  "custom-cost-optimized",
] as const;

/**
 * The cloud Balanced model. These tests assert that resolution serves the
 * code catalog rather than a workspace body, so they follow the catalog
 * instead of restating its pin.
 */
const MANAGED_BALANCED_MODEL = z
  .string()
  .parse(CODE_DEFAULT_PROFILE_ENTRIES.balanced.model);

function createProviderConnectionsDb(): DrizzleDb {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA journal_mode=WAL");
  const db = drizzle(sqlite, { schema });
  migrateCreateProviderConnections(db);
  migrateProviderConnectionStatusLabel(db);
  migrateProviderConnectionBaseUrlAndModels(db);
  return db;
}

// ---------------------------------------------------------------------------
// Tests: deepMergeOverwrite (unit) — JSON-null-as-deletion semantics
//
// `deepMergeOverwrite` backs the config PATCH route and platform
// override paths.
// ---------------------------------------------------------------------------

describe("deepMergeOverwrite", () => {
  test("overwrites top-level scalars", () => {
    const target: Record<string, unknown> = { a: 1, b: "old" };
    deepMergeOverwrite(target, { a: 2, c: "new" });
    expect(target).toEqual({ a: 2, b: "old", c: "new" });
  });

  test("recursively merges nested objects, overwriting leaves", () => {
    const target: Record<string, unknown> = {
      nested: { keep: "yes", change: "before" },
    };
    deepMergeOverwrite(target, {
      nested: { change: "after", added: 42 },
    });
    expect(target).toEqual({
      nested: { keep: "yes", change: "after", added: 42 },
    });
  });

  test("replaces arrays wholesale rather than merging", () => {
    const target: Record<string, unknown> = { items: [1, 2, 3] };
    deepMergeOverwrite(target, { items: [9] });
    expect(target).toEqual({ items: [9] });
  });

  test("assigns null to scalar fields (preserves nullable config values)", () => {
    const target: Record<string, unknown> = { a: 1, b: 2 };
    deepMergeOverwrite(target, { a: null });
    expect(target).toEqual({ a: null, b: 2 });
    expect("a" in target).toBe(true);
  });

  test("assigns null to nested scalar fields, preserving siblings", () => {
    const target: Record<string, unknown> = {
      a: { b: 1, c: 2, d: 3 },
    };
    deepMergeOverwrite(target, { a: { b: null } });
    expect(target).toEqual({ a: { b: null, c: 2, d: 3 } });
    expect("b" in jsonObjectSchema.parse(target.a)).toBe(true);
  });

  test("assigns null to existing null fields (no-op for already-null)", () => {
    const target: Record<string, unknown> = {
      heartbeat: { activeHoursStart: null, intervalMs: 6000 },
    };
    deepMergeOverwrite(target, {
      heartbeat: { activeHoursStart: null },
    });
    expect(target).toEqual({
      heartbeat: { activeHoursStart: null, intervalMs: 6000 },
    });
  });

  test("deletion of a nested key whose value is itself an object", () => {
    // Models the macOS clear-call-site-override case:
    // PATCH { llm: { callSites: { commitMessage: null } } } removes the
    // commitMessage entry entirely while keeping other call-site entries
    // and unrelated llm fields intact.
    const target: Record<string, unknown> = {
      llm: {
        provider: "anthropic",
        callSites: {
          commitMessage: { provider: "openai", model: "gpt-4" },
          memoryRetrieval: { profile: "fast" },
        },
      },
    };
    deepMergeOverwrite(target, {
      llm: { callSites: { commitMessage: null } },
    });
    expect(target).toEqual({
      llm: {
        provider: "anthropic",
        callSites: {
          memoryRetrieval: { profile: "fast" },
        },
      },
    });
  });

  test("deletion is a no-op when the key is already absent", () => {
    const target: Record<string, unknown> = { a: 1 };
    deepMergeOverwrite(target, { missing: null });
    expect(target).toEqual({ a: 1 });
    expect("missing" in target).toBe(false);
  });

  test("strips null leaves when assigning a whole subtree to a missing key", () => {
    // Models a PATCH that introduces a new call-site entry while clearing
    // some of its sub-fields in the same payload — the nulls must not
    // be persisted.
    const target: Record<string, unknown> = { llm: { provider: "anthropic" } };
    deepMergeOverwrite(target, {
      llm: {
        callSites: {
          commitMessage: { provider: null, model: "gpt-4", profile: null },
        },
      },
    });
    expect(target).toEqual({
      llm: {
        provider: "anthropic",
        callSites: {
          commitMessage: { model: "gpt-4" },
        },
      },
    });
  });

  test("strips null leaves when overwriting a scalar with an object subtree", () => {
    const target: Record<string, unknown> = { a: 1 };
    deepMergeOverwrite(target, { a: { b: null, c: 5, d: { e: null, f: 6 } } });
    expect(target).toEqual({ a: { c: 5, d: { f: 6 } } });
  });

  test("nullable config fields: null replaces scalar default, not deleted", () => {
    // Models PATCH { heartbeat: { activeHoursStart: null, activeHoursEnd: null } }
    // on a config where the defaults (8, 22) are in place. The nullable fields
    // must store null (meaning "disabled") — NOT be deleted (which would
    // re-apply schema defaults on next load).
    const target: Record<string, unknown> = {
      heartbeat: { intervalMs: 6000, activeHoursStart: 8, activeHoursEnd: 22 },
    };
    deepMergeOverwrite(target, {
      heartbeat: { activeHoursStart: null, activeHoursEnd: null },
    });
    expect(target).toEqual({
      heartbeat: {
        intervalMs: 6000,
        activeHoursStart: null,
        activeHoursEnd: null,
      },
    });
  });

  test("mixed: deletes object entries, assigns null to scalars in same merge", () => {
    // Verifies both behaviors coexist in a single merge: object entries are
    // deleted (call-site clearing) while scalar nulls are assigned (nullable fields).
    const target: Record<string, unknown> = {
      llm: {
        callSites: {
          commitMessage: { provider: "openai" },
        },
      },
      heartbeat: { activeHoursStart: 8 },
    };
    deepMergeOverwrite(target, {
      llm: { callSites: { commitMessage: null } },
      heartbeat: { activeHoursStart: null },
    });
    expect(target).toEqual({
      llm: { callSites: {} },
      heartbeat: { activeHoursStart: null },
    });
  });

  test("preserves explicit boolean false and zero (not treated as null)", () => {
    const target: Record<string, unknown> = { a: true, b: 1 };
    deepMergeOverwrite(target, { a: false, b: 0 });
    expect(target).toEqual({ a: false, b: 0 });
  });

  test("undefined override values are passed through, not treated as deletion", () => {
    // JSON.parse never produces undefined, but guard the in-process call path:
    // an explicit undefined assignment should follow the same "scalar overwrite"
    // path as before, not the null-deletion path.
    const target: Record<string, unknown> = { a: 1 };
    deepMergeOverwrite(target, { a: undefined });
    expect("a" in target).toBe(true);
    expect(target.a).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Tests: getConfig() startup behavior
//
// Contract: disk = user intent, in-memory cache = effective values. getConfig
// must NOT silently materialize schema defaults into config.json on load.
// The legitimate self-healing paths that DO rewrite the file (deprecated-key
// strip, fresh-config seed, corrupt-JSON quarantine) are protected below.
// ---------------------------------------------------------------------------

describe("getConfig startup behavior", () => {
  beforeEach(() => {
    ensureTestDir();
    const resetPaths = [
      CONFIG_PATH,
      join(WORKSPACE_DIR, "default-config.json"),
      join(WORKSPACE_DIR, "hatch-overlay.json"),
      join(WORKSPACE_DIR, "keys.enc"),
      join(WORKSPACE_DIR, "data"),
      join(WORKSPACE_DIR, "data", "memory"),
    ];
    for (const path of resetPaths) {
      if (existsSync(path)) {
        rmSync(path, { recursive: true, force: true });
      }
    }
    // Also clear any leftover quarantine files from previous test runs.
    if (existsSync(WORKSPACE_DIR)) {
      for (const entry of readdirSync(WORKSPACE_DIR)) {
        if (entry.startsWith("config.json.corrupt-")) {
          rmSync(join(WORKSPACE_DIR, entry), { force: true });
        }
      }
    }
    // Clear any leftover config-quarantine notice sentinel from prior runs.
    const noticePath = getConfigQuarantineNoticePath();
    if (existsSync(noticePath)) {
      rmSync(noticePath, { force: true });
    }
    ensureTestDir();
    delete process.env.IS_CLOUD;
    invalidateConfigCache();
  });

  afterEach(() => {
    delete process.env.IS_CLOUD;
    invalidateConfigCache();
  });

  test("does not modify existing config.json on load", () => {
    // Write a partial config and confirm the file's bytes are unchanged
    // after getConfig(). Schema defaults must apply in-memory only; disk
    // is the user's source of truth.
    writeConfig({ provider: "anthropic" });
    const before = readFileSync(CONFIG_PATH);

    getConfig();

    const after = readFileSync(CONFIG_PATH);
    expect(after.equals(before)).toBe(true);
  });

  test("reloads cached config when config.json is updated externally", () => {
    // Models a CLI subprocess writing twilio.accountSid while the assistant
    // process already has an effective config cached in memory.
    writeConfig({ twilio: { accountSid: "AC_cached_before" } });
    expect(getConfig().twilio.accountSid).toBe("AC_cached_before");

    writeConfig({
      twilio: { accountSid: "AC_fresh_after_external_write" },
    });

    expect(getConfig().twilio.accountSid).toBe("AC_fresh_after_external_write");
  });

  test("still strips deprecated fields and rewrites", () => {
    // `warnAndStripDeprecatedFields` is a legitimate self-healing path:
    // it removes fields the schema no longer recognizes and persists the
    // cleaned config so the deprecation warning fires only once.
    writeConfig({
      provider: "anthropic",
      rateLimit: { maxTokensPerSession: 100_000 },
    });

    getConfig();

    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
    expect(raw.rateLimit?.maxTokensPerSession).toBeUndefined();
    // Other rateLimit keys are not affected — only the deprecated entry is stripped
    expect(raw.provider).toBe("anthropic");
  });

  test("strips memory.jobs.batchSize from existing user configs", () => {
    // Pre-PR-#29364, the memory job worker read `memory.jobs.batchSize` to
    // size its single claim batch. The per-lane scheduler no longer reads
    // it, so the field is deprecated. Existing configs that have it
    // written to disk should load cleanly with the field silently stripped.
    writeConfig({
      provider: "anthropic",
      memory: { jobs: { batchSize: 25, workerConcurrency: 4 } },
    });

    getConfig();

    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
    expect(raw.memory?.jobs?.batchSize).toBeUndefined();
    // Sibling fields under memory.jobs are preserved
    expect(raw.memory?.jobs?.workerConcurrency).toBe(4);
  });

  test("strips daemon.reapOrphanedSubprocesses from existing user configs", () => {
    // `daemon.reapOrphanedSubprocesses` is a deprecated opt-in flag: the
    // orphan-subprocess reaper runs by default whenever the daemon is PID 1 on
    // Linux. Existing configs that have it written to disk should load cleanly
    // with the field silently stripped.
    writeConfig({
      provider: "anthropic",
      daemon: { reapOrphanedSubprocesses: true, standaloneRecording: false },
    });

    getConfig();

    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
    expect(raw.daemon?.reapOrphanedSubprocesses).toBeUndefined();
    // Sibling fields under daemon are preserved
    expect(raw.daemon?.standaloneRecording).toBe(false);
  });

  test("strips calls.voice.language from existing user configs", () => {
    // `calls.voice.language` is a retired no-op knob: nothing read it.
    // The spoken language lives at `services.stt.language` and per-language
    // TTS voices at `services.tts.providers.<id>.languageVoices`. Existing
    // configs that have it written to disk should load cleanly with the
    // field stripped and its siblings preserved.
    writeConfig({
      provider: "anthropic",
      calls: { voice: { language: "es-ES", telephonyStreaming: false } },
    });

    getConfig();

    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
    expect(raw.calls?.voice?.language).toBeUndefined();
    // Sibling fields under calls.voice are preserved
    expect(raw.calls?.voice?.telephonyStreaming).toBe(false);
  });

  test("boot repairs a non-dispatchable active profile", () => {
    writeConfig({
      llm: {
        default: { provider: "anthropic", model: "claude-opus-4-7" },
        profiles: {
          placeholder: { label: "Placeholder" },
        },
        profileOrder: ["placeholder"],
        activeProfile: "placeholder",
      },
    });

    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.profiles.placeholder).toBeUndefined();
    expect(raw.llm.profileOrder).not.toContain("placeholder");
    expect(raw.llm.activeProfile).toBe("balanced");
  });

  test("boot removes non-dispatchable profile references", () => {
    writeConfig({
      llm: {
        default: { provider: "anthropic", model: "claude-opus-4-7" },
        profiles: {
          placeholder: { label: "Placeholder" },
          pinned: {
            provider: "anthropic",
            model: "claude-opus-4-7",
          },
          blend: {
            mix: [
              { profile: "placeholder", weight: 1 },
              { profile: "pinned", weight: 1 },
            ],
          },
        },
        profileOrder: ["placeholder", "blend", "pinned"],
        activeProfile: "blend",
        advisorProfile: "placeholder",
        callSites: {
          commitMessage: {
            profile: "placeholder",
            maxTokens: 256,
          },
        },
      },
    });

    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.profiles.placeholder).toBeUndefined();
    expect(raw.llm.profiles.blend).toBeUndefined();
    expect(raw.llm.profiles.pinned.provider).toBe("anthropic");
    expect(raw.llm.profileOrder).not.toContain("placeholder");
    expect(raw.llm.profileOrder).not.toContain("blend");
    expect(raw.llm.activeProfile).toBe("balanced");
    expect(raw.llm.advisorProfile).toBe("quality-optimized");
    expect(raw.llm.callSites.commitMessage.profile).toBeUndefined();
    expect(raw.llm.callSites.commitMessage.maxTokens).toBe(256);
  });

  test("off-cloud hatch with openai resolves the defaults through the openai column", () => {
    applyHatchProviderSelection({ provider: "openai" });
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.activeProfile).toBe("balanced");
    expect(raw.llm.default).toEqual({ provider: "openai" });
    for (const name of LEGACY_HATCH_PROFILE_NAMES) {
      expect(raw.llm.profiles[name]).toBeUndefined();
    }

    // The defaults resolve active through the openai column of the matrix,
    // stamped with the personal connection.
    const effective = getEffectiveProfilesForProvider(LLMSchema.parse(raw.llm));
    expect(effective.balanced?.provider).toBe("openai");
    expect(effective.balanced?.model).toBe("gpt-5.6-luna");
    expect(effective.balanced?.provider_connection).toBe("openai-personal");
    expect(effective["quality-optimized"]?.provider).toBe("openai");
    expect(effective["quality-optimized"]?.model).toBe("gpt-5.6-sol");
    expect(effective["cost-optimized"]?.provider).toBe("openai");
    expect(effective["cost-optimized"]?.model).toBe("gpt-5.6-luna");
  });

  test("off-cloud hatch with a provider outside the named matrix columns resolves through the shared BYOK templates", () => {
    // `together` has no column in PROFILE_IMPLS and no intent table: the
    // defaults must still anchor on it (not fall back to anthropic), backed
    // by the `together-personal` connection and its catalog defaultModel.
    const db = createProviderConnectionsDb();

    applyHatchProviderSelection({ provider: "together", db });
    const config = getConfig();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.activeProfile).toBe("balanced");
    expect(raw.llm.default).toEqual({ provider: "together" });
    // The parsed schema keeps the blob — the partial-fragment field must not
    // drop it.
    expect(config.llm.default).toEqual({ provider: "together" });
    for (const name of LEGACY_HATCH_PROFILE_NAMES) {
      expect(raw.llm.profiles[name]).toBeUndefined();
    }
    expect(getConnection(db, "together-personal")).not.toBeNull();

    const effective = getEffectiveProfilesForProvider(LLMSchema.parse(raw.llm));
    for (const name of [
      "balanced",
      "quality-optimized",
      "cost-optimized",
    ] as const) {
      expect(effective[name]?.provider).toBe("together");
      expect(effective[name]?.provider_connection).toBe("together-personal");
      expect(effective[name]?.model).toBe(getProviderDefaultModel("together"));
    }
  });

  test("off-cloud hatch with a connection-eligible provider that is not a default-provider choice falls back to anthropic", () => {
    // `typesafe` passes the connection gate (API-key catalog provider, and
    // not in PROVIDERS_REQUIRING_BASE_URL_AND_MODELS) but it is not a known
    // LLM provider, so no profile can reference it and it is not a
    // DEFAULT_PROVIDER_CHOICES member. The key and `typesafe-personal`
    // connection are still stored for manually-created profiles, but the
    // defaults anchor on anthropic: the seeder re-anchors the freshly
    // written provider on its way through.
    const db = createProviderConnectionsDb();

    applyHatchProviderSelection({ provider: "typesafe", db });
    const config = getConfig();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.activeProfile).toBe("balanced");
    expect(raw.llm.default).toEqual({ provider: "anthropic" });
    expect(config.llm.default).toEqual({ provider: "anthropic" });
    for (const name of LEGACY_HATCH_PROFILE_NAMES) {
      expect(raw.llm.profiles[name]).toBeUndefined();
    }
    expect(getConnection(db, "typesafe-personal")).not.toBeNull();

    const effective = getEffectiveProfilesForProvider(LLMSchema.parse(raw.llm));
    for (const name of [
      "balanced",
      "quality-optimized",
      "cost-optimized",
    ] as const) {
      expect(effective[name]?.provider).toBe("anthropic");
      expect(effective[name]?.provider_connection).toBe("anthropic-personal");
    }
  });

  test("off-cloud boot leaves an existing managed entry byte-identical", () => {
    // A drifted full-body entry left by a previous release stays exactly
    // as written — boots never rewrite managed entries. Content is served
    // from the code catalog at resolution time instead.
    const drifted = {
      provider: "cadet",
      model: "claude-sonnet-4-6",
    };
    writeConfig({
      llm: {
        profiles: { balanced: drifted },
        activeProfile: "balanced",
      },
    });

    // Non-hatch boot (no overlay).
    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.profiles.balanced).toEqual(drifted);
    expect(raw.llm.activeProfile).toBe("balanced");
    // Resolution ignores the drifted body: a cadet-provider entry
    // contributes only label/status/topP, everything else comes from the
    // catalog.
    const effectiveBalanced = getEffectiveProfile(raw.llm.profiles, "balanced");
    expect(effectiveBalanced?.model).toBe(MANAGED_BALANCED_MODEL);
    expect(effectiveBalanced?.provider_connection).toBeUndefined();
  });

  test("defaults the advisor profile to the cloud Quality profile", () => {
    writeConfig({ llm: { default: { provider: "anthropic" } } });

    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    // The strongest active managed default via the effective view. No
    // workspace entry backs it — the content is code-owned.
    expect(raw.llm.advisorProfile).toBe("quality-optimized");
    expect(raw.llm.profiles["quality-optimized"]).toBeUndefined();
    const effectiveQuality = getEffectiveProfile(
      raw.llm.profiles,
      "quality-optimized",
    );
    expect(effectiveQuality?.model).toBe("gpt-5.6-sol");
  });

  test("platform boot leaves a drifted managed entry byte-identical; resolution serves catalog content", () => {
    // Headline behavior: default profile content is code-owned, so model/config
    // updates ship in a release without any workspace rewrite. Boots never
    // touch managed entries; the effective view serves the catalog body and
    // overlays only label/status/topP from the workspace entry.
    process.env.IS_CLOUD = "true";

    const drifted = {
      provider: "cadet",
      model: "gpt-5.4",
      maxTokens: 1,
    };
    writeConfig({
      llm: {
        profiles: { balanced: drifted },
        activeProfile: "balanced",
      },
    });

    // Non-hatch boot (no overlay).
    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.profiles.balanced).toEqual(drifted);
    expect(raw.llm.activeProfile).toBe("balanced");
    const effectiveBalanced = getEffectiveProfile(raw.llm.profiles, "balanced");
    expect(effectiveBalanced?.model).toBe(MANAGED_BALANCED_MODEL);
    expect(effectiveBalanced?.maxTokens).toBe(32000);
    expect(effectiveBalanced?.provider_connection).toBeUndefined();
    // The catalog body carries no topP and the entry has none, so the
    // effective profile has no topP override.
    expect("topP" in (effectiveBalanced ?? {})).toBe(false);
  });

  test("platform boot preserves user-edited label and status on a managed stub", () => {
    // The workspace-owned fields a user may set on a cloud profile — label
    // and status — live on the stub, which boots never touch. The effective
    // view overlays them onto the code-owned body.
    process.env.IS_CLOUD = "true";

    const edited = {
      provider: "cadet",
      label: "My Default",
      status: "disabled",
    };
    writeConfig({
      llm: {
        profiles: { balanced: edited },
        activeProfile: "balanced",
      },
    });

    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.profiles.balanced).toEqual(edited);
    const effectiveBalanced = getEffectiveProfile(raw.llm.profiles, "balanced");
    // Content is served from the catalog...
    expect(effectiveBalanced?.model).toBe(MANAGED_BALANCED_MODEL);
    // ...with the user's label and status overlaid.
    expect(effectiveBalanced?.label).toBe("My Default");
    expect(effectiveBalanced?.status).toBe("disabled");
  });

  test("off-cloud boot preserves a user-edited label on a managed stub (Codex P1 on PR #30362)", () => {
    // Simulate a user who renamed the cloud "balanced" profile via
    // PUT /v1/config/llm/profiles/balanced { label: "My Default" }.
    const stub = { provider: "cadet", label: "My Default" };
    writeConfig({
      llm: {
        profiles: { balanced: stub },
        activeProfile: "balanced",
      },
    });

    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    // The stub is untouched, and the user's label rides on top of the
    // catalog body in the effective view.
    expect(raw.llm.profiles.balanced).toEqual(stub);
    const effectiveBalanced = getEffectiveProfile(raw.llm.profiles, "balanced");
    expect(effectiveBalanced?.label).toBe("My Default");
    expect(effectiveBalanced?.model).toBe(MANAGED_BALANCED_MODEL);
  });

  test("off-cloud boot preserves user-toggled status on a managed stub", () => {
    // Simulate a user who disabled the cloud "balanced" profile via
    // PUT /v1/config/llm/profiles/balanced { status: "disabled" }.
    const stub = { provider: "cadet", status: "disabled" };
    writeConfig({
      llm: {
        profiles: { balanced: stub },
        activeProfile: "balanced",
      },
    });

    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.profiles.balanced).toEqual(stub);
    const effectiveBalanced = getEffectiveProfile(raw.llm.profiles, "balanced");
    expect(effectiveBalanced?.status).toBe("disabled");
    // Content still comes from the catalog — only label/status/topP are
    // workspace-owned.
    expect(effectiveBalanced?.model).toBe(MANAGED_BALANCED_MODEL);
  });

  test("boot preserves a user-edited topP override on a managed stub", () => {
    // Simulate a user who overrode topP on the cloud "balanced" profile via
    // PUT /v1/config/llm/profiles/balanced { topP: 0.5 }. The override lives
    // on the stub, survives boots untouched, and overlays the catalog body
    // (which carries no topP of its own).
    const stub = { provider: "cadet", topP: 0.5 };
    writeConfig({
      llm: {
        profiles: { balanced: stub },
        activeProfile: "balanced",
      },
    });

    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.profiles.balanced).toEqual(stub);
    const effectiveBalanced = getEffectiveProfile(raw.llm.profiles, "balanced");
    expect(effectiveBalanced?.topP).toBe(0.5);
    // Content still comes from the catalog — topP is workspace-owned, the
    // rest is code-owned.
    expect(effectiveBalanced?.model).toBe(MANAGED_BALANCED_MODEL);
  });

  test("effective balanced profile carries no topP override by default", () => {
    // Boots write no managed entry, and the catalog body (matching the
    // quality profile) carries no topP — so the effective balanced profile
    // has none either.
    writeConfig({ llm: {} });

    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.profiles.balanced).toBeUndefined();
    const effectiveBalanced = getEffectiveProfile(raw.llm.profiles, "balanced");
    expect("topP" in (effectiveBalanced ?? {})).toBe(false);
  });

  test("off-cloud reseed preserves an explicit null label (user cleared it)", () => {
    // Setting label to null is the "clear" intent — must survive too,
    // otherwise the next boot would re-stamp the template's default
    // label and ignore the user's clear action.
    writeConfig({
      llm: {
        profiles: {
          balanced: {
            provider: "cadet",
            model: "old-model",
            label: null,
          },
        },
        activeProfile: "balanced",
      },
    });

    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.profiles.balanced.label).toBeNull();
  });

  test("non-hatch off-cloud boot writes no managed entries; defaults resolve bare-labeled from the catalog", () => {
    // First boot of a config with no prior profiles and no hatch overlay:
    // nothing is materialized for the default names. The " (Managed)" label
    // suffix exists only on the thin stubs written at BYOK hatch time; a
    // plain boot serves the bare catalog labels through the effective view.
    writeConfig({});

    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.profiles.balanced).toBeUndefined();
    const effectiveBalanced = getEffectiveProfile(raw.llm.profiles, "balanced");
    expect(effectiveBalanced?.label).toBe("Balanced");
    expect(effectiveBalanced?.model).toBe(MANAGED_BALANCED_MODEL);
    // Status is unset — the default resolves active.
    expect("status" in (effectiveBalanced ?? {})).toBe(false);
  });

  test("an active managed backup profile survives a reload", () => {
    // A managed backup resolves from the code catalog without being
    // materialized in `llm.profiles`, so selecting one persists nothing but
    // the reference. If the schema did not treat backup keys as
    // always-available references, the strip-and-reparse in `getConfig`
    // would drop `activeProfile` and the seeder would reset the user's
    // chat-model selection to `balanced` on the next boot.
    writeConfig({
      llm: {
        default: {
          provider: "cadet",
        },
        profiles: {},
        activeProfile: "balanced-backup",
      },
    });

    const config = getConfig();
    expect(config.llm.activeProfile).toBe("balanced-backup");

    repairInferenceProfiles();

    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
    expect(raw.llm.activeProfile).toBe("balanced-backup");
    expect(raw.llm.profiles["balanced-backup"]).toBeUndefined();
  });

  test("an active managed backup profile is repaired on a BYOK install", () => {
    // Backups live on the cloud column alone, so under a BYOK default
    // provider the selection names a profile that resolves to nothing. The
    // schema rejects the reference on load and the seeder, which resolves
    // availability through the same provider-aware view, repairs the stored
    // selection instead of preserving a dead pointer.
    writeConfig({
      llm: {
        default: {
          provider: "anthropic",
        },
        profiles: {},
        activeProfile: "balanced-backup",
      },
    });

    const config = getConfig();
    expect(config.llm.activeProfile).toBeUndefined();

    repairInferenceProfiles();

    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
    expect(raw.llm.activeProfile).toBe("balanced");
  });

  test("a call site pinned to a cloud backup profile survives a reload", () => {
    writeConfig({
      llm: {
        default: {
          provider: "cadet",
        },
        profiles: {},
        activeProfile: "balanced",
        callSites: { recall: { profile: "cost-optimized-backup" } },
      },
    });

    const config = getConfig();
    expect(config.llm.callSites.recall?.profile).toBe("cost-optimized-backup");

    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
    expect(raw.llm.callSites.recall.profile).toBe("cost-optimized-backup");
  });

  test("off-cloud BYOK hatch defaults advisor to quality-optimized", () => {
    applyHatchProviderSelection({ provider: "anthropic" });
    const config = getConfig();

    expect(config.llm.activeProfile).toBe("balanced");
    expect(config.llm.advisorProfile).toBe("quality-optimized");
  });

  test("off-cloud boot clears a disabled managed advisor even when a personal profile exists", () => {
    writeConfig({
      llm: {
        advisorProfile: "frontier",
        profiles: {
          frontier: {
            provider: "cadet",
            model: "claude-opus-4-8",
            status: "disabled",
          },
          balanced: {
            provider: "cadet",
            model: "open-model",
            status: "disabled",
          },
          "quality-optimized": {
            provider: "cadet",
            model: "accounts/fireworks/models/glm-5p2",
            status: "disabled",
          },
          "cost-optimized": {
            provider: "cadet",
            model: "accounts/fireworks/models/deepseek-v4-flash",
            status: "disabled",
          },
          "custom-quality-optimized": {
            provider: "cadet",
            provider_connection: "anthropic-personal",
            model: "claude-opus-4-8",
            label: "Quality",
          },
        },
      },
    });

    repairInferenceProfiles();
    const config = getConfig();

    // Advisor repair only considers the cloud defaults; a user profile is
    // never auto-selected, so a fully-disabled managed set clears the field.
    expect(config.llm.advisorProfile).toBeUndefined();
  });

  test("platform boot repairs a disabled managed advisor to an active cloud profile", () => {
    process.env.IS_CLOUD = "true";
    writeConfig({
      llm: {
        advisorProfile: "frontier",
        profiles: {
          frontier: {
            provider: "cadet",
            model: "claude-opus-4-8",
            status: "disabled",
          },
          "custom-quality-optimized": {
            provider: "cadet",
            provider_connection: "anthropic-personal",
            model: "claude-opus-4-8",
            label: "Quality",
          },
        },
      },
    });

    repairInferenceProfiles();
    const config = getConfig();

    expect(config.llm.advisorProfile).toBe("quality-optimized");
  });

  test("off-cloud managed-inference hatch respects explicit non-managed active connection", () => {
    const db = createProviderConnectionsDb();

    applyHatchProviderSelection({
      provider: "anthropic",
      activeProfile: "balanced",
      profiles: {
        balanced: {
          provider: "cadet",
          provider_connection: "anthropic-personal",
          model: "claude-sonnet-4-6",
        },
      },
      db,
    });
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.activeProfile).toBe("balanced");
    expect(raw.llm.profiles.balanced.provider_connection).toBe(
      "anthropic-personal",
    );
    // Connections exist (status is no longer a connection-level concept).
    expect(getConnection(db, "anthropic-managed")).not.toBeNull();
    expect(getConnection(db, "openai-managed")).not.toBeNull();
    expect(getConnection(db, "gemini-managed")).not.toBeNull();
  });

  test("on-cloud hatch writes no managed stubs; catalog labels stay bare", () => {
    process.env.IS_CLOUD = "true";

    applyHatchProviderSelection({ provider: "anthropic" });
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    // Platform hatches materialize nothing, and the catalog labels carry no
    // "(Managed)" suffix — the personal profiles don't exist here so there's
    // nothing to disambiguate from.
    expect(raw.llm.profiles).toEqual({});
    const effective = getEffectiveProfiles(raw.llm.profiles);
    expect(effective.balanced?.label).toBe("Balanced");
    expect(effective["quality-optimized"]?.label).toBe("Quality");
    expect(effective["cost-optimized"]?.label).toBe("Budget");
  });

  test("a cloud key missing from profileOrder lands beside its siblings", () => {
    // An install that predates a newly shipped cloud profile, with a custom
    // profile already in its order. The new key belongs with the other
    // cloud profiles, not after whatever the user has arranged below them.
    writeConfig({
      llm: {
        default: { provider: "anthropic", model: "claude-opus-4-7" },
        profiles: {
          "my-custom": { source: "user", provider: "anthropic", model: "x" },
        },
        profileOrder: [
          "balanced",
          "quality-optimized",
          "cost-optimized",
          "my-custom",
        ],
        activeProfile: "balanced",
      },
    });

    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.profileOrder).toEqual([
      "balanced",
      "quality-optimized",
      "cost-optimized",
      "latency-optimized",
      "balanced-backup",
      "quality-optimized-backup",
      "cost-optimized-backup",
      "latency-optimized-backup",
      "jev-managed",
      "my-custom",
    ]);
  });

  test("boot leaves legacy bare labels on managed entries untouched", () => {
    // Existing off-cloud install has bare labels (`label: "Balanced"`)
    // on its managed entries. Boots never rewrite managed entries — there
    // is no label-suffix upgrade pass — so the entries stay byte-identical
    // and the bare labels flow through the effective view.
    const legacyProfiles = {
      balanced: {
        provider: "cadet",
        model: "claude-sonnet-4-6",
        label: "Balanced",
      },
      "quality-optimized": {
        provider: "cadet",
        label: "Quality",
      },
      "cost-optimized": {
        provider: "cadet",
        label: "Speed",
      },
    };
    writeConfig({
      llm: {
        default: { provider: "anthropic", model: "claude-opus-4-7" },
        profiles: legacyProfiles,
        activeProfile: "balanced",
      },
    });

    // No overlay → not a hatch.
    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.profiles).toEqual(legacyProfiles);
    const effective = getEffectiveProfiles(raw.llm.profiles);
    expect(effective.balanced?.label).toBe("Balanced");
    expect(effective["quality-optimized"]?.label).toBe("Quality");
    expect(effective["cost-optimized"]?.label).toBe("Speed");
  });

  test("boot preserves user-customized labels and explicit null on off-cloud", () => {
    // A user-set string that differs from the bare default survives, as
    // does an explicit null (user cleared the label) — boots never touch
    // managed entries, whatever label state they carry.
    writeConfig({
      llm: {
        default: { provider: "anthropic", model: "claude-opus-4-7" },
        profiles: {
          balanced: {
            provider: "cadet",
            model: "claude-sonnet-4-6",
            label: "My Balanced",
          },
          "quality-optimized": {
            provider: "cadet",
            label: null,
          },
          // Already-suffixed labels are also preserved (idempotency).
          "cost-optimized": {
            provider: "cadet",
            label: "Speed (Managed)",
          },
        },
        activeProfile: "balanced",
      },
    });

    repairInferenceProfiles();
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));

    expect(raw.llm.profiles.balanced.label).toBe("My Balanced");
    expect(raw.llm.profiles["quality-optimized"].label).toBeNull();
    expect(raw.llm.profiles["cost-optimized"].label).toBe("Speed (Managed)");
  });

  test("platform boot leaves a bare label on a cloud entry untouched", () => {
    // An on-cloud install with a bare "Balanced" label keeps it — boots
    // never rewrite managed entries, and no suffix exists on platform.
    process.env.IS_CLOUD = "true";
    writeConfig({
      llm: {
        default: { provider: "anthropic", model: "claude-opus-4-7" },
        profiles: {
          balanced: {
            provider: "cadet",
            model: "claude-sonnet-4-6",
            label: "Balanced",
          },
        },
        activeProfile: "balanced",
      },
    });

    repairInferenceProfiles();
    const config = getConfig();

    expect(config.llm.profiles.balanced?.label).toBe("Balanced");
  });

  test("subsequent off-cloud boot preserves user-set status on cloud profiles", () => {
    // Simulate a user who hatched yesterday, then re-enabled the cloud
    // Balanced profile (they have platform auth via a separate route).
    writeConfig({
      llm: {
        default: { provider: "anthropic", model: "claude-opus-4-7" },
        profiles: {
          balanced: {
            provider: "cadet",
            model: "claude-sonnet-4-6",
            label: "Balanced (Managed)",
            status: "active",
          },
          "custom-balanced": {
            provider: "cadet",
            provider_connection: "anthropic-personal",
            model: "claude-sonnet-4-6",
            label: "Balanced",
          },
        },
        activeProfile: "balanced",
      },
    });

    // No overlay → this is a normal boot, not a hatch.
    repairInferenceProfiles();
    const config = getConfig();

    // User's "active" decision survives the boot upsert.
    expect(config.llm.profiles.balanced?.status).toBe("active");
    // Label is still suffixed (Cadet can push label updates).
    expect(config.llm.profiles.balanced?.label).toBe("Balanced (Managed)");
  });
});

/**
 * A corrupt config.json (truncated during a power-loss mid-write, or
 * hand-edited to invalid JSON) is quarantined by the loader, which
 * logs an error with a remediation hint and falls through to the
 * default-config path so startup proceeds. These tests verify that
 * getConfig() / loadRawConfig() never throw on corrupt input, and
 * that the corrupt file is preserved for debugging.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resetWorkspaceConfigLoaderCorrupt(): void {
  for (const name of readdirSync(WORKSPACE_DIR)) {
    rmSync(join(WORKSPACE_DIR, name), { recursive: true, force: true });
  }
  ensureTestDir();
}

function listQuarantinedFiles(): string[] {
  return readdirSync(WORKSPACE_DIR).filter((name) =>
    /^config\.json\.corrupt-.+\.json$/.test(name),
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("getConfig corrupt-file recovery", () => {
  beforeEach(() => {
    resetWorkspaceConfigLoaderCorrupt();
    invalidateConfigCache();
  });

  afterEach(() => {
    invalidateConfigCache();
  });

  test("quarantines corrupt config.json and returns defaults", () => {
    // Simulate a truncated mid-write: valid JSON prefix, abrupt end.
    writeFileSync(CONFIG_PATH, '{"provider": "anthropic", "mo');

    // Must not throw — the daemon must never block startup on corrupt config.
    const config = getConfig();

    // Defaults loaded — config is populated through the Zod schema.
    expect(config).toBeDefined();
    expect(config.memory).toBeDefined();

    // Corrupt file renamed, not deleted — content preserved for debug.
    const quarantined = listQuarantinedFiles();
    expect(quarantined).toHaveLength(1);
    const quarantinedPath = join(WORKSPACE_DIR, quarantined[0]);
    expect(readFileSync(quarantinedPath, "utf-8")).toBe(
      '{"provider": "anthropic", "mo',
    );

    // After quarantine the daemon wrote a fresh default config.json.
    expect(existsSync(CONFIG_PATH)).toBe(true);
  });

  test("loads a valid config without renaming (regression guard)", () => {
    writeFileSync(
      CONFIG_PATH,
      JSON.stringify({ provider: "anthropic", model: "claude-opus-4-7" }),
    );

    const config = getConfig();
    expect(config).toBeDefined();

    // No quarantine file for valid JSON.
    expect(listQuarantinedFiles()).toHaveLength(0);
    // The original file is still present.
    expect(existsSync(CONFIG_PATH)).toBe(true);
  });

  test("does not re-quarantine existing quarantine files on subsequent startups", () => {
    // First startup: corrupt config is quarantined.
    writeFileSync(CONFIG_PATH, "}{not json");
    getConfig();

    const firstBatch = listQuarantinedFiles();
    expect(firstBatch).toHaveLength(1);

    // Daemon restart with no new config.json (the loader wrote defaults after
    // the quarantine on the previous load, so there IS now a valid config.json
    // on disk — no second quarantine should occur).
    invalidateConfigCache();
    getConfig();

    // Still exactly one quarantined file — the loader did not re-rename a
    // pristine or already-quarantined file.
    expect(listQuarantinedFiles()).toHaveLength(1);
    expect(listQuarantinedFiles()[0]).toBe(firstBatch[0]);
  });

  test("quarantine filenames are filesystem-safe (no colons)", () => {
    writeFileSync(CONFIG_PATH, "not-valid-json");
    getConfig();

    const quarantined = listQuarantinedFiles();
    expect(quarantined).toHaveLength(1);
    // ISO-8601 colons must have been replaced — filenames with `:` are
    // invalid on Windows and awkward on macOS Finder.
    expect(quarantined[0]).not.toContain(":");
    // Should match the documented shape: config.json.corrupt-<ISO>.json
    expect(quarantined[0]).toMatch(
      /^config\.json\.corrupt-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z\.json$/,
    );
  });

  // ---------------------------------------------------------------------------
  // Shape-mismatch quarantine — same JSON.parse caveat as `loadRawConfig`.
  // Without an `isPlainObject` check, downstream code (e.g. the cloud-Gemini
  // `setNestedValue` block in `getConfig`) would TypeError on `null` or
  // primitive `fileConfig`, and only the broad try/catch around the migration
  // saved startup. Treating the wrong-shape case as a parse error here moves
  // the boundary check to the loader so callers don't have to defend.
  // ---------------------------------------------------------------------------

  test.each([
    ["null at the top level", "null"],
    ["a JSON number", "42"],
    ["a JSON string", '"hello"'],
    ["a JSON boolean", "true"],
    ["a JSON array", '["provider", "anthropic"]'],
  ])(
    "quarantines when config.json contains %s and returns defaults",
    (_label, jsonText) => {
      writeFileSync(CONFIG_PATH, jsonText);

      // Must not throw — daemon startup contract.
      const config = getConfig();

      // Defaults loaded — config is populated through the Zod schema.
      expect(config).toBeDefined();
      expect(config.memory).toBeDefined();

      const quarantined = listQuarantinedFiles();
      expect(quarantined).toHaveLength(1);
      // Original wrong-shape content preserved for debugging.
      expect(readFileSync(join(WORKSPACE_DIR, quarantined[0]), "utf-8")).toBe(
        jsonText,
      );
    },
  );
});

describe("loadRawConfig corrupt-file recovery", () => {
  beforeEach(() => {
    resetWorkspaceConfigLoaderCorrupt();
    invalidateConfigCache();
  });

  afterEach(() => {
    invalidateConfigCache();
  });

  test("returns {} and quarantines corrupt file instead of throwing", () => {
    writeFileSync(CONFIG_PATH, "this is not json at all");

    // Must not throw — the /v1/config handler depends on this.
    const raw = loadRawConfig();

    expect(raw).toEqual({});
    expect(listQuarantinedFiles()).toHaveLength(1);
  });

  test("a save that crashes mid-write leaves the previous config intact", () => {
    const previous = JSON.stringify({ foo: "bar" });
    writeFileSync(CONFIG_PATH, previous);

    // A directory parked at the atomic write's temp path makes the write
    // fail deterministically — the real filesystem, no mocks.
    const tempPath = `${CONFIG_PATH}.tmp.${process.pid}`;
    mkdirSync(tempPath);
    try {
      expect(() => saveRawConfig({ foo: "baz" })).toThrow();
      expect(readFileSync(CONFIG_PATH, "utf-8")).toBe(previous);
    } finally {
      rmSync(tempPath, { recursive: true, force: true });
    }
    expect(existsSync(tempPath)).toBe(false);
  });

  test("returns parsed object when config is valid", () => {
    writeFileSync(
      CONFIG_PATH,
      JSON.stringify({ foo: "bar", nested: { k: 1 } }),
    );

    const raw = loadRawConfig();
    expect(raw).toEqual({ foo: "bar", nested: { k: 1 } });
    expect(listQuarantinedFiles()).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // Shape-mismatch quarantine — JSON.parse can succeed on `null`, primitives,
  // and arrays, all of which violate the function's `Record<string, unknown>`
  // return-type contract. These cases must be quarantined the same way as a
  // syntax error so callers (e.g. /v1/config handlers) can iterate the result
  // safely without runtime shape checks.
  // ---------------------------------------------------------------------------

  test.each([
    ["null at the top level", "null"],
    ["a JSON number", "42"],
    ["a JSON string", '"hello"'],
    ["a JSON boolean", "true"],
    ["a JSON array", '["provider", "anthropic"]'],
  ])(
    "quarantines when config.json contains %s and returns {}",
    (_label, jsonText) => {
      writeFileSync(CONFIG_PATH, jsonText);

      // Must not throw — same contract as the syntax-error path.
      const raw = loadRawConfig();

      expect(raw).toEqual({});
      const quarantined = listQuarantinedFiles();
      expect(quarantined).toHaveLength(1);
      // Original wrong-shape content is preserved for debugging.
      expect(readFileSync(join(WORKSPACE_DIR, quarantined[0]), "utf-8")).toBe(
        jsonText,
      );
    },
  );
});

/**
 * When getConfig()/loadRawConfig() quarantines a corrupt config.json, it
 * writes a small JSON sentinel to <workspace>/data/config-quarantine-notice.json
 * recording the event. The per-turn `config-quarantine-notice` injector reads
 * that sentinel and surfaces the reset to the agent — it's agent-visible
 * context, not a push notification.
 *
 * The sentinel is overwritten on each quarantine (idempotent per event) and
 * resolves from a workspace-derived path so it is safe to write during the
 * very early config load, before the SQLite DB or getConfig().dataDir exist.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NOTICE_PATH = getConfigQuarantineNoticePath();

function resetWorkspaceConfigLoaderQuarantineNotice(): void {
  for (const name of readdirSync(WORKSPACE_DIR)) {
    rmSync(join(WORKSPACE_DIR, name), { recursive: true, force: true });
  }
  ensureTestDir();
}

function readNotice(): {
  quarantinedAt: string;
  quarantinePath: string;
  originalPath: string;
} {
  return JSON.parse(readFileSync(NOTICE_PATH, "utf-8"));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("config-quarantine notice sentinel", () => {
  beforeEach(() => {
    resetWorkspaceConfigLoaderQuarantineNotice();
    invalidateConfigCache();
  });

  afterEach(() => {
    invalidateConfigCache();
  });

  test("writes a sentinel recording the quarantine when config.json is corrupt", () => {
    writeFileSync(CONFIG_PATH, '{"provider": "anthropic", "mo');

    getConfig();

    const [quarantinedName] = listQuarantinedFiles();
    expect(quarantinedName).toBeDefined();
    const quarantinedPath = join(WORKSPACE_DIR, quarantinedName);

    expect(existsSync(NOTICE_PATH)).toBe(true);
    const notice = readNotice();
    expect(notice.quarantinePath).toBe(quarantinedPath);
    expect(notice.originalPath).toBe(CONFIG_PATH);
    // quarantinedAt is a parseable ISO timestamp.
    expect(Number.isNaN(Date.parse(notice.quarantinedAt))).toBe(false);
  });

  test("a second quarantine overwrites the sentinel with the latest event", () => {
    // First corruption round.
    writeFileSync(CONFIG_PATH, '{"partial": ');
    getConfig();
    invalidateConfigCache();

    const firstNotice = readNotice();
    expect(listQuarantinedFiles()).toHaveLength(1);

    // Loader wrote a fresh default config.json after quarantine; corrupt it
    // again. Spin briefly so the second quarantine gets a distinct
    // millisecond-precision filename (and a later timestamp).
    const untilDifferentMs = Date.now() + 5;
    while (Date.now() < untilDifferentMs) {
      /* spin */
    }
    writeFileSync(CONFIG_PATH, "still not json");
    getConfig();

    const quarantined = listQuarantinedFiles().sort();
    expect(quarantined).toHaveLength(2);

    // Single sentinel, pointing at the most recent quarantine.
    const secondNotice = readNotice();
    expect(secondNotice.quarantinePath).not.toBe(firstNotice.quarantinePath);
    expect(secondNotice.quarantinePath).toBe(
      join(WORKSPACE_DIR, quarantined[quarantined.length - 1]),
    );
  });

  test("valid config.json does not create a sentinel (regression guard)", () => {
    writeFileSync(
      CONFIG_PATH,
      JSON.stringify({ provider: "anthropic", model: "claude-opus-4-7" }),
    );

    getConfig();

    expect(listQuarantinedFiles()).toHaveLength(0);
    expect(existsSync(NOTICE_PATH)).toBe(false);
  });

  test("sentinel write failure is swallowed (startup never blocks)", () => {
    // Make the notice directory unwritable by replacing it with a file so the
    // write/mkdir path throws. The helper must not propagate the error.
    const noticeDir = join(WORKSPACE_DIR, "data");
    rmSync(noticeDir, { recursive: true, force: true });
    // A regular file where the `data` directory is expected makes mkdir/write
    // fail with ENOTDIR/EEXIST.
    writeFileSync(noticeDir, "not a directory", "utf-8");

    const quarantinePath = join(
      WORKSPACE_DIR,
      "config.json.corrupt-2026-04-20T12-00-00.000Z.json",
    );

    expect(() =>
      _writeQuarantineNotice(CONFIG_PATH, quarantinePath),
    ).not.toThrow();
  });
});

/**
 * When getConfig() parses config.json as valid JSON but schema validation
 * fails so hard that the loader falls back to *full* defaults (via
 * cloneDefaultConfig), it writes a JSON sentinel to
 * <workspace>/data/config-validation-reset-notice.json recording the reset.
 * The per-turn `config-validation-reset-notice` injector surfaces that event to
 * the agent so a setting that silently reverted (e.g. a cloud Outlook/OAuth
 * service mode) becomes explainable — matching LUM-2758.
 *
 * The revealing case: a wrong-type `llm.profiles` fails the first parse so
 * `superRefine` never runs. The loader strips it and re-parses, which unmasks
 * a latent `activeProfile` / call-site reference to a profile that does not
 * exist; the retry fails and the whole config resets to defaults.
 */

const NOTICE_PATHConfigLoaderValidationResetNotice =
  getConfigValidationResetNoticePath();

function resetWorkspaceConfigLoaderValidationResetNotice(): void {
  for (const name of readdirSync(WORKSPACE_DIR)) {
    rmSync(join(WORKSPACE_DIR, name), { recursive: true, force: true });
  }
  ensureTestDir();
}

function readNoticeConfigLoaderValidationResetNotice(): {
  resetAt: string;
  invalidPaths: string[];
} {
  return JSON.parse(
    readFileSync(NOTICE_PATHConfigLoaderValidationResetNotice, "utf-8"),
  );
}

/**
 * A config.json that parses as JSON but forces the salvage ladder: a
 * wrong-type `llm.profiles` fails the first parse (so superRefine never
 * runs), and stripping it unmasks ghost `activeProfile` / call-site refs
 * on the retry.
 */
function writeFullResetConfig(): void {
  writeFileSync(
    CONFIG_PATH,
    JSON.stringify(
      {
        provider: "anthropic",
        model: "claude-opus-4-7",
        llm: {
          profiles: "not-an-object",
          activeProfile: "ghostActive",
          callSites: {
            mainAgent: { profile: "ghostActive" },
          },
        },
      },
      null,
      2,
    ),
  );
}

describe("config-validation-reset notice sentinel", () => {
  beforeEach(() => {
    resetWorkspaceConfigLoaderValidationResetNotice();
    invalidateConfigCache();
  });

  afterEach(() => {
    invalidateConfigCache();
  });

  test("writes a sentinel when validation falls back to full defaults", () => {
    writeFullResetConfig();

    getConfig();

    expect(existsSync(NOTICE_PATHConfigLoaderValidationResetNotice)).toBe(true);
    const notice = readNoticeConfigLoaderValidationResetNotice();
    expect(Number.isNaN(Date.parse(notice.resetAt))).toBe(false);
    // Records both the first-parse type error and the unmasked retry violation.
    expect(notice.invalidPaths).toContain("llm.activeProfile");
    expect(notice.invalidPaths).toContain("llm.profiles");
    // The on-disk config is left intact for recovery — not quarantined/rewritten.
    expect(existsSync(CONFIG_PATH)).toBe(true);
  });

  test("valid config.json does not create a sentinel (regression guard)", () => {
    writeFileSync(
      CONFIG_PATH,
      JSON.stringify({ provider: "anthropic", model: "claude-opus-4-7" }),
    );

    getConfig();

    expect(existsSync(NOTICE_PATHConfigLoaderValidationResetNotice)).toBe(
      false,
    );
  });

  test("writes the sentinel even under suppressed disk writes (config-set path)", () => {
    // `commitConfigWrite` re-parses via getConfig() inside
    // withSuppressedConfigDiskWrites *after* persisting the new config, then
    // caches the fallback against the invalid file signature so later loads
    // short-circuit. If the sentinel isn't written during this suppressed load,
    // the live-session reset the user just caused stays silent until a restart.
    writeFullResetConfig();
    invalidateConfigCache();

    withSuppressedConfigDiskWritesSync(() => getConfig());

    expect(existsSync(NOTICE_PATHConfigLoaderValidationResetNotice)).toBe(true);
    expect(
      readNoticeConfigLoaderValidationResetNotice().invalidPaths,
    ).toContain("llm.activeProfile");
  });

  test("clears the sentinel under suppressed disk writes when the fix lands (config-set path)", () => {
    // First cause a reset so the sentinel exists.
    writeFullResetConfig();
    getConfig();
    expect(existsSync(NOTICE_PATHConfigLoaderValidationResetNotice)).toBe(true);
    invalidateConfigCache();

    // The user fixes the config; the recovery re-parse runs under suppression
    // (commitConfigWrite) and caches the clean config against the new signature.
    // The notice must be cleared here, or short-circuiting loads keep injecting
    // it for up to seven days after recovery.
    writeFileSync(
      CONFIG_PATH,
      JSON.stringify({ provider: "anthropic", model: "claude-opus-4-7" }),
    );
    withSuppressedConfigDiskWritesSync(() => getConfig());

    expect(existsSync(NOTICE_PATHConfigLoaderValidationResetNotice)).toBe(
      false,
    );
  });

  test("unknown call-site keys with a defined profile do not write a sentinel", () => {
    writeFileSync(
      CONFIG_PATH,
      JSON.stringify(
        {
          llm: {
            profiles: {
              "glm-default": {
                provider: "cadet",
                model: "accounts/fireworks/models/glm-5p3",
              },
            },
            activeProfile: "glm-default",
            callSites: {
              mainAgent: { profile: "glm-default" },
              proactiveArtifactDecision: { profile: "glm-default" },
              meetConsentMonitor: { profile: "glm-default" },
            },
          },
        },
        null,
        2,
      ),
    );

    const config = getConfig();

    expect(existsSync(NOTICE_PATHConfigLoaderValidationResetNotice)).toBe(
      false,
    );
    expect(config.llm.activeProfile).toBe("glm-default");
    expect(config.llm.callSites.mainAgent?.profile).toBe("glm-default");
    expect(config.llm.profiles["glm-default"]?.model).toBe(
      "accounts/fireworks/models/glm-5p3",
    );
  });

  test("a later clean load clears a stale reset sentinel", () => {
    // First: force a reset so the sentinel exists.
    writeFullResetConfig();
    getConfig();
    expect(existsSync(NOTICE_PATHConfigLoaderValidationResetNotice)).toBe(true);
    invalidateConfigCache();

    // Then: the user fixes the config (removes the bad entries). The next load
    // validates cleanly, so the notice must be cleared rather than lingering.
    writeFileSync(
      CONFIG_PATH,
      JSON.stringify({ provider: "anthropic", model: "claude-opus-4-7" }),
    );
    getConfig();

    expect(existsSync(NOTICE_PATHConfigLoaderValidationResetNotice)).toBe(
      false,
    );
  });
});

/** Stash and restore IS_CLOUD across each test. */
let originalIsPlatform: string | undefined;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("deployment-context embedding-provider default (via getConfig)", () => {
  beforeEach(() => {
    resetWorkspace();
    invalidateConfigCache();

    originalIsPlatform = process.env.IS_CLOUD;
    delete process.env.IS_CLOUD;
  });

  afterEach(() => {
    invalidateConfigCache();

    if (originalIsPlatform !== undefined) {
      process.env.IS_CLOUD = originalIsPlatform;
    } else {
      delete process.env.IS_CLOUD;
    }
  });

  test("IS_CLOUD=true fills provider=gemini in memory without persisting it", () => {
    writeConfig({});
    process.env.IS_CLOUD = "true";

    const config = getConfig();

    // In-memory effective config reflects the cloud intent.
    expect(config.memory.embeddings.provider).toBe("gemini");
    // geminiModel carries its own schema default — not forced here.
    expect(config.memory.embeddings.geminiModel).toBe("gemini-embedding-2");

    // config.json on disk is NOT mutated: no persisted provider / vectorSize /
    // geminiDimensions under memory. The fill is in-memory only.
    const raw = readConfig();
    const memoryRaw = jsonObjectSchema.parse(raw.memory ?? {});
    const embeddingsRaw = jsonObjectSchema.parse(memoryRaw.embeddings ?? {});
    const qdrantRaw = jsonObjectSchema.parse(memoryRaw.qdrant ?? {});
    expect(embeddingsRaw.provider).toBeUndefined();
    expect(embeddingsRaw.geminiDimensions).toBeUndefined();
    expect(qdrantRaw.vectorSize).toBeUndefined();
  });

  test("first launch (no config.json) persists cloud service modes but not the cloud embedding provider", () => {
    // No config.json on disk: this is the first-launch SEED path that writes a
    // default config so the file exists for users to edit.
    if (existsSync(CONFIG_PATH)) {
      rmSync(CONFIG_PATH, { force: true });
    }
    process.env.IS_CLOUD = "true";

    const config = getConfig();

    // In-memory effective config still reflects the cloud intent.
    expect(config.memory.embeddings.provider).toBe("gemini");

    // The seeded config.json persists the cloud service modes (for
    // discoverability) but OMITS the embedding provider entirely — not even the
    // schema default "auto". Persisting any value would be read back on the next
    // load as an explicit user choice and permanently suppress re-applying the
    // platform "gemini" default.
    const raw = readConfig();
    const memoryRaw = jsonObjectSchema.parse(raw.memory ?? {});
    const embeddingsRaw = jsonObjectSchema.parse(memoryRaw.embeddings ?? {});
    expect(embeddingsRaw.provider).toBeUndefined();

    // Managed service modes ARE persisted on first launch, but web-search is
    // exempt: `provider` is its only axis, and a context-filled `mode` would
    // override BYOK configs on every load. The persisted value is the schema
    // default rather than an injected "managed".
    const servicesRaw = jsonObjectSchema.parse(raw.services ?? {});
    const webSearchRaw = jsonObjectSchema.parse(
      servicesRaw["web-search"] ?? {},
    );
    expect(webSearchRaw.mode).not.toBe("managed");

    // image-generation's managed axis is its provider: the seeded value is
    // the cloud fill "cadet", never an injected managed mode.
    const imageGenRaw = jsonObjectSchema.parse(
      servicesRaw["image-generation"] ?? {},
    );
    expect(imageGenRaw.provider).toBe("cadet");
    expect(imageGenRaw.mode).not.toBe("managed");

    // Regression guard: on the NEXT load (config.json now exists with the
    // provider leaf absent), the cloud default re-applies in memory rather
    // than being lost to a persisted "auto" read back as an explicit choice.
    invalidateConfigCache();
    expect(getConfig().memory.embeddings.provider).toBe("gemini");
  });

  test("IS_CLOUD='1' also fills provider=gemini in memory", () => {
    writeConfig({});
    process.env.IS_CLOUD = "1";

    const config = getConfig();

    expect(config.memory.embeddings.provider).toBe("gemini");
  });

  test("explicit provider on disk wins over the cloud default", () => {
    writeConfig({
      memory: { embeddings: { provider: "local" } },
    });
    process.env.IS_CLOUD = "true";

    const config = getConfig();

    expect(config.memory.embeddings.provider).toBe("local");
    expect(config.memory.qdrant.vectorSize).toBe(384);

    // On-disk value is preserved exactly; the cloud default does not bleed in.
    const raw = readConfig();
    const memoryRaw = jsonObjectSchema.parse(raw.memory);
    const embeddingsRaw = jsonObjectSchema.parse(memoryRaw.embeddings);
    expect(embeddingsRaw.provider).toBe("local");
  });

  test("provider stays auto when IS_CLOUD is unset", () => {
    writeConfig({});
    delete process.env.IS_CLOUD;

    const config = getConfig();

    expect(config.memory.embeddings.provider).toBe("auto");
    expect(config.memory.qdrant.vectorSize).toBe(384);
  });

  test("first launch persists nothing under memory.v3, not even `live`", () => {
    if (existsSync(CONFIG_PATH)) {
      rmSync(CONFIG_PATH, { force: true });
    }
    delete process.env.IS_CLOUD;

    const config = getConfig();

    // In-memory effective config still carries the full tuning (schema defaults).
    expect(config.memory.v3.gate.denseThreshold).toBe(0.66);
    expect(config.memory.v3.needleK).toBe(100);

    // Nothing under memory.v3 is frozen to disk. Tuning knobs stay absent so a
    // shipped schema-default change reaches this assistant on its next load
    // (mirrors the embedding-provider strip above), and `live` stays absent so
    // migration 105 can record the initial choice: 105 bails on any value
    // already present, and this seed runs before workspace migrations.
    const raw = readConfig();
    const v3Raw = jsonObjectSchema.parse(
      jsonObjectSchema.parse(raw.memory).v3 ?? {},
    );
    expect(Object.keys(v3Raw)).toEqual([]);
    expect(v3Raw.gate).toBeUndefined();
    expect(v3Raw.needleK).toBeUndefined();
  });

  test("migration 105 turns v3 on for a workspace this seed just created", () => {
    if (existsSync(CONFIG_PATH)) {
      rmSync(CONFIG_PATH, { force: true });
    }
    delete process.env.IS_CLOUD;

    getConfig();
    enableMemoryV3LiveForNewWorkspacesMigration.run(WORKSPACE_DIR, {
      isNewWorkspace: true,
    });

    const raw = readConfig();
    const v3Raw = jsonObjectSchema.parse(
      jsonObjectSchema.parse(raw.memory).v3 ?? {},
    );
    expect(v3Raw.live).toBe(true);
  });

  describe("quarantine-reseed carries memory.v3.live forward", () => {
    function removeQuarantineFiles(): void {
      for (const name of readdirSync(WORKSPACE_DIR)) {
        if (name.startsWith("config.json.corrupt-")) {
          rmSync(join(WORKSPACE_DIR, name), { force: true });
        }
      }
    }

    function readV3Raw(): Record<string, unknown> {
      const raw = readConfig();
      return jsonObjectSchema.parse(
        jsonObjectSchema.parse(raw.memory).v3 ?? {},
      );
    }

    afterEach(() => {
      removeQuarantineFiles();
    });

    test("a corrupt live-v3 config is quarantined and the reseed keeps live=true", () => {
      // Truncated mid-write JSON from a memory-v3 assistant: unparseable,
      // but the live flag survives in the raw text.
      writeFileSync(
        CONFIG_PATH,
        `{\n  "memory": {\n    "v3": {\n      "live": true\n    }\n  },\n  "llm": {\n    "activeProf`,
      );

      const config = getConfig();

      // The corrupt file was quarantined and the reseeded config carries the
      // tier forward, both in-memory (this boot runs v3) and on disk
      // (migration 105 is checkpointed on existing workspaces and never
      // re-runs, so the persisted value is the only durable record).
      expect(config.memory.v3.live).toBe(true);
      expect(readV3Raw()).toEqual({ live: true });
    });

    test("a corrupt config without live=true reseeds with the leaf absent", () => {
      writeFileSync(
        CONFIG_PATH,
        `{\n  "memory": {\n    "v3": {\n      "live": false\n    }\n  },\n  "llm": {\n    "activeProf`,
      );

      const config = getConfig();

      // Never carry `false` forward: an absent leaf is the only way to keep
      // "no decision recorded" representable for migration 105.
      expect(config.memory.v3.live).toBe(false);
      expect(readV3Raw()).toEqual({});
    });

    test("a deleted config with an earlier live-v3 quarantine still carries live=true", () => {
      if (existsSync(CONFIG_PATH)) {
        rmSync(CONFIG_PATH, { force: true });
      }
      writeFileSync(
        join(
          WORKSPACE_DIR,
          "config.json.corrupt-2026-08-01T10-00-00.000Z.json",
        ),
        JSON.stringify({ memory: { v3: { live: true } } }, null, 2),
      );

      const config = getConfig();

      expect(config.memory.v3.live).toBe(true);
      expect(readV3Raw()).toEqual({ live: true });
    });
  });
});

describe("config recovery", () => {
  let savedCloud: string | undefined;
  beforeEach(() => {
    savedCloud = process.env.IS_CLOUD;
    delete process.env.IS_CLOUD;
    resetWorkspace();
    invalidateConfigCache();
    _resetLastKnownGoodConfigForTests();
  });
  afterEach(() => {
    if (savedCloud === undefined) {
      delete process.env.IS_CLOUD;
    } else {
      process.env.IS_CLOUD = savedCloud;
    }
    rmSync(CONFIG_PATH, { force: true });
    invalidateConfigCache();
    _resetLastKnownGoodConfigForTests();
  });
  /**
   * Base config where the active profile resolves to a DIFFERENT model than the
   * `balanced` profile. This lets each test distinguish the failure modes:
   *   - active profile applied (prune fallback)  -> model "active-model"
   *   - balanced anchor applied (no active set)  -> model "balanced-model"
   */
  function baseLlm(callSites: Record<string, unknown>): unknown {
    return {
      llm: {
        default: { provider: "anthropic", model: "default-model" },
        profiles: {
          balanced: { provider: "anthropic", model: "balanced-model" },
          speedy: { provider: "anthropic", model: "active-model" },
        },
        activeProfile: "speedy",
        callSites,
      },
    };
  }

  describe("config recovery prunes call-site overrides emptied by a strip", () => {
    test("an undefined call-site profile ref falls past the override rung to the active profile", () => {
      // The `.profile` ref is invalid (no such profile), so schema recovery
      // strips it. Before the fix this left `callSites.memoryV3SelectL2 = {}`,
      // which the resolver treats as a present override. The prune keeps the
      // chain honest: the site carries no override, so resolution proceeds down
      // the single-winner chain to the active profile.
      writeConfig(baseLlm({ memoryV3SelectL2: { profile: "ghost-profile" } }));

      const config = getConfig();

      // The emptied call-site entry must be pruned entirely, not left as `{}`.
      expect(config.llm.callSites?.memoryV3SelectL2).toBeUndefined();

      // With no override (rung 2) the chain lands on the active profile
      // ("speedy" -> "active-model"), never on the stripped ghost ref.
      const resolved = resolveCallSiteConfig("memoryV3SelectL2", config.llm);
      expect(resolved.model).toBe("active-model");
    });

    test("a valid sibling call-site override survives while the invalid one is pruned", () => {
      // memoryRouter -> balanced is valid and must be preserved; only the invalid
      // memoryV3SelectL2 entry is pruned. Guards against over-pruning the parent.
      writeConfig(
        baseLlm({
          memoryV3SelectL2: { profile: "missing" },
          memoryRouter: { profile: "balanced" },
        }),
      );

      const config = getConfig();

      expect(config.llm.callSites?.memoryV3SelectL2).toBeUndefined();
      expect(config.llm.callSites?.memoryRouter).toEqual({
        profile: "balanced",
      });
    });

    test("a partial override keeping other fields is not pruned", () => {
      // Stripping the invalid `.profile` leaves a non-empty `{temperature:0.5}`,
      // a legitimate user override the resolver should keep (and which therefore
      // still shadows the shipped default per existing either/or semantics).
      writeConfig(
        baseLlm({ memoryV3SelectL2: { profile: "missing", temperature: 0.5 } }),
      );

      const config = getConfig();

      expect(config.llm.callSites?.memoryV3SelectL2).toEqual({
        temperature: 0.5,
      });
    });
  });

  /**
   * Pins the `deepMergeOverwrite` behaviour that the Action Overrides editor
   * depends on when it builds an `llm.callSites` patch (LUM-2949).
   *
   * A persisted call-site entry may carry tuning the web editor renders no
   * control for (`effort`, `thinking`, `maxTokens`, ...). The editor decides
   * per entry whether to send the picker triple, send `null`, or omit the key
   * entirely, and each of those choices is only correct because of how this
   * merge treats it. Asserting on the patch body alone would not catch a
   * change here, so the contract is pinned where it lives.
   */

  type Raw = Record<string, unknown>;

  function callSites(entries: Raw) {
    return { llm: { callSites: entries } };
  }

  function mergedCallSites(before: Raw, patch: Raw): Raw {
    const raw = callSites(before);
    deepMergeOverwrite(raw, callSites(patch));
    return raw.llm.callSites;
  }

  const TUNED = {
    profile: "latency-optimized",
    effort: "low",
    thinking: { enabled: false },
  };

  describe("llm.callSites patch merge", () => {
    test("an omitted key keeps its persisted value", () => {
      // What the editor sends for an active row: the picker triple only.
      const after = mergedCallSites(
        { voiceFrontDoor: TUNED },
        {
          voiceFrontDoor: { profile: "balanced", provider: null, model: null },
        },
      );
      expect(after.voiceFrontDoor).toEqual({
        profile: "balanced",
        effort: "low",
        thinking: { enabled: false },
      });
    });

    test("a null on an absent key is a no-op, not a write", () => {
      const after = mergedCallSites(
        { voiceFrontDoor: TUNED },
        { heartbeatAgent: null },
      );
      expect(after).toEqual({ voiceFrontDoor: TUNED });
    });

    test("a null deletes the whole entry, tuning included", () => {
      // Why the editor must not send `null` for a row the user left alone:
      // an entry holding only tuning would be erased.
      const after = mergedCallSites(
        { tuningOnly: { effort: "low", thinking: { enabled: false } } },
        { tuningOnly: null },
      );
      expect("tuningOnly" in after).toBe(false);
    });

    test("omitting a tuning-only entry leaves it untouched", () => {
      const before = {
        tuningOnly: { effort: "low", thinking: { enabled: false } },
      };
      const after = mergedCallSites(before, {
        heartbeatAgent: { profile: "balanced", provider: null, model: null },
      });
      expect(after.tuningOnly).toEqual({
        effort: "low",
        thinking: { enabled: false },
      });
    });

    test("an explicit null clears a scalar that is present", () => {
      // The picker triple relies on this to drop a stale provider/model pin.
      const after = mergedCallSites(
        { pinned: { provider: "anthropic", model: "claude-fable-5" } },
        { pinned: { profile: "balanced", provider: null, model: null } },
      );
      expect(after.pinned).toEqual({
        profile: "balanced",
        provider: null,
        model: null,
      });
    });
  });
  /** Write raw bytes to config.json without JSON-stringifying them. */
  function writeRawConfig(contents: string): void {
    writeFileSync(CONFIG_PATH, contents);
  }

  /** A synthetic irreparable-issue set for driving the ladder directly. */
  const IRREPARABLE_ISSUES = [
    { path: [], message: "synthetic irreparable issue" },
  ];

  describe("config recovery ladder for cleanup-resistant invalid config", () => {
    test("keeps the last-known-good config when recovery runs after a good load", () => {
      // A valid load captures the last-known-good snapshot for this process.
      writeConfig({ maxStepsPerSession: 123 });
      expect(getConfig().maxStepsPerSession).toBe(123);

      // Recovery for an irreparable config returns the snapshot — the whole
      // config is NOT reset to schema defaults (which would be 50).
      const recovered = _recoverFromInvalidConfigForTests(
        {},
        IRREPARABLE_ISSUES,
        [""],
      );
      expect(recovered.maxStepsPerSession).toBe(123);
    });

    test("salvages valid sections on first load and defaults only the invalid one", () => {
      // No last-known-good config exists (fresh process). One section is valid
      // and distinctive; another cannot validate on its own.
      const recovered = _recoverFromInvalidConfigForTests(
        { maxStepsPerSession: 123, tools: "not-an-object" },
        IRREPARABLE_ISSUES,
        ["tools"],
      );

      // The valid section survives untouched...
      expect(recovered.maxStepsPerSession).toBe(123);
      // ...while only the invalid section is reset to its schema default.
      expect(recovered.tools.exclude).toEqual([]);
    });

    test("a single invalid leaf key falls back to default for that key only", () => {
      // `maxStepsPerSession` is out of range (max 200) but `tools.exclude` is a
      // valid distinctive value. Per-key cleanup strips only the invalid leaf, so
      // the sibling value is preserved and the recovery ladder is never reached.
      writeConfig({
        maxStepsPerSession: 9999,
        tools: { exclude: ["keep-me"] },
      });

      const config = getConfig();

      expect(config.maxStepsPerSession).toBe(50);
      expect(config.tools.exclude).toEqual(["keep-me"]);
    });

    test("an invalid array element heals in place across a reload — valid siblings and sections survive", () => {
      // A non-string element inside `tools.exclude` is stripped and the array
      // compacted, so the cleaned config re-parses successfully: no recovery
      // rung runs, the valid element survives, and sibling sections keep their
      // values from the file (not from the last-known-good snapshot).
      writeConfig({ maxStepsPerSession: 42 });
      expect(getConfig().maxStepsPerSession).toBe(42);

      writeConfig({
        maxStepsPerSession: 123,
        tools: { exclude: ["valid-tool", 456] },
      });
      invalidateConfigCache();
      const healed = getConfig();

      expect(healed.maxStepsPerSession).toBe(123);
      expect(healed.tools.exclude).toEqual(["valid-tool"]);
    });

    test("invalidateConfigCache does not clear the last-known-good safety net", () => {
      writeConfig({ maxStepsPerSession: 77 });
      expect(getConfig().maxStepsPerSession).toBe(77);

      // A bare cache invalidation must not drop the safety net.
      invalidateConfigCache();

      const recovered = _recoverFromInvalidConfigForTests(
        {},
        IRREPARABLE_ISSUES,
        [""],
      );
      expect(recovered.maxStepsPerSession).toBe(77);
    });

    test("getConfigReadOnly returns schema defaults for a top-level `null` config without throwing", () => {
      // `JSON.parse("null")` is valid JSON, so it reaches validateWithSchema as a
      // non-object top-level value. `getConfig` quarantines non-object files
      // before validation, so `getConfigReadOnly` (which validates the parsed
      // value directly) is the path that exercises the recovery ladder's
      // non-object guard. It must degrade to schema defaults, not throw on
      // `Object.entries(null)`.
      writeRawConfig("null");

      const config = getConfigReadOnly();

      expect(config.maxStepsPerSession).toBe(50);
      expect(config.tools.exclude).toEqual([]);
    });

    test("getConfigReadOnly returns schema defaults for a top-level array config without throwing", () => {
      writeRawConfig("[]");

      const config = getConfigReadOnly();

      expect(config.maxStepsPerSession).toBe(50);
      expect(config.tools.exclude).toEqual([]);
    });

    test("recovery on a cloud daemon returns the context-filled effective config", () => {
      process.env.IS_CLOUD = "true";

      // First load with no config.json seeds the file and fills the
      // deployment-context cloud OAuth service modes in memory; the
      // last-known-good snapshot is refreshed AFTER that fill.
      const seeded = getConfig();
      expect(seeded.services["outlook-oauth"].mode).toBe("managed");

      // Recovery keeps the last-known-good EFFECTIVE config, so the cloud mode
      // survives rather than reverting to the schema default ("your-own").
      const recovered = _recoverFromInvalidConfigForTests(
        {},
        IRREPARABLE_ISSUES,
        [""],
      );
      expect(recovered.services["outlook-oauth"].mode).toBe("managed");
    });
  });
  describe("config recovery compacts arrays after stripping invalid elements", () => {
    test("one invalid array element is dropped and the valid elements survive", () => {
      // `tools.exclude` is z.array(z.string()); the numeric element is invalid.
      // Stripping it leaves a sparse hole, which re-parse reads as `undefined`
      // and rejects unless the array is compacted first.
      writeConfig({
        tools: { exclude: ["tool-a", 123, "tool-b"] },
        maxStepsPerSession: 77,
      });

      const config = getConfig();

      expect(config.tools.exclude).toEqual(["tool-a", "tool-b"]);
      // The rest of the config survives — cleanup succeeded, so recovery never
      // reaches the drop-everything fallbacks.
      expect(config.maxStepsPerSession).toBe(77);
    });

    test("multiple invalid elements in one array are all dropped", () => {
      writeConfig({
        tools: { exclude: [1, "tool-a", 2, "tool-b", 3] },
      });

      const config = getConfig();

      expect(config.tools.exclude).toEqual(["tool-a", "tool-b"]);
    });

    test("an array emptied by stripping all invalid elements reverts to its schema default", () => {
      // `tools.exclude` defaults to `[]`, so a fully-invalid array reverting to
      // the default still resolves to `[]` — but it must not parse-fail, and the
      // rest of the config must survive.
      writeConfig({
        tools: { exclude: [1, 2] },
        maxStepsPerSession: 66,
      });

      const config = getConfig();

      expect(config.tools.exclude).toEqual([]);
      expect(config.maxStepsPerSession).toBe(66);
    });

    test("emptied-by-compaction array reverts to a non-empty schema default (skills.allowBundled)", () => {
      // `skills.allowBundled` defaults to `null`, where `null` means "load all
      // bundled skills" and `[]` means "load none". Stripping the sole invalid
      // element must NOT leave an explicit `[]` that overrides the default —
      // it must fall back to the schema default `null`.
      writeConfig({
        skills: { allowBundled: [123] },
        maxStepsPerSession: 66,
      });

      const config = getConfig();

      expect(config.skills.allowBundled).toBeNull();
      expect(config.maxStepsPerSession).toBe(66);
    });

    test("emptied-by-compaction array reverts to a non-empty schema default (skills.allowBundled)", () => {
      // `skills.allowBundled` defaults to `null` (load all bundled skills); an
      // explicit `[]` would exclude ALL bundled skills. Stripping every invalid
      // element must revert to the default, not silently disable all skills.
      writeConfig({
        skills: { allowBundled: [1, 2] },
        maxStepsPerSession: 66,
      });

      const config = getConfig();

      expect(config.skills.allowBundled).toBeNull();
      expect(config.maxStepsPerSession).toBe(66);
    });

    test("an explicitly-empty array on disk is preserved as the user's choice", () => {
      // `skills.allowBundled: []` has no invalid elements to strip, so it is
      // never touched by compaction. An unrelated invalid field forces the
      // cleanup path to run over the whole tree; the empty array must survive
      // as the user's explicit "load no bundled skills" choice.
      writeConfig({
        skills: { allowBundled: [] },
        maxStepsPerSession: "not-a-number",
      });

      const config = getConfig();

      expect(config.skills.allowBundled).toEqual([]);
    });
  });
});
