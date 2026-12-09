/**
 * Tests the two layers protecting managed inference profiles:
 *
 * - Route-level managed guards: cloud profiles can't be deleted via PATCH
 *   and the PUT profile route accepts only a pure status re-enable body for
 *   them.
 * - The commitConfigWrite invariant guard: every cloud profile name
 *   ("quality-optimized", "balanced", "cost-optimized", "jev-managed") is fully
 *   read-only across PATCH/SET/PUT while its on-disk entry is
 *   managed-source — the only writable transition is re-enabling a disabled
 *   profile. A user-owned (`source: "user"`) entry sharing a cloud name is
 *   not locked.
 *
 * Plus the wire-only profile keys (`invariant`, `supportsVision`) stamped on
 * config reads: PATCH/SET strip them so a GET → write round-trip succeeds.
 */
import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";

// The config routes under test read and write the workspace config.json via
// the real loader (`loadRawConfig`/`saveRawConfig`). Tests seed the raw file
// directly (the fixtures are raw-file shapes, not schema-parsed configs, so
// the whole file is replaced rather than composed via `setConfig`) and detect
// commits by comparing the on-disk text against the seeded snapshot —
// `saveRawConfig` pretty-prints, so any commit (even a content no-op) changes
// the text.
let defaultRawConfig: ReturnType<typeof makeDefaultRawConfig>;
let seededRawText = "";
let mtimeSeq = 0;
// Counter so tests can assert whether `commitConfigWrite` ran its post-write
// side effects: rejected writes must leave it at 0, allowed writes bump it
// exactly once.
let initializeProvidersCalls = 0;

function configJsonPath(): string {
  return join(process.env.CADET_WORKSPACE_DIR!, "config.json");
}

/**
 * Write `raw` to the workspace config.json as the seeded pre-test state.
 * Also called after in-place mutations of the default fixture to flush them to disk.
 */
function seedRawConfig(raw: Record<string, unknown>): void {
  seededRawText = JSON.stringify(raw);
  writeFileSync(configJsonPath(), seededRawText);
  // Distinct mtime per write so the loader's file-signature cache can never
  // read two consecutive seeds as identical.
  mtimeSeq += 1;
  const stamp = new Date(Date.now() + mtimeSeq);
  utimesSync(configJsonPath(), stamp, stamp);
}

/** The raw config a route commit persisted, or null when nothing was saved. */
function committedRaw(): Record<string, unknown> | null {
  const text = readFileSync(configJsonPath(), "utf8");
  if (text === seededRawText) {
    return null;
  }
  return jsonObjectSchema.parse(JSON.parse(text));
}

function makeDefaultRawConfig(): {
  llm: { profiles: Record<string, Record<string, unknown>> };
} {
  return {
    llm: {
      profiles: {
        "quality-optimized": {
          provider: "cadet",
          model: "claude-sonnet-4-6",
        },
        balanced: {
          provider: "cadet",
          model: "claude-sonnet-4-6",
        },
        "cost-optimized": {
          provider: "cadet",
          model: "claude-sonnet-4-6",
        },
        "my-custom": { provider: "openai", model: "gpt-4o" },
      },
    },
  };
}

const realRegistry = { ...(await import("../../providers/registry.js")) };
const realEmbeddingBackend = {
  ...(await import("../../persistence/embeddings/embedding-backend.js")),
};
const realConnections = {
  ...(await import("../../providers/inference/connections.js")),
};
let cloudProfileGuardSuiteActive = false;

beforeAll(() => {
  cloudProfileGuardSuiteActive = true;
});

afterAll(() => {
  cloudProfileGuardSuiteActive = false;
});

mock.module("../../providers/registry.js", () => ({
  ...realRegistry,
  initializeProviders: async () => {
    if (!cloudProfileGuardSuiteActive) {
      return realRegistry.initializeProviders();
    }
    initializeProvidersCalls += 1;
  },
}));

mock.module("../../persistence/embeddings/embedding-backend.js", () => ({
  ...realEmbeddingBackend,
  clearEmbeddingBackendCache: (
    ...args: Parameters<typeof realEmbeddingBackend.clearEmbeddingBackendCache>
  ) =>
    cloudProfileGuardSuiteActive
      ? undefined
      : realEmbeddingBackend.clearEmbeddingBackendCache(...args),
}));

// The replace-profile handler auto-derives `provider_connection` from the
// first active connection matching the requested provider when the body
// omits it. That path queries the `provider_connections` table, which the
// test doesn't migrate — stub it out so the guard logic stays the focus.
mock.module("../../providers/inference/connections.js", () => ({
  ...realConnections,
  listConnections: (
    ...args: Parameters<typeof realConnections.listConnections>
  ) =>
    cloudProfileGuardSuiteActive
      ? []
      : realConnections.listConnections(...args),
  createConnection: (
    ...args: Parameters<typeof realConnections.createConnection>
  ) =>
    cloudProfileGuardSuiteActive
      ? ({ ok: false, error: { code: "already_exists" } } satisfies Awaited<
          ReturnType<typeof realConnections.createConnection>
        >)
      : realConnections.createConnection(...args),
  getConnection: (...args: Parameters<typeof realConnections.getConnection>) =>
    cloudProfileGuardSuiteActive
      ? null
      : realConnections.getConnection(...args),
  CADET_CLOUD_CONNECTION_NAME: "cadet",
}));

import { ROUTES } from "./conversation-query-routes.js";
import { BadRequestError } from "./errors.js";

const replaceRoute = ROUTES.find(
  (r) => r.operationId === "config_llm_profiles_replace",
)!;

const patchRoute = ROUTES.find((r) => r.operationId === "config_patch")!;

const setRoute = ROUTES.find((r) => r.operationId === "config_set")!;

beforeEach(() => {
  defaultRawConfig = makeDefaultRawConfig();
  seedRawConfig(defaultRawConfig);
  initializeProvidersCalls = 0;
});

function expectNothingCommitted(): void {
  expect(committedRaw()).toBeNull();
  expect(initializeProvidersCalls).toBe(0);
}

function expectOneCommitCycle(): void {
  expect(committedRaw()).not.toBeNull();
  expect(initializeProvidersCalls).toBe(1);
}

function savedLlm() {
  return jsonObjectSchema.parse(jsonObjectSchema.parse(committedRaw()).llm);
}

function savedProfiles(): Record<string, unknown> {
  const llm = savedLlm();
  return jsonObjectSchema.parse(llm.profiles);
}

function savedProfile(name: string): Record<string, unknown> {
  return jsonObjectSchema.parse(savedProfiles()[name]);
}

describe("partial default-provider config", () => {
  for (const provider of ["cadet", "chatgpt"]) {
    test(`timezone PATCH accepts a model-less ${provider} default`, async () => {
      seedRawConfig({ llm: { default: { provider } } });
      await patchRoute.handler({
        body: { ui: { userTimezone: "America/New_York" } },
      });
      const saved = z
        .looseObject({
          ui: z.looseObject({ userTimezone: z.string() }),
          llm: z.looseObject({
            default: z.looseObject({
              provider: z.string(),
              model: z.string().optional(),
            }),
          }),
        })
        .parse(committedRaw());
      expect(saved.ui.userTimezone).toBe("America/New_York");
      expect(saved.llm.default).toEqual({ provider });
      expectOneCommitCycle();
    });
    test(`PATCH can select ${provider} as default without a model`, async () => {
      seedRawConfig({});
      await patchRoute.handler({ body: { llm: { default: { provider } } } });
      expect(
        z
          .looseObject({
            llm: z.looseObject({
              default: z.looseObject({ provider: z.string() }),
            }),
          })
          .parse(committedRaw()).llm.default,
      ).toEqual({ provider });
    });
  }
  test("Zod rejects a default model with the wrong type", async () => {
    await expect(
      patchRoute.handler({
        body: {
          llm: { default: { provider: "cadet", model: 42 } },
        },
      }),
    ).rejects.toThrow(/model|expected string/i);
    expectNothingCommitted();
  });
});

// ---------------------------------------------------------------------------
// PUT /v1/config/llm/profiles/:name — replace inference profile
// ---------------------------------------------------------------------------

describe("PUT /v1/config/llm/profiles/:name — cloud profile guard", () => {
  test("rejects provider/model edits to quality-optimized", async () => {
    await expect(
      replaceRoute.handler({
        pathParams: { name: "quality-optimized" },
        body: { provider: "openai", model: "gpt-4o" },
      }),
    ).rejects.toThrow(
      'Cannot edit cloud profile "quality-optimized" fields [provider, model]. ' +
        "Cloud profiles are read-only (a disabled profile can be re-enabled); " +
        "duplicate to a custom profile to customize.",
    );
  });

  test("rejects edits to balanced", async () => {
    await expect(
      replaceRoute.handler({
        pathParams: { name: "balanced" },
        body: { provider: "openai", model: "gpt-4o" },
      }),
    ).rejects.toThrow(BadRequestError);
  });

  test("rejects edits to cost-optimized", async () => {
    await expect(
      replaceRoute.handler({
        pathParams: { name: "cost-optimized" },
        body: { provider: "openai", model: "gpt-4o" },
      }),
    ).rejects.toThrow(BadRequestError);
  });

  test("allows edits to custom-balanced (user-owned)", async () => {
    const result = await replaceRoute.handler({
      pathParams: { name: "custom-balanced" },
      body: { provider: "openai", model: "gpt-4o" },
    });
    expect(result).toEqual({ ok: true });
    expect(committedRaw()).not.toBeNull();
  });

  test("allows edits to a user-defined profile", async () => {
    const result = await replaceRoute.handler({
      pathParams: { name: "my-custom" },
      body: { provider: "openai", model: "gpt-4o" },
    });
    expect(result).toEqual({ ok: true });
    expect(committedRaw()).not.toBeNull();
  });

  test("accepts routing identities on the replace path without deriving a connection", async () => {
    const result = await replaceRoute.handler({
      pathParams: { name: "my-custom" },
      body: { provider: "cadet", model: "claude-opus-4-8" },
    });
    expect(result).toEqual({ ok: true });
    expect(savedProfile("my-custom")).toMatchObject({
      provider: "cadet",
      model: "claude-opus-4-8",
    });
    expect(savedProfile("my-custom")?.provider_connection).toBeUndefined();
  });

  test("Zod rejects invalid fields in a replacement profile", async () => {
    await expect(
      replaceRoute.handler({
        pathParams: { name: "my-custom" },
        body: { provider: "cadet", model: "claude-opus-4-8", maxTokens: 0 },
      }),
    ).rejects.toThrow(/expected number to be >0/);
    expect(committedRaw()).toBeNull();
  });

  test("rejects a routing identity in a raw call-site fragment without a model", async () => {
    await expect(
      patchRoute.handler({
        body: { llm: { callSites: { mainAgent: { provider: "chatgpt" } } } },
      }),
    ).rejects.toThrow(/requires an explicit model/);
    expect(committedRaw()).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Null-as-clear sentinel: clients send `{ label: null }` or
  // `{ status: null }` to clear a cloud profile's overrides back to the
  // seed defaults. The Zod `ProfileEntry` schema accepts null for both
  // fields. Every managed name is invariant, so on managed-source entries
  // only the status clear is allowed (re-enable) — every other field is
  // frozen at commit time.
  // -------------------------------------------------------------------------

  test("PUT { label: null } on a cloud profile is rejected (label is frozen)", async () => {
    seedRawConfig({
      llm: {
        profiles: {
          balanced: {
            provider: "cadet",
            model: "claude-sonnet-4-6",
            label: "My Custom Name",
          },
        },
      },
    });
    await expect(
      replaceRoute.handler({
        pathParams: { name: "balanced" },
        body: { label: null },
      }),
    ).rejects.toThrow('Cannot edit cloud profile "balanced" fields [label]');
    expectNothingCommitted();
  });

  test("PUT on the code-owned latency profile is rejected, status re-enable included", async () => {
    // Fast fronts live voice, so it takes no writes at all: the re-enable
    // escape hatch the other cloud profiles keep would persist a stub that
    // never governs what the name resolves to.
    seedRawConfig({ llm: { profiles: {} } });

    for (const body of [
      { label: "Zippy" },
      { status: "active" as const },
      { status: null },
    ]) {
      await expect(
        replaceRoute.handler({
          pathParams: { name: "latency-optimized" },
          body,
        }),
      ).rejects.toThrow(
        'Profile "latency-optimized" is code-owned and cannot be edited.',
      );
    }
    expectNothingCommitted();
  });

  test("PUT on a cloud backup profile is rejected as code-owned", async () => {
    // Backups are code-owned too, and they carry no on-disk entry, so the
    // code-owned rejection has to win over the availability gate: reporting
    // "not currently available" would be wrong for a profile the picker
    // lists and the user can select.
    seedRawConfig({ llm: { profiles: {} } });

    for (const name of [
      "balanced-backup",
      "quality-optimized-backup",
      "cost-optimized-backup",
      "latency-optimized-backup",
    ]) {
      for (const body of [
        { label: "Zippy" },
        { status: "active" as const },
        { status: null },
      ]) {
        await expect(
          replaceRoute.handler({ pathParams: { name }, body }),
        ).rejects.toThrow(
          `Profile "${name}" is code-owned and cannot be edited.`,
        );
      }
    }
    expectNothingCommitted();
  });

  test("PUT { status: null } on cloud profile clears status (back to active-by-absence)", async () => {
    seedRawConfig({
      llm: {
        profiles: {
          "quality-optimized": {
            provider: "cadet",
            model: "claude-sonnet-4-6",
            status: "disabled",
          },
        },
      },
    });
    const result = await replaceRoute.handler({
      pathParams: { name: "quality-optimized" },
      body: { status: null },
    });
    expect(result).toEqual({ ok: true });
    const profile = savedProfile("quality-optimized");
    expect("status" in profile).toBe(false);
    expect(profile.provider).toBe("cadet");
    expect(profile.model).toBe("claude-sonnet-4-6");
  });

  test("PUT { topP } on a cloud profile is rejected (topP is frozen)", async () => {
    seedRawConfig({
      llm: {
        profiles: {
          balanced: {
            provider: "cadet",
            model: "claude-sonnet-4-6",
          },
        },
      },
    });
    await expect(
      replaceRoute.handler({
        pathParams: { name: "balanced" },
        body: { topP: 0.9 },
      }),
    ).rejects.toThrow('Cannot edit cloud profile "balanced" fields [topP]');
    expectNothingCommitted();
  });

  test("PUT { topP: null } on a cloud profile is rejected (frozen even when clearing)", async () => {
    seedRawConfig({
      llm: {
        profiles: {
          balanced: {
            provider: "cadet",
            model: "claude-sonnet-4-6",
            topP: 0.7,
          },
        },
      },
    });
    await expect(
      replaceRoute.handler({
        pathParams: { name: "balanced" },
        body: { topP: null },
      }),
    ).rejects.toThrow('Cannot edit cloud profile "balanced" fields [topP]');
    expectNothingCommitted();
  });

  test("PUT { label: '' } on cloud profile still rejected by `.min(1)`", async () => {
    // `.nullable()` only widens the type to accept null — empty strings
    // still fail the min-length check, which is correct: an empty string
    // would persist as a literal "" override, not the clear-to-seed
    // intent. Clients must send `null` to clear.
    await expect(
      replaceRoute.handler({
        pathParams: { name: "balanced" },
        body: { label: "" },
      }),
    ).rejects.toThrow(BadRequestError);
  });
});

// ---------------------------------------------------------------------------
// PATCH /v1/config — cloud profile deletion guard
// ---------------------------------------------------------------------------

describe("PATCH /v1/config — cloud profile deletion guard", () => {
  test("allows deletion of custom-balanced via null (user-owned)", async () => {
    const result = await patchRoute.handler({
      body: { llm: { profiles: { "custom-balanced": null } } },
    });
    expect(result).toHaveProperty("llm");
  });

  test("allows deletion of a user-defined profile via null", async () => {
    const result = await patchRoute.handler({
      body: { llm: { profiles: { "my-custom": null } } },
    });
    expect(result).toHaveProperty("llm");
  });

  test("allows non-profile config patches", async () => {
    const result = await patchRoute.handler({
      body: { someOtherKey: "value" },
    });
    expect(result).toHaveProperty("llm");
  });

  test("clears stale Tunnel ownership when manually patching public base URL", async () => {
    seedRawConfig({
      ingress: {
        publicBaseUrl: "https://stale-tunnel.example.test",
        publicBaseUrlManagedBy: "tunnel",
      },
    });

    const result = await patchRoute.handler({
      body: {
        ingress: { publicBaseUrl: "https://manual.example.test" },
      },
    });

    expect(result).toHaveProperty("ingress");
    const ingress = jsonObjectSchema.parse(
      jsonObjectSchema.parse(committedRaw()).ingress,
    );
    expect(ingress.publicBaseUrl).toBe("https://manual.example.test");
    expect(ingress.publicBaseUrlManagedBy).toBe("tunnel");
    expect("lastTunnel" in ingress).toBe(false);
    expect("pairingTunnel" in ingress).toBe(false);
    expect("assistantId" in ingress).toBe(false);
  });

  test("allows patches that modify a cloud profile (non-null)", async () => {
    const result = await patchRoute.handler({
      body: {
        llm: {
          profiles: { "quality-optimized": { provider: "anthropic" } },
        },
      },
    });
    expect(result).toHaveProperty("llm");
  });

  test("allows deletion of a managed cloud entry via null (re-seeded on boot)", async () => {
    seedRawConfig({
      llm: {
        profiles: {
          "jev-managed": {
            provider: "cadet",
            model: "claude-sonnet-4-6",
          },
        },
      },
    });
    const result = await patchRoute.handler({
      body: { llm: { profiles: { "jev-managed": null } } },
    });
    expect(result).toHaveProperty("llm");
  });
});

// ---------------------------------------------------------------------------
// commitConfigWrite — cloud-profile invariant guard
//
// Every cloud profile name (balanced, quality-optimized, cost-optimized,
// jev-managed) is read-only to every config-write route while its on-disk entry
// is managed-source; the only writable transition is re-enabling a disabled
// profile. A user-owned entry sharing a cloud name is not locked. Enforced
// point, so PATCH, SET, and PUT are all covered by the same checks.
// ---------------------------------------------------------------------------

describe("cloud-profile invariant guard — rejected writes", () => {
  test("PATCH overwriting balanced with a string is rejected", async () => {
    await expect(
      patchRoute.handler({
        body: { llm: { profiles: { balanced: "junk" } } },
      }),
    ).rejects.toThrow("expected object, received string");
    expectNothingCommitted();
  });

  test("PATCH overwriting balanced with an array is rejected", async () => {
    await expect(
      patchRoute.handler({
        body: { llm: { profiles: { balanced: ["disabled"] } } },
      }),
    ).rejects.toThrow("expected object, received array");
    expectNothingCommitted();
  });

  // SET flows through the same commitConfigWrite guard as PATCH, so the
  // per-field matrix above isn't repeated per route — one rejection per
  // route proves the wiring. PUT rejects non-re-enable managed bodies at its
  // own gate, before the commit guard.
  test("PUT { status: 'disabled' } on balanced is rejected", async () => {
    await expect(
      replaceRoute.handler({
        pathParams: { name: "balanced" },
        body: { status: "disabled" },
      }),
    ).rejects.toThrow(
      'Cannot edit cloud profile "balanced". Cloud profiles are read-only',
    );
    expectNothingCommitted();
  });

  test("PATCH { status: 'weird' } on balanced is rejected (junk status)", async () => {
    await expect(
      patchRoute.handler({
        body: { llm: { profiles: { balanced: { status: "weird" } } } },
      }),
    ).rejects.toThrow("llm.profiles.balanced.status: Invalid option");
    expectNothingCommitted();
  });

  test("SET llm.profiles.balanced.status = 123 is rejected (junk status)", async () => {
    await expect(
      setRoute.handler({
        body: { path: "llm.profiles.balanced.status", value: 123 },
      }),
    ).rejects.toThrow("llm.profiles.balanced.status: Invalid option");
    expectNothingCommitted();
  });
});

describe("default-profile invariant guard — allowed writes", () => {
  test("PATCH re-enables a disabled cloud profile (BYOK re-enable)", async () => {
    defaultRawConfig.llm.profiles.balanced.status = "disabled";
    seedRawConfig(defaultRawConfig);
    const result = await patchRoute.handler({
      body: { llm: { profiles: { balanced: { status: "active" } } } },
    });
    expect(result).toHaveProperty("llm");
    expectOneCommitCycle();
    expect(savedProfile("balanced").status).toBe("active");
  });

  test("PATCH { status: null } clears a disabled default back to active-by-absence", async () => {
    defaultRawConfig.llm.profiles.balanced.status = "disabled";
    seedRawConfig(defaultRawConfig);
    const result = await patchRoute.handler({
      body: { llm: { profiles: { balanced: { status: null } } } },
    });
    expect(result).toHaveProperty("llm");
    expectOneCommitCycle();
    expect(savedProfile("balanced").status ?? null).toBeNull();
  });

  test("PUT { status: 'active' } re-enables a disabled cloud profile", async () => {
    defaultRawConfig.llm.profiles.balanced.status = "disabled";
    seedRawConfig(defaultRawConfig);
    const result = await replaceRoute.handler({
      pathParams: { name: "balanced" },
      body: { status: "active" },
    });
    expect(result).toEqual({ ok: true });
    expectOneCommitCycle();
    expect(savedProfile("balanced").status).toBe("active");
  });

  test("SET llm.profiles.balanced.status = 'active' re-enables a disabled cloud profile", async () => {
    defaultRawConfig.llm.profiles.balanced.status = "disabled";
    seedRawConfig(defaultRawConfig);
    const result = await setRoute.handler({
      body: { path: "llm.profiles.balanced.status", value: "active" },
    });
    expect(result).toEqual({ ok: true });
    expectOneCommitCycle();
    expect(savedProfile("balanced").status).toBe("active");
  });

  test("SET llm passes when the value carries the invariant profiles unchanged (incl. frozen topP override)", async () => {
    defaultRawConfig.llm.profiles.balanced.topP = 0.7;
    seedRawConfig(defaultRawConfig);
    const nextLlm = jsonObjectSchema.parse(
      structuredClone(defaultRawConfig.llm),
    );
    nextLlm.activeProfile = "my-custom";
    const result = await setRoute.handler({
      body: { path: "llm", value: nextLlm },
    });
    expect(result).toEqual({ ok: true });
    expectOneCommitCycle();
    // The pre-existing topP override survives untouched.
    expect(savedProfile("balanced").topP).toBe(0.7);
    expect(savedLlm().activeProfile).toBe("my-custom");
  });

  test("PATCH deleting a user-sourced balanced entry is allowed (invariance is source-gated)", async () => {
    // A `source: "user"` entry passes the cloud-deletion guard AND the
    // invariant guard — both key on the on-disk entry's managed source, so
    // a user-owned profile sharing a cloud name stays deletable.
    defaultRawConfig.llm.profiles.balanced.source = "user";
    seedRawConfig(defaultRawConfig);
    const result = await patchRoute.handler({
      body: { llm: { profiles: { balanced: null } } },
    });
    expect(result).toHaveProperty("llm");
    expectOneCommitCycle();
  });

  test("PUT full edits on a user-sourced balanced entry are allowed (invariance is source-gated)", async () => {
    defaultRawConfig.llm.profiles["balanced"] = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    };
    seedRawConfig(defaultRawConfig);
    const result = await replaceRoute.handler({
      pathParams: { name: "balanced" },
      body: { provider: "openai", model: "gpt-4o", topP: 0.5 },
    });
    expect(result).toEqual({ ok: true });
    expectOneCommitCycle();
    const profile = savedProfile("balanced");
    expect(profile.provider).toBe("openai");
    expect(profile.model).toBe("gpt-4o");
    expect(profile.topP).toBe(0.5);
  });

  test("PUT full edits on a custom profile remain allowed", async () => {
    const result = await replaceRoute.handler({
      pathParams: { name: "my-custom" },
      body: { provider: "openai", model: "gpt-4o", maxTokens: 4096 },
    });
    expect(result).toEqual({ ok: true });
    expectOneCommitCycle();
    const profile = savedProfile("my-custom");
    expect(profile.provider).toBe("openai");
    expect(profile.model).toBe("gpt-4o");
    expect(profile.maxTokens).toBe(4096);
  });

  test("PATCH non-profile llm writes are unaffected", async () => {
    const result = await patchRoute.handler({
      body: { llm: { activeProfile: "balanced" } },
    });
    expect(result).toHaveProperty("llm");
    expectOneCommitCycle();
    expect(savedLlm().activeProfile).toBe("balanced");
    // The invariant profiles are untouched by an unrelated llm write.
    expect(savedProfile("balanced")).toEqual(
      makeDefaultRawConfig().llm.profiles.balanced,
    );
  });
});

// ---------------------------------------------------------------------------
// Wire-only profile keys (`invariant`, `supportsVision`) are stamped onto
// config GET/PATCH responses but never persisted. Writes carrying them —
// e.g. a `config get` → `config set` round-trip — must succeed with the
// wire keys stripped, not 400 on phantom fields.
// ---------------------------------------------------------------------------

describe("wire-only profile keys are stripped from writes", () => {
  test("PATCH re-enable carrying wire keys succeeds and persists neither key", async () => {
    defaultRawConfig.llm.profiles.balanced.status = "disabled";
    seedRawConfig(defaultRawConfig);
    const result = await patchRoute.handler({
      body: {
        llm: {
          profiles: {
            balanced: {
              status: "active",
              invariant: true,
              supportsVision: true,
            },
          },
        },
      },
    });
    expect(result).toHaveProperty("llm");
    expectOneCommitCycle();
    const profile = savedProfile("balanced");
    expect(profile.status).toBe("active");
    expect("invariant" in profile).toBe(false);
    expect("supportsVision" in profile).toBe(false);
  });

  test("SET llm.profiles.balanced with a wire-shaped entry (GET round-trip) succeeds", async () => {
    const entry = jsonObjectSchema.parse(
      structuredClone(defaultRawConfig.llm.profiles.balanced),
    );
    entry.invariant = true;
    entry.supportsVision = true;
    const result = await setRoute.handler({
      body: { path: "llm.profiles.balanced", value: entry },
    });
    expect(result).toEqual({ ok: true });
    expectOneCommitCycle();
    const profile = savedProfile("balanced");
    expect("invariant" in profile).toBe(false);
    expect("supportsVision" in profile).toBe(false);
    expect(profile.provider).toBe("cadet");
    expect(profile.model).toBe("claude-sonnet-4-6");
  });

  test("SET of a wire-only leaf path never persists the key", async () => {
    const result = await setRoute.handler({
      body: { path: "llm.profiles.balanced.supportsVision", value: true },
    });
    expect(result).toEqual({ ok: true });
    expectOneCommitCycle();
    expect("supportsVision" in savedProfile("balanced")).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Stale wire-only keys on disk: configs written before the write-side strip
  // existed can carry `supportsVision` under a cloud profile. The invariant
  // guard ignores wire-only keys on both sides, so a GET → write round-trip
  // (whose incoming copy is stripped) is not rejected for "removing" the
  // stale key — and a full-entry SET drops it from disk.
  // -------------------------------------------------------------------------

  test("SET round-trip re-enabling a cloud profile with stale on-disk supportsVision succeeds and drops the stale key", async () => {
    const balanced = defaultRawConfig.llm.profiles.balanced;
    balanced.supportsVision = true; // stale pre-strip persistence
    balanced.status = "disabled";
    seedRawConfig(defaultRawConfig);
    const entry = jsonObjectSchema.parse(structuredClone(balanced));
    entry.invariant = true; // wire stamp from GET
    entry.status = "active"; // legal re-enable
    const result = await setRoute.handler({
      body: { path: "llm.profiles.balanced", value: entry },
    });
    expect(result).toEqual({ ok: true });
    expectOneCommitCycle();
    const profile = savedProfile("balanced");
    expect(profile.status).toBe("active");
    expect("supportsVision" in profile).toBe(false);
    expect("invariant" in profile).toBe(false);
    expect(profile.provider).toBe("cadet");
    expect(profile.model).toBe("claude-sonnet-4-6");
  });

  test("pure no-op SET round-trip with stale on-disk supportsVision succeeds", async () => {
    const balanced = defaultRawConfig.llm.profiles.balanced;
    balanced.supportsVision = true; // stale pre-strip persistence
    seedRawConfig(defaultRawConfig);
    const entry = jsonObjectSchema.parse(structuredClone(balanced));
    entry.invariant = true; // wire stamp from GET
    const result = await setRoute.handler({
      body: { path: "llm.profiles.balanced", value: entry },
    });
    expect(result).toEqual({ ok: true });
    expectOneCommitCycle();
    const profile = savedProfile("balanced");
    expect("supportsVision" in profile).toBe(false);
    expect("invariant" in profile).toBe(false);
    expect(profile.provider).toBe("cadet");
    expect(profile.model).toBe("claude-sonnet-4-6");
  });

  test("PATCH re-enable carrying wire keys succeeds when the on-disk entry has stale supportsVision", async () => {
    const balanced = defaultRawConfig.llm.profiles.balanced;
    balanced.supportsVision = true; // stale pre-strip persistence
    balanced.status = "disabled";
    seedRawConfig(defaultRawConfig);
    const result = await patchRoute.handler({
      body: {
        llm: {
          profiles: {
            balanced: {
              status: "active",
              invariant: true,
              supportsVision: true,
            },
          },
        },
      },
    });
    expect(result).toHaveProperty("llm");
    expectOneCommitCycle();
    const profile = savedProfile("balanced");
    expect(profile.status).toBe("active");
    // The deep merge starts from the on-disk entry, so the stale key survives
    // a PATCH (only a full-entry SET removes it) — but the write gains no
    // `invariant` key and never 400s on the phantom-field diff.
    expect("invariant" in profile).toBe(false);
  });

  test("PATCH with supportsVision on a custom profile does not persist it", async () => {
    const result = await patchRoute.handler({
      body: {
        llm: {
          profiles: { "my-custom": { supportsVision: false, maxTokens: 2048 } },
        },
      },
    });
    expect(result).toHaveProperty("llm");
    expectOneCommitCycle();
    const profile = savedProfile("my-custom");
    expect("supportsVision" in profile).toBe(false);
    expect(profile.maxTokens).toBe(2048);
  });
});

// ---------------------------------------------------------------------------
// Code-owned default profiles: wire round-trip and shadowing guards
// ---------------------------------------------------------------------------

const rawProfilesResponseSchema = z.object({
  llm: z.looseObject({ profiles: z.record(z.string(), jsonObjectSchema) }),
});

const getRoute = ROUTES.find((r) => r.operationId === "config_get")!;

describe("code-owned default profiles — wire view and write normalization", () => {
  test("GET serves thin stubs verbatim — materialization lives on the profiles API", async () => {
    seedRawConfig({
      llm: {
        profiles: { balanced: { status: "disabled" } },
      },
    });
    const response = rawProfilesResponseSchema.parse(
      await getRoute.handler({}),
    );
    const wireBalanced = response.llm.profiles.balanced;
    expect(wireBalanced).toEqual({ status: "disabled" });
    // Catalog-only defaults (no on-disk stub) do not appear at all — the
    // profiles API's list serves their resolved bodies.
    expect(response.llm.profiles["quality-optimized"]).toBeUndefined();
  });

  test("PUT status re-enable on an absent always-available default creates a thin managed stub", async () => {
    seedRawConfig({ llm: { profiles: {} } });
    const result = await replaceRoute.handler({
      pathParams: { name: "balanced" },
      body: { status: "active" },
    });
    expect(result).toEqual({ ok: true });
    expect(savedProfile("balanced")).toEqual({
      status: "active",
    });
  });

  test("an existing user-source shadow of a default name stays editable", async () => {
    seedRawConfig({
      llm: {
        profiles: {
          balanced: { source: "user", provider: "openai", model: "gpt-4o" },
        },
      },
    });
    const result = await patchRoute.handler({
      body: { llm: { profiles: { balanced: { model: "gpt-5.4" } } } },
    });
    expect(result).toHaveProperty("llm");
    expectOneCommitCycle();
    expect(savedProfile("balanced").model).toBe("gpt-5.4");
  });
});

describe("code-owned default profiles — BYO default provider wire view", () => {
  // With the llm.default blob set, the wire view must show the column of the
  // intent × provider matrix that actually dispatches — not the cadet
  // column — and the write path must echo-strip against that same view or an
  // honest GET → write round-trip is rejected.
  test("GET serves no catalog-only defaults — the profiles API materializes the column", async () => {
    seedRawConfig({
      llm: { default: { provider: "anthropic" }, profiles: {} },
    });
    const response = rawProfilesResponseSchema.parse(
      await getRoute.handler({}),
    );
    expect(response.llm.profiles).toEqual({});
  });

  test("GET → PATCH round-trip of the raw profiles is accepted on a BYO install too", async () => {
    seedRawConfig({
      llm: {
        default: { provider: "anthropic" },
        profiles: { balanced: { status: "disabled" } },
      },
    });
    const response = rawProfilesResponseSchema.parse(
      await getRoute.handler({}),
    );
    const result = await patchRoute.handler({
      body: { llm: { profiles: response.llm.profiles } },
    });
    expect(result).toHaveProperty("llm");
    expectOneCommitCycle();
    expect(savedProfile("balanced")).toEqual({
      status: "disabled",
    });
    // No absent-default echoes exist to reduce — nothing else is written.
    expect(savedProfiles()["quality-optimized"]).toBeUndefined();
  });

  test("GET → SET llm round-trip of the raw view is accepted and writes no stubs", async () => {
    seedRawConfig({
      llm: { default: { provider: "anthropic" }, profiles: {} },
    });
    const response = rawProfilesResponseSchema.parse(
      await getRoute.handler({}),
    );
    const result = await setRoute.handler({
      body: { path: "llm", value: response.llm },
    });
    expect(result).toHaveProperty("ok");
    // The raw response carries no materialized catalog bodies, so the
    // catalog-only default stays catalog-only.
    expect(savedProfiles().balanced).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// PATCH /v1/config — legacy service-mode scrub
// ---------------------------------------------------------------------------

describe("PATCH /v1/config — provider-only services scrub legacy mode", () => {
  test("a paired provider+mode write persists without the mode key", async () => {
    // Web clients pair provider writes with `mode` so their saves stay valid
    // on daemons whose schemas still carry it; the raw config must not
    // resurrect the removed field on every save.
    await patchRoute.handler({
      body: {
        services: {
          "image-generation": { provider: "cadet", mode: "managed" },
          "web-search": { provider: "brave", mode: "managed" },
        },
      },
    });

    const services = z
      .record(z.string(), jsonObjectSchema)
      .parse(jsonObjectSchema.parse(committedRaw()).services);
    // The section schemas are closed: the parse strips the legacy `mode`
    // key and materializes the section's defaults around the user's values.
    expect("mode" in services["image-generation"]!).toBe(false);
    expect(services["image-generation"]!.provider).toBe("cadet");
    expect("mode" in services["web-search"]!).toBe(false);
    expect(services["web-search"]!.provider).toBe("brave");
  });
});
