import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { assertNotLiveDb } from "./__tests__/assert-not-live-db.js";
import { jsonObjectSchema } from "./__tests__/helpers/json-object-schema.js";
import { migratedLlmSchema } from "./__tests__/helpers/migration-llm-schema.js";
import { repairRetiredFireworksModelIdsMigration } from "./workspace/migrations/160-repair-retired-fireworks-model-ids.js";
import { WORKSPACE_MIGRATIONS } from "./workspace/migrations/registry.js";

const STALE = "accounts/fireworks/models/deepseek-v4-flash-0731";
const REPLACEMENT = "accounts/fireworks/models/deepseek-v4p1-flash";

let workspaceDir: string;

function freshWorkspace(): void {
  workspaceDir = join(
    tmpdir(),
    `cadet-migration-160-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(workspaceDir, { recursive: true });
}

function writeConfig(data: Record<string, unknown>): void {
  writeFileSync(
    join(workspaceDir, "config.json"),
    JSON.stringify(data, null, 2) + "\n",
  );
}

function readConfig(): Record<string, unknown> {
  return jsonObjectSchema.parse(
    JSON.parse(readFileSync(join(workspaceDir, "config.json"), "utf-8")),
  );
}

function seedRows(rows: Array<{ name: string; provider: string }>): void {
  mkdirSync(join(workspaceDir, "data", "db"), { recursive: true });
  const db = new Database(join(workspaceDir, "data", "db", "assistant.db"));
  db.run(`CREATE TABLE IF NOT EXISTS provider_connections (
    name TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  for (const row of rows) {
    db.query(
      `INSERT INTO provider_connections (name, provider, auth, created_at, updated_at) VALUES (?, ?, '{"type":"api_key"}', 1, 1)`,
    ).run(row.name, row.provider);
  }
  db.close();
}

beforeEach(() => {
  freshWorkspace();
});

afterEach(() => {
  if (existsSync(workspaceDir)) {
    assertNotLiveDb(workspaceDir);
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

describe("160-repair-retired-fireworks-model-ids migration", () => {
  test("has correct migration id and is registered", () => {
    expect(repairRetiredFireworksModelIdsMigration.id).toBe(
      "160-repair-retired-fireworks-model-ids",
    );
    expect(WORKSPACE_MIGRATIONS.map((m) => m.id)).toContain(
      "160-repair-retired-fireworks-model-ids",
    );
  });

  test("repairs the stale ID in default, call sites, and profiles", () => {
    writeConfig({
      llm: {
        default: { provider: "fireworks", model: STALE },
        callSites: {
          recall: { model: STALE, maxTokens: 4096 },
          heartbeat: { model: `${STALE}-tuned` },
          malformed: STALE,
        },
        profiles: {
          "cost-optimized": { provider: "cadet", model: STALE },
          legacy: { model: STALE },
        },
      },
    });

    repairRetiredFireworksModelIdsMigration.run(workspaceDir);

    const llm = migratedLlmSchema.parse(readConfig().llm);
    expect(llm.default?.model).toBe(REPLACEMENT);
    expect(jsonObjectSchema.parse(llm.callSites?.recall).model).toBe(
      REPLACEMENT,
    );
    expect(jsonObjectSchema.parse(llm.callSites?.recall).maxTokens).toBe(4096);
    // Non-exact matches and malformed leaves are untouched.
    expect(jsonObjectSchema.parse(llm.callSites?.heartbeat).model).toBe(
      `${STALE}-tuned`,
    );
    expect(llm.callSites?.malformed).toBe(STALE);
    // Cloud profiles stamped provider "cadet" carry Fireworks model IDs.
    expect(llm.profiles?.["cost-optimized"].model).toBe(REPLACEMENT);
    expect(llm.profiles?.legacy.model).toBe(REPLACEMENT);
  });

  test.each([
    [
      "accounts/fireworks/models/deepseek-v4-pro-0813",
      "accounts/fireworks/models/deepseek-v4p1-flash",
    ],
    [
      "accounts/fireworks/models/kimi-k2p6",
      "accounts/fireworks/models/kimi-k3",
    ],
  ])("repairs %s to %s", (stale, replacement) => {
    writeConfig({
      llm: {
        default: { provider: "fireworks", model: stale },
        profiles: {
          managed: { provider: "cadet", model: stale },
          other: { provider: "openai-compatible", model: stale },
        },
      },
    });

    repairRetiredFireworksModelIdsMigration.run(workspaceDir);

    const llm = migratedLlmSchema.parse(readConfig().llm);
    const profiles = llm.profiles;
    expect(llm.default?.model).toBe(replacement);
    expect(profiles?.managed.model).toBe(replacement);
    expect(profiles?.other.model).toBe(stale);
  });

  test("repairs entry-bound fragments whose row kind is fireworks or cadet", () => {
    seedRows([
      { name: "my-fireworks", provider: "fireworks" },
      { name: "managed-alt", provider: "cadet" },
    ]);
    writeConfig({
      llm: {
        profiles: {
          bound: { provider: "my-fireworks", model: STALE },
          managed: { provider: "managed-alt", model: STALE },
        },
      },
    });

    repairRetiredFireworksModelIdsMigration.run(workspaceDir);

    const llm = migratedLlmSchema.parse(readConfig().llm);
    expect(llm.profiles?.bound.model).toBe(REPLACEMENT);
    expect(llm.profiles?.managed.model).toBe(REPLACEMENT);
  });

  test("leaves fragments with an explicit other provider untouched", () => {
    seedRows([{ name: "byo-compat", provider: "openai-compatible" }]);
    writeConfig({
      llm: {
        default: { provider: "openai-compatible", model: STALE },
        profiles: {
          byo: { provider: "openai-compatible", model: STALE },
          // Entry-bound profile whose row kind is not repairable.
          compatBound: { provider: "byo-compat", model: STALE },
          // Entry name with no row: dangling, so nothing proves it is a
          // fireworks-kind route.
          dangling: { provider: "ghost", model: STALE },
        },
      },
    });

    repairRetiredFireworksModelIdsMigration.run(workspaceDir);

    const llm = migratedLlmSchema.parse(readConfig().llm);
    expect(llm.default?.model).toBe(STALE);
    expect(llm.profiles?.byo.model).toBe(STALE);
    expect(llm.profiles?.compatBound.model).toBe(STALE);
    expect(llm.profiles?.dangling.model).toBe(STALE);
  });

  test("leaves entry-name providers untouched when no DB file exists", () => {
    writeConfig({
      llm: {
        profiles: { bound: { provider: "my-fireworks", model: STALE } },
      },
    });

    repairRetiredFireworksModelIdsMigration.run(workspaceDir);

    const llm = migratedLlmSchema.parse(readConfig().llm);
    expect(llm.profiles?.bound.model).toBe(STALE);
  });

  test("throws when an entry-name provider needs rows and the DB is unreadable", () => {
    // A DB file without the provider_connections table is unqueryable, so
    // the run must fail (and retry later) instead of skipping the profile.
    mkdirSync(join(workspaceDir, "data", "db"), { recursive: true });
    writeFileSync(join(workspaceDir, "data", "db", "assistant.db"), "");
    writeConfig({
      llm: {
        profiles: { bound: { provider: "my-fireworks", model: STALE } },
      },
    });

    expect(() =>
      repairRetiredFireworksModelIdsMigration.run(workspaceDir),
    ).toThrow();
    const llm = migratedLlmSchema.parse(readConfig().llm);
    expect(llm.profiles?.bound.model).toBe(STALE);

    // Vendor and absent providers never need the rows, so the same broken
    // DB does not block their repair.
    writeConfig({
      llm: {
        default: { provider: "fireworks", model: STALE },
        profiles: { legacy: { model: STALE } },
      },
    });
    repairRetiredFireworksModelIdsMigration.run(workspaceDir);
    const repaired = migratedLlmSchema.parse(readConfig().llm);
    expect(repaired.default?.model).toBe(REPLACEMENT);
    expect(repaired.profiles?.legacy.model).toBe(REPLACEMENT);
  });

  test("is idempotent and a no-op without the stale ID", () => {
    writeConfig({
      llm: {
        default: { provider: "fireworks", model: STALE },
        profiles: { fine: { provider: "fireworks", model: REPLACEMENT } },
      },
    });

    repairRetiredFireworksModelIdsMigration.run(workspaceDir);
    const first = readConfig();
    repairRetiredFireworksModelIdsMigration.run(workspaceDir);
    expect(readConfig()).toEqual(first);

    const llm = migratedLlmSchema.parse(first.llm);
    expect(llm.default?.model).toBe(REPLACEMENT);
    expect(llm.profiles?.fine.model).toBe(REPLACEMENT);
  });

  test("handles missing config, missing llm block, and invalid JSON", () => {
    // No config.json at all.
    expect(() =>
      repairRetiredFireworksModelIdsMigration.run(workspaceDir),
    ).not.toThrow();

    writeConfig({ theme: "dark" });
    repairRetiredFireworksModelIdsMigration.run(workspaceDir);
    expect(readConfig()).toEqual({ theme: "dark" });

    writeFileSync(join(workspaceDir, "config.json"), "{not json");
    expect(() =>
      repairRetiredFireworksModelIdsMigration.run(workspaceDir),
    ).not.toThrow();
  });
});
