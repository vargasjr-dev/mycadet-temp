import { describe, expect, test } from "bun:test";

import { isModelInCatalog } from "@mycadet/shared/providers/llm-catalog";
import { z } from "zod";

import { getCloudUpstream } from "../providers/cadet-model-routing.js";
import { resolveModelIntent } from "../providers/model-intents.js";
import { resolveRoutingIdentity } from "../providers/routing-identity.js";
import { CALL_SITE_DEFAULTS } from "./call-site-defaults.js";
import {
  CODE_DEFAULT_PROFILE_ENTRIES,
  getConversationProfilesForProvider,
  getEffectiveProfile,
  getEffectiveProfiles,
  getEffectiveProfilesForProvider,
  getUserSelectableProfilesForProvider,
  PROFILE_IMPLS,
  resolveDefaultProfileForProvider,
} from "./default-profile-catalog.js";
import {
  MANAGED_PROFILE_NAMES,
  MANAGED_PROFILE_TEMPLATES,
} from "./default-profile-catalog.js";
import {
  BACKUP_PROFILE_KEYS,
  DEFAULT_PROFILE_KEYS,
  DEFAULT_PROFILE_PROVIDERS,
} from "./default-profile-names.js";
import { FALLBACK_PROFILE_BY_KEY } from "./default-profile-names.js";
import {
  resolveCallSiteConfig,
  resolveDefaultProfileKey,
} from "./llm-resolver.js";
import {
  isDefaultProviderChoice,
  LLMCallSiteEnum,
  LLMSchema,
  type ProfileEntry,
} from "./schemas/llm.js";

/** Thin managed stubs: a workspace that carries only the cadet-provider
 * marker for the defaults, no profile content. */
const capturedStringSchema = z.string();

function managedStubs(): Record<string, ProfileEntry> {
  return Object.fromEntries(
    DEFAULT_PROFILE_KEYS.map((key) => [key, { provider: "cadet" as const }]),
  );
}

describe("getEffectiveProfiles", () => {
  test("the code catalog materializes a full body for every default profile", () => {
    for (const key of DEFAULT_PROFILE_KEYS) {
      const body = CODE_DEFAULT_PROFILE_ENTRIES[key];
      expect(body).toBeDefined();
      expect(typeof body.model).toBe("string");
      expect(body.provider).toBe("cadet");
      expect(body.provider_connection).toBeUndefined();
    }
  });

  test("every cadet-column body translates to a cloud dispatch target", () => {
    for (const key of DEFAULT_PROFILE_KEYS) {
      const body = CODE_DEFAULT_PROFILE_ENTRIES[key];
      const identity = resolveRoutingIdentity(body.provider, body.model);
      expect(identity?.connectionName).toBe("cadet");
      expect(typeof identity?.expectedProvider).toBe("string");
    }
  });

  test("the cloud Jev profile routes jev-latest through TypeSafe and is managed-only", () => {
    const jev = CODE_DEFAULT_PROFILE_ENTRIES["jev-managed"];
    expect(jev.model).toBe("jev-latest");
    expect(jev.provider_connection).toBeUndefined();
    expect(resolveRoutingIdentity(jev.provider, jev.model)).toEqual({
      connectionName: "cadet",
      expectedProvider: "typesafe",
    });
    expect(
      resolveDefaultProfileForProvider(undefined, "jev-managed", undefined),
    ).toBeDefined();
    expect(
      resolveDefaultProfileForProvider(undefined, "jev-managed", {
        provider: "anthropic",
        provider_connection: "anthropic-personal",
      }),
    ).toBeUndefined();
  });

  test("the conversation view drops the cloud Jev profile but keeps it selectable for call sites", () => {
    expect(
      Object.keys(getConversationProfilesForProvider(undefined)),
    ).not.toContain("jev-managed");
    expect(
      Object.keys(getUserSelectableProfilesForProvider(undefined)),
    ).toContain("jev-managed");
    expect(
      Object.keys(getConversationProfilesForProvider(undefined)),
    ).toContain("balanced");
  });

  test("the cloud Balanced profile routes GLM 5.3 Flash through Fireworks", () => {
    const balanced = CODE_DEFAULT_PROFILE_ENTRIES.balanced;
    expect(balanced.model).toBe("accounts/fireworks/models/glm-5p3-flash");
    expect(resolveRoutingIdentity(balanced.provider, balanced.model)).toEqual({
      connectionName: "cadet",
      expectedProvider: "fireworks",
    });
  });

  test("the cloud Quality profile routes GPT-5.6 Sol through OpenAI", () => {
    const quality = CODE_DEFAULT_PROFILE_ENTRIES["quality-optimized"];
    expect(quality.model).toBe("gpt-5.6-sol");
    expect(resolveRoutingIdentity(quality.provider, quality.model)).toEqual({
      connectionName: "cadet",
      expectedProvider: "openai",
    });
  });

  test("defaults absent from the workspace resolve from the catalog", () => {
    const effective = getEffectiveProfiles(undefined);
    expect(Object.keys(effective).sort()).toEqual(
      [...DEFAULT_PROFILE_KEYS, ...BACKUP_PROFILE_KEYS, "jev-managed"].sort(),
    );
    expect(getEffectiveProfile({}, "balanced")?.model).toBe(
      capturedStringSchema.parse(CODE_DEFAULT_PROFILE_ENTRIES.balanced.model),
    );
  });

  test("a cadet-provider entry resolves to the code body with only label/status/topP from disk", () => {
    const workspace: Record<string, ProfileEntry> = {
      balanced: {
        provider: "cadet",
        label: "Balanced (Managed)",
        status: "disabled",
        topP: 0.7,
        // Stale content drift on disk must lose to the code default body.
        model: "claude-sonnet-4-6",
        maxTokens: 1,
      },
    };
    const entry = getEffectiveProfile(workspace, "balanced");
    expect(entry).toBeDefined();
    expect(entry?.label).toBe("Balanced (Managed)");
    expect(entry?.status).toBe("disabled");
    expect(entry?.topP).toBe(0.7);
    expect(entry?.model).toBe(CODE_DEFAULT_PROFILE_ENTRIES.balanced.model);
    expect(String(entry?.provider)).toBe(
      String(CODE_DEFAULT_PROFILE_ENTRIES.balanced.provider),
    );
    expect(entry?.maxTokens).toBe(
      CODE_DEFAULT_PROFILE_ENTRIES.balanced.maxTokens,
    );
  });

  test("a user-owned profile sharing a default name wins verbatim", () => {
    const workspace: Record<string, ProfileEntry> = {
      balanced: {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        maxTokens: 1000,
      },
    };
    expect(getEffectiveProfile(workspace, "balanced")).toBe(workspace.balanced);
  });

  test("custom profiles pass through untouched", () => {
    const workspace: Record<string, ProfileEntry> = {
      ...managedStubs(),
      "my-custom": { provider: "anthropic", model: "claude-sonnet-4-6" },
    };
    const effective = getEffectiveProfiles(workspace);
    expect(effective["my-custom"]).toBe(workspace["my-custom"]);
    expect(effective.balanced.model).toBe(
      capturedStringSchema.parse(CODE_DEFAULT_PROFILE_ENTRIES.balanced.model),
    );
  });

  test("an injected catalog changes the effective view without any workspace change", () => {
    const workspace = managedStubs();
    const stubCatalog: Record<string, ProfileEntry> = {
      balanced: {
        ...CODE_DEFAULT_PROFILE_ENTRIES.balanced,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
      },
    };
    const before = getEffectiveProfiles(workspace);
    const after = getEffectiveProfiles(workspace, stubCatalog);
    expect(before.balanced.model).toBe(
      capturedStringSchema.parse(CODE_DEFAULT_PROFILE_ENTRIES.balanced.model),
    );
    expect(after.balanced.model).toBe("claude-sonnet-4-6");
  });
});

describe("user-selectable profile view", () => {
  test("hides managed backups while retaining them in the fallback catalog", () => {
    const effective = getEffectiveProfilesForProvider(
      LLMSchema.parse({
        default: { provider: "cadet" },
      }),
    );
    const selectable = getUserSelectableProfilesForProvider(
      LLMSchema.parse({
        default: { provider: "cadet" },
      }),
    );

    for (const key of DEFAULT_PROFILE_KEYS) {
      expect(selectable[key]).toBeDefined();
    }
    for (const key of BACKUP_PROFILE_KEYS) {
      expect(effective[key]).toBeDefined();
      expect(selectable[key]).toBeUndefined();
    }
  });
});

describe("resolver integration", () => {
  test("resolution serves default-profile content from the code catalog, not the workspace body", () => {
    // The headline milestone test: with only thin managed stubs on disk,
    // resolution comes entirely from the code catalog — shipping a release
    // with a new catalog body changes resolution with no workspace
    // migration.
    const llm = LLMSchema.parse({
      activeProfile: "balanced",
      profiles: managedStubs(),
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    expect(resolved.model).toBe(
      capturedStringSchema.parse(CODE_DEFAULT_PROFILE_ENTRIES.balanced.model),
    );
    expect(String(resolved.provider)).toBe("cadet");
    expect(resolved.provider_connection).toBeUndefined();
  });

  test("an empty workspace resolves every tuned call site on the balanced anchor", () => {
    const llm = LLMSchema.parse({ activeProfile: "balanced" });
    const anchor = capturedStringSchema.parse(
      CODE_DEFAULT_PROFILE_ENTRIES.balanced.model,
    );
    for (const key of Object.keys(CALL_SITE_DEFAULTS)) {
      const callSite = LLMCallSiteEnum.parse(key);
      // No site pins a profile anymore, so every site resolves the anchor's
      // model; only its knobs (effort, temperature, caps) differ.
      expect(resolveCallSiteConfig(callSite, llm).model).toBe(anchor);
    }
  });

  test("thin managed stubs and fully seeded bodies resolve identically at every call site", () => {
    const seededProfiles = { ...CODE_DEFAULT_PROFILE_ENTRIES };
    const seeded = LLMSchema.parse({
      activeProfile: "balanced",
      profiles: seededProfiles,
    });
    const stubbed = LLMSchema.parse({
      activeProfile: "balanced",
      profiles: managedStubs(),
    });
    for (const key of Object.keys(CALL_SITE_DEFAULTS)) {
      const callSite = LLMCallSiteEnum.parse(key);
      expect(resolveCallSiteConfig(callSite, stubbed)).toEqual(
        resolveCallSiteConfig(callSite, seeded),
      );
    }
  });

  test("a disabled managed default does not divert resolution to the custom-* clone", () => {
    const llm = LLMSchema.parse({
      profiles: {
        balanced: { provider: "cadet", status: "disabled" },
        "custom-balanced": {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          maxTokens: 1000,
        },
      },
    });
    // The fallback anchor is the code-owned intent: a legacy disabled stub
    // does not suppress it, and the user-mutable custom-* clone never
    // captures the call site.
    expect(resolveDefaultProfileKey("mainAgent", llm)).toBe("balanced");
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    expect(resolved.model).toBe(
      capturedStringSchema.parse(CODE_DEFAULT_PROFILE_ENTRIES.balanced.model),
    );
    expect(resolved.model).not.toBe("claude-sonnet-4-6");
  });

  test("a user profile cannot shadow latency-optimized", () => {
    // `latency-optimized` is code-owned at the catalog level: a same-named
    // workspace entry never changes what the key resolves to. The entry stays
    // on disk and stays a valid `activeProfile` reference.
    const llm = LLMSchema.parse({
      profiles: {
        "latency-optimized": {
          provider: "anthropic",
          model: "claude-opus-4-6",
          provider_connection: "anthropic-personal",
          maxTokens: 32000,
          effort: "high",
        },
      },
    });
    const body = CODE_DEFAULT_PROFILE_ENTRIES["latency-optimized"]!;
    // Listing follows resolution: the catalog body is what surfaces.
    expect(getEffectiveProfiles(llm.profiles)["latency-optimized"]?.model).toBe(
      body.model,
    );
    expect(() =>
      LLMSchema.parse({
        activeProfile: "latency-optimized",
        profiles: llm.profiles,
      }),
    ).not.toThrow();
  });

  test("voice latency sites inherit the chat model like every background site", () => {
    // Velcro #18: the voice sites ship no profile tier, so with no
    // activeProfile they ride the main agent's balanced anchor — the user's
    // latency-optimized shadow cannot capture them by name.
    const llm = LLMSchema.parse({
      profiles: {
        "latency-optimized": {
          provider: "anthropic",
          model: "claude-opus-4-6",
          provider_connection: "anthropic-personal",
          maxTokens: 32000,
          effort: "high",
        },
      },
    });
    for (const callSite of [
      "voiceFrontDoor",
      "voiceProgressNarration",
    ] as const) {
      const resolved = resolveCallSiteConfig(callSite, llm);
      expect(String(resolved.provider)).toBe("cadet");
      expect(resolved.model).toBe(
        capturedStringSchema.parse(
          CODE_DEFAULT_PROFILE_ENTRIES["balanced"].model,
        ),
      );
    }
  });

  test("a user profile cannot shadow a cloud backup profile", () => {
    // Every backup is code-owned for the same reason `latency-optimized` is:
    // a backup earns its place by pinning a different upstream than the
    // primary it backs, and a user shadow can repoint it at the primary's
    // own provider, so the fallback re-sends into the outage it exists to
    // route around. `latency-optimized-backup` additionally serves the
    // live-voice path whenever that primary falls back.
    for (const key of BACKUP_PROFILE_KEYS) {
      const llm = LLMSchema.parse({
        profiles: {
          [key]: {
            provider: "anthropic",
            model: "claude-opus-4-6",
            provider_connection: "anthropic-personal",
            maxTokens: 32000,
            effort: "high",
          },
        },
      });
      const body = CODE_DEFAULT_PROFILE_ENTRIES[key]!;
      const effective = getEffectiveProfiles(llm.profiles)[key];
      expect(effective?.model).toBe(body.model);
      expect(effective?.model).not.toBe("claude-opus-4-6");
      expect(String(effective?.provider)).toBe("cadet");
      expect(effective?.provider_connection).toBeUndefined();
      // Resolution through the cloud column agrees with the listing.
      const resolved = resolveDefaultProfileForProvider(llm.profiles, key, {
        provider: "cadet",
      });
      expect(resolved?.model).toBe(body.model);
    }
  });
});

describe("schema validation", () => {
  test("voiceFrontDoor is the only front callsite", () => {
    expect(
      LLMCallSiteEnum.options.filter((callSite) => callSite.includes("Front")),
    ).toEqual(["voiceFrontDoor"]);
  });

  test("always-available default names are valid references", () => {
    expect(() => LLMSchema.parse({ activeProfile: "balanced" })).not.toThrow();
    expect(() =>
      LLMSchema.parse({ advisorProfile: "quality-optimized" }),
    ).not.toThrow();
    expect(() =>
      LLMSchema.parse({
        callSites: { mainAgent: { profile: "cost-optimized" } },
      }),
    ).not.toThrow();
    expect(() =>
      LLMSchema.parse({ callSites: { mainAgent: { profile: "no-such" } } }),
    ).toThrow();
  });

  test("managed backup names are valid references without being materialized", () => {
    // Backups are listed in the effective catalog and are selectable, but
    // selecting one persists only the reference: nothing lands in
    // `llm.profiles`. Unless the schema treats the keys as always-available,
    // the next load strips the selection and silently reverts it.
    for (const key of BACKUP_PROFILE_KEYS) {
      expect(() => LLMSchema.parse({ activeProfile: key })).not.toThrow();
      expect(() => LLMSchema.parse({ advisorProfile: key })).not.toThrow();
      expect(() =>
        LLMSchema.parse({ callSites: { mainAgent: { profile: key } } }),
      ).not.toThrow();
    }
    // The keys stay out of `DEFAULT_PROFILE_KEYS`: that array drives picker
    // order and the intent x provider matrix.
    expect(
      BACKUP_PROFILE_KEYS.some((key) =>
        DEFAULT_PROFILE_KEYS.some((candidate: string) => candidate === key),
      ),
    ).toBe(false);
  });

  test("the llm.default blob keeps any provider on disk; the read clamps to matrix choices", () => {
    expect(
      LLMSchema.parse({ default: { provider: "together" } }).default,
    ).toEqual({ provider: "together" });
    // User-endpoint and keyless providers have no code-resolvable default
    // profile implementation. The blob is a partial fragment (stripping the
    // provider would drop the blob's other fields), so they stay on disk and
    // the read clamps them to null — resolution treats that as the cloud
    // column.
    for (const provider of ["openai-compatible", "ollama"]) {
      const blobProvider = LLMSchema.parse({ default: { provider } }).default
        ?.provider;
      expect(
        blobProvider != null && isDefaultProviderChoice(blobProvider),
      ).toBe(false);
    }
  });
});

describe("resolveDefaultProfileForProvider", () => {
  const dp = (provider: string, provider_connection?: string) => ({
    provider,
    ...(provider_connection ? { provider_connection } : {}),
  });

  test("every matrix column materializes every default profile key", () => {
    for (const provider of DEFAULT_PROFILE_PROVIDERS) {
      for (const key of DEFAULT_PROFILE_KEYS) {
        const entry = resolveDefaultProfileForProvider(
          undefined,
          key,
          dp(provider),
        );
        expect(entry).toBeDefined();
        expect(typeof entry?.model).toBe("string");
        expect(entry?.provider).toBeDefined();
        // Identity columns stamp no connection; BYOK columns always do.
        if (entry?.provider === "cadet" || entry?.provider === "chatgpt") {
          expect(entry?.provider_connection).toBeUndefined();
        } else {
          expect(entry?.provider_connection).toBeDefined();
        }
      }
    }
  });

  test("the chatgpt column resolves Codex-pinned models with no connection stamp", () => {
    const byKey: Record<string, string> = {
      balanced: "gpt-5.6-luna",
      "quality-optimized": "gpt-5.6-sol",
      "cost-optimized": "gpt-5.6-luna",
      "latency-optimized": "gpt-5.6-luna",
    };
    const effective = getEffectiveProfilesForProvider(
      LLMSchema.parse({
        default: dp("chatgpt"),
      }),
    );
    for (const [key, model] of Object.entries(byKey)) {
      const entry = effective[key];
      expect(entry?.provider).toBe("chatgpt");
      expect(entry?.model).toBe(model);
      expect(entry?.provider_connection).toBeUndefined();
    }
    // Budget and Fast both opt fully out of reasoning.
    expect(effective["cost-optimized"]?.effort).toBe("none");
    expect(effective["latency-optimized"]?.effort).toBe("none");
    expect(effective.balanced?.thinking?.enabled).toBe(true);
  });

  test("a provider without a named matrix column materializes from the shared BYOK templates", () => {
    const entry = resolveDefaultProfileForProvider(
      undefined,
      "balanced",
      dp("together"),
    );
    expect(entry?.provider).toBe("together");
    expect(entry?.provider_connection).toBe("together-personal");
    // No intent table for `together`: the intent falls back to the
    // provider's catalog defaultModel.
    expect(entry?.model).toBe(resolveModelIntent("together", "balanced"));
  });

  test("maxTokens clamps to the resolved model's catalog output cap", () => {
    // atlascloud has no intent table: every intent resolves to its catalog
    // defaultModel, which caps output at 8192, below the balanced template's
    // 16000.
    const balanced = resolveDefaultProfileForProvider(
      undefined,
      "balanced",
      dp("atlascloud"),
    );
    expect(balanced?.maxTokens).toBe(8192);
    // minimax's defaultModel caps output at 16384, below the quality
    // template's 32000.
    const quality = resolveDefaultProfileForProvider(
      undefined,
      "quality-optimized",
      dp("minimax"),
    );
    expect(quality?.maxTokens).toBe(16384);
  });

  test("maxTokens stays at the template value when the model's cap allows it", () => {
    const entry = resolveDefaultProfileForProvider(
      undefined,
      "balanced",
      dp("anthropic"),
    );
    expect(entry?.maxTokens).toBe(PROFILE_IMPLS.balanced.anthropic.maxTokens);
  });

  test("BYOK columns resolve the intent to a provider-specific model and personal connection", () => {
    const entry = resolveDefaultProfileForProvider(
      undefined,
      "balanced",
      dp("anthropic"),
    );
    expect(entry?.provider).toBe("anthropic");
    expect(entry?.provider_connection).toBe("anthropic-personal");
    expect(entry?.model).toBe(resolveModelIntent("anthropic", "balanced"));
  });

  test("the cadet column keeps its underlying dispatch provider and cloud connection", () => {
    const entry = resolveDefaultProfileForProvider(
      undefined,
      "balanced",
      dp("cadet"),
    );
    // `cadet` is a routing identity: balanced dispatches through fireworks.
    expect(entry?.provider).toBe(
      CODE_DEFAULT_PROFILE_ENTRIES.balanced.provider,
    );
    expect(entry?.provider_connection).toBe(
      CODE_DEFAULT_PROFILE_ENTRIES.balanced.provider_connection,
    );
    expect(entry?.model).toBe(
      capturedStringSchema.parse(CODE_DEFAULT_PROFILE_ENTRIES.balanced.model),
    );
  });

  test("an explicit connectionName wins over the convention", () => {
    const entry = resolveDefaultProfileForProvider(
      undefined,
      "balanced",
      dp("openai", "work-openai"),
    );
    expect(entry?.provider).toBe("openai");
    expect(entry?.provider_connection).toBe("work-openai");
  });

  test("a user-source workspace entry shadows the provider-resolved default", () => {
    const workspace: Record<string, ProfileEntry> = {
      balanced: { provider: "openai", model: "gpt-5.5" },
    };
    const entry = resolveDefaultProfileForProvider(
      workspace,
      "balanced",
      dp("anthropic"),
    );
    expect(entry).toBe(workspace.balanced);
  });

  // Google limits gemini-2.5-flash-lite to grandfathered accounts (other API
  // keys get HTTP 404 "no longer available to new users"), so a default
  // profile resolving to it lists as available and fails every request on a
  // fresh BYOK key.
  test("gemini BYOK defaults never resolve to a model Google refuses new keys", () => {
    const budget = resolveDefaultProfileForProvider(
      managedStubs(),
      "cost-optimized",
      dp("gemini"),
    );
    expect(budget?.provider).toBe("gemini");
    expect(budget?.model).toBe("gemini-3.1-flash-lite");
    for (const key of DEFAULT_PROFILE_KEYS) {
      const entry = resolveDefaultProfileForProvider(
        managedStubs(),
        key,
        dp("gemini"),
      );
      expect(entry?.model).not.toBe("gemini-2.5-flash-lite");
    }
  });

  test("a cadet-provider stub contributes only label/status/topP over the provider-resolved body", () => {
    const workspace: Record<string, ProfileEntry> = {
      balanced: {
        provider: "cadet",
        label: "Balanced (BYOK)",
        status: "disabled",
        topP: 0.7,
        model: "stale-model-should-be-ignored",
      },
    };
    const entry = resolveDefaultProfileForProvider(
      workspace,
      "balanced",
      dp("gemini"),
    );
    expect(entry?.label).toBe("Balanced (BYOK)");
    expect(entry?.status).toBe("disabled");
    expect(entry?.topP).toBe(0.7);
    expect(entry?.provider).toBe("gemini");
    expect(entry?.model).toBe(resolveModelIntent("gemini", "balanced"));
    expect(entry?.provider_connection).toBe("gemini-personal");
  });

  test("a null defaultProvider falls back to the cadet code bodies", () => {
    for (const key of DEFAULT_PROFILE_KEYS) {
      expect(
        resolveDefaultProfileForProvider(undefined, key, undefined),
      ).toEqual(getEffectiveProfile(undefined, key));
    }
  });

  test("non-matrix names pass through like getEffectiveProfile", () => {
    const workspace: Record<string, ProfileEntry> = {
      "custom-mine": { provider: "openai", model: "gpt-5.4" },
    };
    expect(
      resolveDefaultProfileForProvider(
        workspace,
        "custom-mine",
        dp("anthropic"),
      ),
    ).toBe(workspace["custom-mine"]);
    expect(
      resolveDefaultProfileForProvider(workspace, "no-such", dp("anthropic")),
    ).toBeUndefined();
  });

  test("agrees with getEffectiveProfile for the cadet default provider", () => {
    for (const key of DEFAULT_PROFILE_KEYS) {
      expect(
        resolveDefaultProfileForProvider(undefined, key, dp("cadet")),
      ).toEqual(getEffectiveProfile(undefined, key));
    }
  });
});

const capturedStringSchema__m1 = z.string();

const cadet = { provider: "cadet" as const };

describe("fallbackProfile pointers on the cadet column", () => {
  test("every default profile's cadet impl points at an existing backup", () => {
    for (const key of DEFAULT_PROFILE_KEYS) {
      const impl = PROFILE_IMPLS[key].cadet;
      expect(impl.fallbackProfile).toBe(FALLBACK_PROFILE_BY_KEY[key]);
      const backup = CODE_DEFAULT_PROFILE_ENTRIES[FALLBACK_PROFILE_BY_KEY[key]];
      expect(backup).toBeDefined();
      expect(backup.provider).toBe("cadet");
      // Single hop: a backup never declares a fallback of its own.
      expect(backup.fallbackProfile).toBeUndefined();
    }
  });

  test("no BYOK or chatgpt column impl carries fallbackProfile", () => {
    for (const key of DEFAULT_PROFILE_KEYS) {
      for (const provider of DEFAULT_PROFILE_PROVIDERS) {
        if (provider === "cadet") {
          continue;
        }
        expect(PROFILE_IMPLS[key][provider].fallbackProfile).toBeUndefined();
      }
      // A default-capable provider without a named matrix column
      // materializes from the shared BYOK templates: no pointer either.
      const entry = resolveDefaultProfileForProvider(undefined, key, {
        provider: "together",
      });
      expect(entry?.fallbackProfile).toBeUndefined();
    }
  });
});

describe("cross-provider rule", () => {
  test("every backup dispatches through a different cloud upstream than its primary", () => {
    for (const key of DEFAULT_PROFILE_KEYS) {
      const primary = CODE_DEFAULT_PROFILE_ENTRIES[key];
      const backup = CODE_DEFAULT_PROFILE_ENTRIES[FALLBACK_PROFILE_BY_KEY[key]];
      const primaryUpstream = getCloudUpstream(
        capturedStringSchema__m1.parse(primary.model),
      );
      const backupUpstream = getCloudUpstream(
        capturedStringSchema__m1.parse(backup.model),
      );
      expect(primaryUpstream).not.toBeNull();
      expect(backupUpstream).not.toBeNull();
      expect(backupUpstream).not.toBe(primaryUpstream);
    }
  });

  test("every backup model is a catalog member of its upstream (liveness-probe coverage)", () => {
    for (const key of BACKUP_PROFILE_KEYS) {
      const model = capturedStringSchema__m1.parse(
        CODE_DEFAULT_PROFILE_ENTRIES[key].model,
      );
      const upstream = getCloudUpstream(model);
      expect(upstream).not.toBeNull();
      expect(
        isModelInCatalog(capturedStringSchema__m1.parse(upstream), model),
      ).toBe(true);
    }
  });
});

describe("managed-column-only scoping", () => {
  test("the cloud column materializes the backups after the primaries", () => {
    const effective = getEffectiveProfilesForProvider(
      LLMSchema.parse({ default: cadet }),
    );
    for (const key of BACKUP_PROFILE_KEYS) {
      expect(effective[key]).toBeDefined();
      expect(effective[key]?.provider).toBe("cadet");
    }
    // The seeder inserts missing managed keys in MANAGED_PROFILE_TEMPLATES
    // order, which is what places backups after the primaries in
    // `profileOrder` presentation.
    expect(Object.keys(MANAGED_PROFILE_TEMPLATES)).toEqual([
      ...DEFAULT_PROFILE_KEYS,
      ...BACKUP_PROFILE_KEYS,
      "jev-managed",
    ]);
  });

  test("a null defaultProvider (pre-defaultProvider install) keeps its backups", () => {
    const effective = getEffectiveProfiles(undefined);
    for (const key of BACKUP_PROFILE_KEYS) {
      expect(effective[key]).toBeDefined();
      expect(
        resolveDefaultProfileForProvider(undefined, key, undefined),
      ).toBeDefined();
    }
  });

  test("a BYOK default provider materializes no backups and no pointers", () => {
    for (const provider of ["anthropic", "openai", "gemini"] as const) {
      const effective = getEffectiveProfilesForProvider(
        LLMSchema.parse({
          default: { provider },
        }),
      );
      for (const key of BACKUP_PROFILE_KEYS) {
        expect(effective[key]).toBeUndefined();
      }
      for (const key of DEFAULT_PROFILE_KEYS) {
        expect(effective[key]?.fallbackProfile).toBeUndefined();
      }
    }
  });

  test("the chatgpt column materializes no backups and no pointers", () => {
    const effective = getEffectiveProfilesForProvider(
      LLMSchema.parse({
        default: { provider: "chatgpt" },
      }),
    );
    for (const key of BACKUP_PROFILE_KEYS) {
      expect(effective[key]).toBeUndefined();
    }
    for (const key of DEFAULT_PROFILE_KEYS) {
      expect(effective[key]?.fallbackProfile).toBeUndefined();
    }
  });

  test("a persisted managed stub does not resurrect a backup off the cloud column", () => {
    // A `config get` -> `config set` round-trip on a cloud install can
    // leave a thin managed stub for a backup in `llm.profiles`
    // The stub is the workspace's slot for
    // a code-owned body, not a profile, so once the column has no body behind
    // it the name must stop being listed rather than resolve to a
    // providerless entry the pickers would offer and `LLMSchema` would
    // reject.
    const workspace: Record<string, ProfileEntry> = {
      "balanced-backup": { provider: "cadet" },
    };
    for (const provider of ["anthropic", "chatgpt"] as const) {
      const effective = getEffectiveProfilesForProvider(
        LLMSchema.parse({
          profiles: workspace,
          default: { provider },
        }),
      );
      expect(effective["balanced-backup"]).toBeUndefined();
      expect(
        resolveDefaultProfileForProvider(workspace, "balanced-backup", {
          provider,
        }),
      ).toBeUndefined();
    }
    // The cloud column still has a body for the stub to stand for.
    expect(
      getEffectiveProfilesForProvider(
        LLMSchema.parse({ profiles: workspace, default: cadet }),
      )["balanced-backup"]?.model,
    ).toBe(CODE_DEFAULT_PROFILE_ENTRIES["balanced-backup"]?.model);
  });

  test("a user-owned entry under a backup name stays listed off the cloud column", () => {
    // Nothing code-owned resolves there, so the entry is simply a profile of
    // that name and keeps its own body.
    const workspace: Record<string, ProfileEntry> = {
      "balanced-backup": {
        provider: "anthropic",
        model: "claude-opus-4-7",
      },
    };
    const effective = getEffectiveProfilesForProvider(
      LLMSchema.parse({
        profiles: workspace,
        default: { provider: "anthropic" },
      }),
    );
    expect(effective["balanced-backup"]?.model).toBe("claude-opus-4-7");
  });
});

describe("effective-profile machinery", () => {
  test("the full effective catalog parses under LLMSchema", () => {
    // Exercises the fallbackProfile superRefine (target exists, no self
    // reference, no mix target, single hop) against the real entries.
    for (const profiles of [
      getEffectiveProfiles(undefined),
      getEffectiveProfilesForProvider(LLMSchema.parse({ default: cadet })),
    ]) {
      const parsed = LLMSchema.parse({
        profiles,
        activeProfile: "balanced",
      });
      for (const key of DEFAULT_PROFILE_KEYS) {
        expect(parsed.profiles[key]?.fallbackProfile).toBe(
          FALLBACK_PROFILE_BY_KEY[key],
        );
      }
    }
  });

  test("a workspace entry never overlays a backup, whatever its source", () => {
    // Backups are code-owned (`CODE_OWNED_PROFILE_NAMES`), so unlike the
    // primaries they take no workspace overlay at all: not the usual
    // label/status/topP whitelist from a cloud stub, and not a user-owned
    // shadow. Disabling a backup through a hand-edited config would strand
    // the primary's fallback exactly when it is needed.
    {
      const workspace: Record<string, ProfileEntry> = {
        "balanced-backup": {
          provider: "cadet",
          label: "My Backup",
          status: "disabled",
          topP: 0.7,
          // Stale content drift on disk must lose to the code default body.
          model: "claude-sonnet-4-6",
          maxTokens: 1,
        },
      };
      const entry = getEffectiveProfile(workspace, "balanced-backup");
      const body = CODE_DEFAULT_PROFILE_ENTRIES["balanced-backup"];
      expect(entry?.label).toBe(body.label);
      expect(entry?.status).toBeUndefined();
      expect(entry?.topP).toBe(body.topP);
      expect(entry?.model).toBe(body.model);
      expect(entry?.maxTokens).toBe(body.maxTokens);
      expect(String(entry?.provider)).toBe("cadet");
    }
  });

  test("backup names are reserved like the other managed defaults", () => {
    for (const key of BACKUP_PROFILE_KEYS) {
      expect(MANAGED_PROFILE_NAMES.has(key)).toBe(true);
    }
  });
});
