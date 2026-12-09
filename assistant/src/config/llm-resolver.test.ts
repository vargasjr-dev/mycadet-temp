import { describe, expect, test } from "bun:test";

import { z } from "zod";

import { resolveModelIntent } from "../providers/model-intents.js";
import { CODE_DEFAULT_PROFILE_ENTRIES } from "./default-profile-catalog.js";
import {
  type ResolutionFallbackReason,
  resolveCallSiteConfig,
  resolveCallSiteConfigWithProfile,
  resolveDefaultProfileKey,
  resolveEffectiveProfileKey,
  resolveSingleRouteProfileKey,
} from "./llm-resolver.js";
import { composeCallSiteTweak, selectWinningProfile } from "./llm-resolver.js";
import { type LLMCallSite, LLMSchema } from "./schemas/llm.js";
import { LLMConfigBase } from "./schemas/llm.js";

// Pins the single-winner call-site resolution semantics. The core selection
// chain (override → active → call-site profile → default intent → anchor) is
// also pinned by llm-resolver-override-or-default.test.ts; this suite covers
// composition, fixtures with user profile shadows, mixes, and provenance.

// Fully-specified call-site fragment. The call-site tweak is applied last in
// the base + winner + tweak composition, so this fragment pins every knob of
// the resolved config regardless of the winning profile.
const fullTweak = {
  provider: "anthropic" as const,
  model: "claude-opus-4-7",
  maxTokens: 64000,
  effort: "max" as const,
  speed: "standard" as const,
  verbosity: "medium" as const,
  temperature: null,
  topP: null,
  thinking: { enabled: true, streamThinking: true },
  contextWindow: {
    enabled: true,
    maxInputTokens: 200000,
    targetBudgetRatio: 0.3,
    compactThreshold: 0.8,
    summaryBudgetRatio: 0.05,
    overflowRecovery: {
      enabled: true,
      safetyMarginRatio: 0.05,
      maxAttempts: 3,
      interactiveLatestTurnCompression: "summarize" as const,
      nonInteractiveLatestTurnCompression: "truncate" as const,
    },
  },
  openrouter: { only: [] },
};

type Fallback = {
  callSite: string;
  requested: string;
  reason: ResolutionFallbackReason;
};

const collect = () => {
  const fallbacks: Fallback[] = [];
  return {
    fallbacks,
    opts: {
      onResolutionFallback: (info: Fallback) => fallbacks.push(info),
    },
  };
};

describe("resolveCallSiteConfig", () => {
  test("a full call-site tweak determines every field of the resolved config", () => {
    const llm = LLMSchema.parse({
      callSites: { mainAgent: fullTweak },
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    // The tweak is the last composition layer, so it wins every field it sets
    // over the winning profile's fragment.
    expect(resolved).toMatchObject(fullTweak);
  });

  test("a single call-site tweak field overrides the winner while siblings survive", () => {
    const llm = LLMSchema.parse({
      callSites: {
        mainAgent: { ...fullTweak, model: "claude-sonnet-4-7" },
      },
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    expect(resolved.model).toBe("claude-sonnet-4-7");
    // Sibling tweak fields are preserved.
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.maxTokens).toBe(64000);
  });

  test("model-only call-site override infers provider from known model owner", () => {
    // The winner resolves through the openai default provider; the tweak's
    // model belongs to anthropic's catalog, so the catalog owner is implied.
    const llm = LLMSchema.parse({
      default: {
        provider: "openai",
      },
      callSites: {
        conversationTitle: {
          model: "claude-haiku-4-5-20251001",
          effort: "low",
        },
      },
    });

    const resolved = resolveCallSiteConfig("conversationTitle", llm);

    expect(resolved.provider).toBe("anthropic");
    expect(resolved.model).toBe("claude-haiku-4-5-20251001");
    expect(resolved.effort).toBe("low");
  });

  test("model-only override of a shared gateway model keeps a vercel-ai-gateway winner", () => {
    // `anthropic/claude-opus-4.8` is listed by both openrouter and
    // vercel-ai-gateway; the winner's provider serves it, so no provider is
    // implied and the winner's provider stands.
    const llm = LLMSchema.parse({
      profiles: {
        gw: {
          provider: "vercel-ai-gateway",
          model: "anthropic/claude-sonnet-4.6",
        },
      },
      callSites: {
        memoryExtraction: { profile: "gw", model: "anthropic/claude-opus-4.8" },
      },
    });

    const resolved = resolveCallSiteConfig("memoryExtraction", llm);

    expect(resolved.provider).toBe("vercel-ai-gateway");
    expect(resolved.model).toBe("anthropic/claude-opus-4.8");
  });

  test("model-only override of a shared gateway model keeps an openrouter winner", () => {
    const llm = LLMSchema.parse({
      profiles: {
        gw: { provider: "openrouter", model: "anthropic/claude-sonnet-4.6" },
      },
      callSites: {
        memoryExtraction: { profile: "gw", model: "anthropic/claude-opus-4.8" },
      },
    });

    const resolved = resolveCallSiteConfig("memoryExtraction", llm);

    expect(resolved.provider).toBe("openrouter");
    expect(resolved.model).toBe("anthropic/claude-opus-4.8");
  });

  test("model-only override of a gateway model with a non-serving winner implies the catalog owner", () => {
    // Anthropic's own catalog uses bare slugs, so it does not serve
    // `anthropic/claude-sonnet-4.6` — the catalog owner (openrouter, the
    // earliest entry listing it) is implied.
    const llm = LLMSchema.parse({
      default: {
        provider: "anthropic",
      },
      callSites: {
        memoryExtraction: { model: "anthropic/claude-sonnet-4.6" },
      },
    });

    const resolved = resolveCallSiteConfig("memoryExtraction", llm);

    expect(resolved.provider).toBe("openrouter");
    expect(resolved.model).toBe("anthropic/claude-sonnet-4.6");
  });

  test("model unique to vercel-ai-gateway implies vercel-ai-gateway", () => {
    const llm = LLMSchema.parse({
      default: {
        provider: "anthropic",
      },
      callSites: {
        memoryExtraction: { model: "openai/gpt-5.5-pro" },
      },
    });

    const resolved = resolveCallSiteConfig("memoryExtraction", llm);

    expect(resolved.provider).toBe("vercel-ai-gateway");
    expect(resolved.model).toBe("openai/gpt-5.5-pro");
  });

  test("unknown model-only override preserves the winner's provider", () => {
    const llm = LLMSchema.parse({
      default: {
        provider: "openai",
      },
      callSites: {
        memoryExtraction: { model: "local-custom-model" },
      },
    });

    const resolved = resolveCallSiteConfig("memoryExtraction", llm);

    expect(resolved.provider).toBe("openai");
    expect(resolved.model).toBe("local-custom-model");
  });

  test("a call-site profile supplies the config; untouched fields fall to schema defaults", () => {
    const llm = LLMSchema.parse({
      profiles: {
        fast: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          speed: "fast",
          effort: "low",
        },
      },
      callSites: {
        memoryExtraction: { profile: "fast" },
      },
    });
    const resolved = resolveCallSiteConfig("memoryExtraction", llm);
    expect(resolved.speed).toBe("fast");
    expect(resolved.effort).toBe("low");
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.model).toBe("claude-opus-4-7");
    // Fields nobody set fall to the code-owned schema defaults.
    expect(resolved.maxTokens).toBe(64000);
    expect(resolved.verbosity).toBe("medium");
  });

  test("site field beats the winning profile (precedence test)", () => {
    const llm = LLMSchema.parse({
      profiles: {
        fast: {
          provider: "anthropic",
          model: "profile-model",
          speed: "fast",
          effort: "low",
        },
      },
      callSites: {
        memoryExtraction: {
          profile: "fast",
          model: "site-model",
          effort: "high",
        },
      },
    });
    const resolved = resolveCallSiteConfig("memoryExtraction", llm);
    // Site-level wins where it sets a value.
    expect(resolved.model).toBe("site-model");
    expect(resolved.effort).toBe("high");
    // The winning profile wins where the site is silent.
    expect(resolved.speed).toBe("fast");
    expect(resolved.provider).toBe("anthropic");
  });

  test("thinking.enabled override does not nuke thinking.streamThinking (deep merge)", () => {
    const llm = LLMSchema.parse({
      callSites: {
        mainAgent: { thinking: { enabled: false } },
      },
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    expect(resolved.thinking.enabled).toBe(false);
    expect(resolved.thinking.streamThinking).toBe(true);
  });

  test("contextWindow.overflowRecovery.maxAttempts override preserves siblings (depth 2 deep merge)", () => {
    const llm = LLMSchema.parse({
      callSites: {
        mainAgent: {
          contextWindow: {
            overflowRecovery: { maxAttempts: 7 },
          },
        },
      },
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    // Overridden leaf at depth 2.
    expect(resolved.contextWindow.overflowRecovery.maxAttempts).toBe(7);
    // Sibling leaves of overflowRecovery survive from the schema-default base.
    expect(resolved.contextWindow.overflowRecovery.enabled).toBe(true);
    expect(resolved.contextWindow.overflowRecovery.safetyMarginRatio).toBe(
      0.05,
    );
    expect(
      resolved.contextWindow.overflowRecovery.interactiveLatestTurnCompression,
    ).toBe("summarize");
    expect(
      resolved.contextWindow.overflowRecovery
        .nonInteractiveLatestTurnCompression,
    ).toBe("truncate");
    // Sibling leaves of contextWindow itself survive.
    expect(resolved.contextWindow.enabled).toBe(true);
    expect(resolved.contextWindow.maxInputTokens).toBe(200000);
    expect(resolved.contextWindow.targetBudgetRatio).toBe(0.3);
  });

  test("a defined-but-unreferenced profile never leaks into the resolved config", () => {
    const llm = LLMSchema.parse({
      default: {
        provider: "anthropic",
      },
      profiles: {
        // Defined but unused — must not leak into the resolved config.
        fast: { speed: "fast", effort: "low" },
      },
      callSites: {
        mainAgent: { temperature: 0.5 },
      },
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    expect(resolved.temperature).toBe(0.5);
    // The unused profile's fields must not appear: `speed` falls to the base
    // and `effort` comes from the winning balanced-intent profile.
    expect(resolved.speed).toBe("standard");
    expect(resolved.effort).toBe("high");
  });

  test("a winning profile's fallbackProfile metadata never leaks into the resolved config", () => {
    const llm = LLMSchema.parse({
      default: {
        provider: "cadet",
      },
      profiles: {
        "quality-optimized": {
          provider: "cadet",
          fallbackProfile: "quality-optimized-backup",
        },
      },
      callSites: {
        memoryExtraction: { profile: "quality-optimized" },
      },
    });
    const resolved = resolveCallSiteConfig("memoryExtraction", llm);
    expect(resolved.model).toBe("gpt-5.6-sol");
    // `fallbackProfile` is ProfileEntry-only metadata, absent from
    // `LLMConfigBase`; the resolved config must not carry the key at all.
    expect(Object.hasOwn(resolved, "fallbackProfile")).toBe(false);
  });

  test("topP defaults to null when no profile or override sets it", () => {
    const llm = LLMSchema.parse({});
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    expect(resolved.topP).toBeNull();
  });

  test("winning-profile topP resolves onto the merged config", () => {
    const llm = LLMSchema.parse({
      profiles: {
        nucleus: { provider: "anthropic", model: "claude-opus-4-7", topP: 0.9 },
      },
      callSites: {
        memoryExtraction: { profile: "nucleus" },
      },
    });
    const resolved = resolveCallSiteConfig("memoryExtraction", llm);
    expect(resolved.topP).toBe(0.9);
  });

  test("returns isolated nested objects (not aliased to the winning profile)", () => {
    // Resolve a call site whose winner supplies nested `thinking` and
    // `contextWindow` fragments. The bug being guarded against would have
    // those nested objects aliased to the profile entry in `llm.profiles`.
    // We resolve once, mutate the returned config's nested objects, then
    // resolve again and verify the second call sees the original values
    // (i.e. the source config was never corrupted).
    const llm = LLMSchema.parse({
      profiles: {
        mine: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: true, streamThinking: true },
          contextWindow: { overflowRecovery: { maxAttempts: 3 } },
        },
      },
      activeProfile: "mine",
    });

    const first = resolveCallSiteConfig("mainAgent", llm);
    expect(first.thinking.enabled).toBe(true);
    expect(first.contextWindow.overflowRecovery.maxAttempts).toBe(3);

    // Mutate the result. If nested objects were aliased into the profile,
    // these writes would silently corrupt the source config.
    first.thinking.enabled = false;
    first.contextWindow.overflowRecovery.maxAttempts = 999;

    // Defensive: the source profile entry should be untouched.
    expect(llm.profiles["mine"]?.thinking?.enabled).toBe(true);
    expect(
      llm.profiles["mine"]?.contextWindow?.overflowRecovery?.maxAttempts,
    ).toBe(3);

    // The real test: resolving the same call site again must see the
    // original profile values, not the mutations applied to `first`.
    const second = resolveCallSiteConfig("mainAgent", llm);
    expect(second.thinking.enabled).toBe(true);
    expect(second.contextWindow.overflowRecovery.maxAttempts).toBe(3);

    // Sanity: the two resolutions must return distinct nested object
    // references — otherwise the mutation on `first` would have been
    // visible on `second` and the previous assertions would have failed,
    // but assert it explicitly so the isolation contract is documented.
    expect(second.thinking).not.toBe(first.thinking);
    expect(second.contextWindow).not.toBe(first.contextWindow);
    expect(second.contextWindow.overflowRecovery).not.toBe(
      first.contextWindow.overflowRecovery,
    );
  });

  test("an unknown call-site profile reference falls through with a report (bypassing superRefine)", () => {
    // Hand-craft an `LLMSchema`-typed object that bypasses validation by
    // referencing a profile that doesn't exist in `profiles`. The schema's
    // `superRefine` would reject this at parse time, so we construct it
    // manually to exercise the resolver's silent fall-through: the missing
    // rung is reported and resolution lands on the code-owned anchor.
    const llm: z.infer<typeof LLMSchema> = {
      profiles: {},
      profileOrder: [],
      callSites: {
        mainAgent: { profile: "nonexistent" },
      },
      profileSession: { defaultTtlSeconds: 1800, maxTtlSeconds: 43200 },
      pricingOverrides: [],
    };
    const { fallbacks, opts } = collect();
    const resolved = resolveCallSiteConfig("mainAgent", llm, opts);
    expect(resolved.model).toBe(
      z.string().parse(CODE_DEFAULT_PROFILE_ENTRIES.balanced.model),
    );
    expect(fallbacks).toContainEqual({
      callSite: "mainAgent",
      requested: "nonexistent",
      reason: "missing",
    });
  });

  test("activeProfile applies for mainAgent when set with no overrideProfile and no callsite", () => {
    const llm = LLMSchema.parse({
      profiles: {
        mine: {
          provider: "anthropic",
          model: "claude-sonnet-4-7",
          effort: "medium",
          verbosity: "low",
        },
      },
      activeProfile: "mine",
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    expect(resolved.effort).toBe("medium");
    expect(resolved.verbosity).toBe("low");
    expect(resolved.model).toBe("claude-sonnet-4-7");
    // The base still shines through where the winner is silent.
    expect(resolved.speed).toBe("standard");
  });

  test("call-site tweak fields apply over the override winner; shadowed profiles contribute nothing", () => {
    const llm = LLMSchema.parse({
      profiles: {
        active: {
          provider: "anthropic",
          model: "active-model",
          effort: "low",
          verbosity: "low",
        },
        override: {
          provider: "anthropic",
          model: "override-model",
          effort: "high",
          speed: "fast",
        },
      },
      callSites: {
        memoryExtraction: { effort: "none" },
      },
      activeProfile: "active",
    });
    const resolved = resolveCallSiteConfig("memoryExtraction", llm, {
      overrideProfile: "override",
    });
    // The call-site tweak is the last composition layer.
    expect(resolved.effort).toBe("none");
    // The override profile is the single winner.
    expect(resolved.model).toBe("override-model");
    expect(resolved.speed).toBe("fast");
    // The active profile is not the winner, so its fields never contribute —
    // verbosity falls to the schema default.
    expect(resolved.verbosity).toBe("medium");
  });

  test("call-site tweak fields apply on top of the override winner regardless of forceOverrideProfile", () => {
    const llm = LLMSchema.parse({
      profiles: {
        forced: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          effort: "high",
        },
      },
      callSites: {
        memoryExtraction: { effort: "none" },
      },
    });
    const plain = resolveCallSiteConfig("memoryExtraction", llm, {
      overrideProfile: "forced",
    });
    const forced = resolveCallSiteConfig("memoryExtraction", llm, {
      overrideProfile: "forced",
      forceOverrideProfile: true,
    });
    // The tweak is the last layer in both cases; force is a no-op.
    expect(plain.effort).toBe("none");
    expect(plain.model).toBe("claude-opus-4-7");
    expect(forced).toEqual(plain);
  });

  test("forceOverrideProfile with a missing profile reference falls through to the call-site profile", () => {
    const llm = LLMSchema.parse({
      profiles: {
        sitep: {
          provider: "anthropic",
          effort: "low",
          model: "claude-haiku-4-5",
        },
      },
      callSites: {
        memoryExtraction: { profile: "sitep" },
      },
    });
    const resolved = resolveCallSiteConfig("memoryExtraction", llm, {
      overrideProfile: "nonexistent",
      forceOverrideProfile: true,
    });
    // The missing reference is inert: the site profile still wins.
    expect(resolved.effort).toBe("low");
    expect(resolved.model).toBe("claude-haiku-4-5");
  });

  test("forceOverrideProfile is a no-op for mainAgent (override already resolves on top)", () => {
    const llm = LLMSchema.parse({
      profiles: {
        active: {
          provider: "anthropic",
          model: "claude-sonnet-4-7",
          effort: "low",
        },
        override: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          effort: "high",
        },
      },
      activeProfile: "active",
    });
    const withForce = resolveCallSiteConfig("mainAgent", llm, {
      overrideProfile: "override",
      forceOverrideProfile: true,
    });
    const withoutForce = resolveCallSiteConfig("mainAgent", llm, {
      overrideProfile: "override",
    });
    expect(withForce).toEqual(withoutForce);
    expect(withForce.effort).toBe("high");
  });

  test("overrideProfile absent leaves the call-site profile as the winner", () => {
    // No `opts` argument at all — the call-site profile wins the chain.
    const llm = LLMSchema.parse({
      profiles: {
        fast: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          speed: "fast",
          effort: "low",
        },
      },
      callSites: {
        memoryExtraction: { profile: "fast" },
      },
    });
    const resolved = resolveCallSiteConfig("memoryExtraction", llm);
    expect(resolved.speed).toBe("fast");
    expect(resolved.effort).toBe("low");
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.model).toBe("claude-opus-4-7");
  });

  test("activeProfile referencing a missing key falls through silently", () => {
    // Hand-craft an `LLMSchema`-typed object that bypasses superRefine —
    // schema validation rejects an unknown `activeProfile` at parse, but the
    // resolver itself must not throw (parity with `overrideProfile`): the
    // missing rung is skipped and resolution lands on the balanced anchor.
    const llm: z.infer<typeof LLMSchema> = {
      profiles: {},
      profileOrder: [],
      callSites: {},
      activeProfile: "nonexistent",
      profileSession: { defaultTtlSeconds: 1800, maxTtlSeconds: 43200 },
      pricingOverrides: [],
    };
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    expect(resolved.model).toBe(
      z.string().parse(CODE_DEFAULT_PROFILE_ENTRIES.balanced.model),
    );
  });

  test("mainAgent activeProfile determines identity when no explicit call-site tweak exists", () => {
    const llm = LLMSchema.parse({
      profiles: {
        balanced: {
          source: "user",
          provider: "openai",
          model: "gpt-5.4",
          maxTokens: 16000,
          contextWindow: { maxInputTokens: 400000 },
        },
      },
      activeProfile: "balanced",
    });

    const resolved = resolveCallSiteConfig("mainAgent", llm);

    expect(resolved.provider).toBe("openai");
    expect(resolved.model).toBe("gpt-5.4");
    expect(resolved.maxTokens).toBe(16000);
    expect(resolved.contextWindow.maxInputTokens).toBe(400000);
  });

  test("mainAgent overrideProfile beats activeProfile", () => {
    const llm = LLMSchema.parse({
      profiles: {
        active: {
          provider: "openai",
          model: "gpt-5.4",
          maxTokens: 16000,
          contextWindow: { maxInputTokens: 400000 },
        },
        pinned: {
          provider: "gemini",
          model: "gemini-2.5-pro",
          maxTokens: 65536,
          contextWindow: { maxInputTokens: 1048576 },
        },
      },
      activeProfile: "active",
    });

    const resolved = resolveCallSiteConfig("mainAgent", llm, {
      overrideProfile: "pinned",
    });

    expect(resolved.provider).toBe("gemini");
    expect(resolved.model).toBe("gemini-2.5-pro");
    expect(resolved.maxTokens).toBe(65536);
    expect(resolved.contextWindow.maxInputTokens).toBe(1048576);
  });

  test("a call site with no explicit config inherits the main agent's profile", () => {
    const llm = LLMSchema.parse({
      profiles: {
        "cost-optimized": {
          source: "user",
          provider: "anthropic",
          model: "claude-haiku-4-5-20251001",
          effort: "low",
        },
      },
      activeProfile: "cost-optimized",
    });
    const resolved = resolveCallSiteConfig("memoryExtraction", llm);
    expect(resolved.model).toBe("claude-haiku-4-5-20251001");
    expect(resolved.effort).toBe("low");
  });

  test("empty-state greeting defaults to the balanced profile", () => {
    const llm = LLMSchema.parse({
      profiles: {
        balanced: {
          source: "user",
          provider: "anthropic",
          model: "claude-sonnet-4-7",
          effort: "medium",
        },
        "cost-optimized": {
          source: "user",
          provider: "anthropic",
          model: "claude-haiku-4-5-20251001",
          effort: "low",
        },
      },
    });

    expect(resolveDefaultProfileKey("emptyStateGreeting", llm)).toBe(
      "balanced",
    );
    const resolved = resolveCallSiteConfig("emptyStateGreeting", llm);
    expect(resolved.model).toBe("claude-sonnet-4-7");
    expect(resolved.effort).toBe("medium");
  });

  test("explicit callSites config overrides CALL_SITE_DEFAULTS", () => {
    const llm = LLMSchema.parse({
      profiles: {
        "cost-optimized": {
          source: "user",
          provider: "anthropic",
          model: "claude-haiku-4-5-20251001",
          effort: "low",
        },
        "quality-optimized": {
          source: "user",
          provider: "anthropic",
          model: "claude-opus-4-7",
          effort: "max",
        },
      },
      callSites: {
        memoryExtraction: { profile: "quality-optimized" },
      },
    });
    const resolved = resolveCallSiteConfig("memoryExtraction", llm);
    expect(resolved.model).toBe("claude-opus-4-7");
    expect(resolved.effort).toBe("max");
  });

  test("BYOK: a disabled managed stub does not block resolution — the default-provider intent wins", () => {
    const llm = LLMSchema.parse({
      profiles: {
        "cost-optimized": { source: "cloud", status: "disabled" },
      },
      default: {
        provider: "openai",
      },
    });
    const resolved = resolveCallSiteConfig("memoryExtraction", llm);
    expect(resolved.provider).toBe("openai");
    expect(resolved.provider_connection).toBe("openai-personal");
    expect(resolved.model).toBe(resolveModelIntent("openai", "cost-optimized"));
  });

  test("BYOK full-workspace: every call site resolves through the default provider, never the cloud connection", () => {
    const byokConfig = LLMSchema.parse({
      profiles: {
        balanced: { source: "cloud", status: "disabled" },
        "cost-optimized": { source: "cloud", status: "disabled" },
        "quality-optimized": { source: "cloud", status: "disabled" },
        "custom-balanced": {
          source: "user",
          provider: "openai",
          model: "gpt-5.5",
          provider_connection: "openai-personal",
        },
      },
      activeProfile: "custom-balanced",
      default: {
        provider: "openai",
      },
    });

    const callSites: LLMCallSite[] = [
      "mainAgent",
      "subagentSpawn",
      "heartbeatAgent",
      "filingAgent",
      "compactionAgent",
      "callAgent",
      "memoryExtraction",
      "memoryConsolidation",
      "memoryRetrieval",
      "memoryRouter",
      "recall",
      "conversationSummarization",
      "commitMessage",
      "conversationTitle",
      "identityIntro",
      "emptyStateGreeting",
      "notificationDecision",
      "interactionClassifier",
      "inference",
    ];

    for (const cs of callSites) {
      const resolved = resolveCallSiteConfig(cs, byokConfig);
      expect(resolved.provider_connection).not.toBe("anthropic-managed");
      expect(resolved.provider).toBe("openai");
    }

    // Profileless call sites inherit the main agent's winner — the user's
    // active profile — so no site resolves to a cloud-intent model.
    const costSite = resolveCallSiteConfig("heartbeatAgent", byokConfig);
    expect(costSite.model).toBe("gpt-5.5");

    // mainAgent uses the user's active profile.
    const balancedSite = resolveCallSiteConfig("mainAgent", byokConfig);
    expect(balancedSite.model).toBe("gpt-5.5");
  });

  test("BYOK: tuning overrides from CALL_SITE_DEFAULTS apply on top of the default-provider winner", () => {
    const byokConfig = LLMSchema.parse({
      profiles: {
        "cost-optimized": { source: "cloud", status: "disabled" },
      },
      default: {
        provider: "openai",
      },
    });

    const resolved = resolveCallSiteConfig("commitMessage", byokConfig);
    expect(resolved.provider).toBe("openai");
    expect(resolved.model).toBe(resolveModelIntent("openai", "cost-optimized"));
    expect(resolved.maxTokens).toBe(120);
    expect(resolved.effort).toBe("low");
    expect(resolved.thinking.enabled).toBe(false);
  });

  test("overrideProfile wins over CALL_SITE_DEFAULTS profile for non-main call sites", () => {
    const llm = LLMSchema.parse({
      profiles: {
        "cost-optimized": {
          source: "user",
          provider: "anthropic",
          model: "claude-haiku-4-5-20251001",
          effort: "low",
        },
        "quality-optimized": {
          source: "user",
          provider: "anthropic",
          model: "claude-opus-4-7",
          effort: "max",
        },
      },
    });
    const resolved = resolveCallSiteConfig("inference", llm, {
      overrideProfile: "quality-optimized",
    });
    expect(resolved.model).toBe("claude-opus-4-7");
    expect(resolved.effort).toBe("max");
  });

  test("a winning profile without provider_connection resolves without one (no stale connection inheritance)", () => {
    // Single-winner selection means nothing outside the winner can supply a
    // provider connection: a profile that omits it resolves without one, and
    // dispatch auto-resolves the connection by provider (JARVIS-861).
    const llm = LLMSchema.parse({
      profiles: {
        fireworks: {
          provider: "fireworks",
          model: "accounts/fireworks/models/kimi-k2p5",
        },
      },
      activeProfile: "fireworks",
    });

    const resolved = resolveCallSiteConfig("mainAgent", llm);

    expect(resolved.provider).toBe("fireworks");
    expect(resolved.provider_connection).toBeUndefined();
  });
});

describe("mix profiles", () => {
  // A mix that routes 80% to `a` (model-a) and 20% to `b` (model-b).
  const mixLlm = LLMSchema.parse({
    profiles: {
      a: { provider: "anthropic", model: "model-a", effort: "low" },
      b: { provider: "anthropic", model: "model-b", effort: "high" },
      ab: {
        mix: [
          { profile: "a", weight: 80 },
          { profile: "b", weight: 20 },
        ],
      },
    },
    activeProfile: "ab",
    // Dereference the same mix from a non-main call site so the
    // cross-call-site agreement test below exercises both deref spots.
    callSites: { memoryExtraction: { profile: "ab" } },
  });

  test("same seed resolves to the same arm (stable across calls)", () => {
    const first = resolveCallSiteConfig("mainAgent", mixLlm, {
      selectionSeed: "conv-1",
    });
    const second = resolveCallSiteConfig("mainAgent", mixLlm, {
      selectionSeed: "conv-1",
    });
    expect(first.model).toBe(second.model);
    expect(["model-a", "model-b"]).toContain(first.model);
    // The chosen arm's other fields flow through; the other arm's don't.
    if (first.model === "model-a") {
      expect(first.effort).toBe("low");
    } else {
      expect(first.effort).toBe("high");
    }
  });

  test("config and profile attribution share one mix selection", () => {
    const selectedArms: string[] = [];
    const resolved = resolveCallSiteConfigWithProfile("mainAgent", mixLlm, {
      onMixSelected: ({ chosenProfile }) => {
        selectedArms.push(chosenProfile);
      },
    });

    expect(resolved.profileName).toBe("ab");
    expect(selectedArms).toHaveLength(1);
    expect(resolved.config.model).toBe(
      selectedArms[0] === "a" ? "model-a" : "model-b",
    );
  });

  test("resolveSingleRouteProfileKey names standard winners and refuses mixes", () => {
    // The mix's arm is picked per conversation and can differ from any
    // post-hoc recomputation, so the outer mix key must never be used as a
    // single-route attribution scope.
    expect(resolveSingleRouteProfileKey("mainAgent", mixLlm)).toBeUndefined();
    expect(
      resolveSingleRouteProfileKey("mainAgent", mixLlm, {
        overrideProfile: "a",
      }),
    ).toBe("a");
    // An unusable override falls through to the active mix, which still
    // refuses to name a route.
    expect(
      resolveSingleRouteProfileKey("mainAgent", mixLlm, {
        overrideProfile: "no-such-profile",
      }),
    ).toBeUndefined();
  });

  test("resolveSingleRouteProfileKey honors the dispatch resolvability predicate", () => {
    // A pin whose provider dispatch cannot resolve (e.g. a force-deleted
    // connection) must not be claimed as a scope: selection falls through to
    // the active mix exactly as dispatch does, which then refuses to name a
    // route. Without the predicate the stale pin still wins the chain, which
    // is why scope callers must pass dispatch's predicate.
    const staleLlm = LLMSchema.parse({
      profiles: {
        a: { provider: "anthropic", model: "model-a" },
        b: { provider: "anthropic", model: "model-b" },
        stale: { provider: "openai", model: "model-s" },
        ab: {
          mix: [
            { profile: "a", weight: 1 },
            { profile: "b", weight: 1 },
          ],
        },
      },
      activeProfile: "ab",
    });
    const openaiForceDeleted = (provider: string) => provider !== "openai";
    expect(
      resolveSingleRouteProfileKey("mainAgent", staleLlm, {
        overrideProfile: "stale",
        isResolvableProvider: openaiForceDeleted,
      }),
    ).toBeUndefined();
    expect(
      resolveSingleRouteProfileKey("mainAgent", staleLlm, {
        overrideProfile: "stale",
      }),
    ).toBe("stale");
  });

  test("all dereference spots in a turn agree for the same seed", () => {
    // mainAgent (mix as activeProfile) and a non-main call site resolving the
    // same mix as its call-site profile must pick the same arm when given the
    // same conversation seed — guards the invariant that every resolver call
    // within a conversation lands on one arm.
    const main = resolveCallSiteConfig("mainAgent", mixLlm, {
      selectionSeed: "conv-xyz",
    });
    const other = resolveCallSiteConfig("memoryExtraction", mixLlm, {
      selectionSeed: "conv-xyz",
    });
    expect(other.model).toBe(main.model);
  });

  test("different seeds split across both arms by weight", () => {
    let aCount = 0;
    let bCount = 0;
    for (let i = 0; i < 400; i++) {
      const resolved = resolveCallSiteConfig("mainAgent", mixLlm, {
        selectionSeed: `conv-${i}`,
      });
      if (resolved.model === "model-a") {
        aCount++;
      } else if (resolved.model === "model-b") {
        bCount++;
      }
    }
    // Both arms must be reachable, and the 80/20 weighting must skew toward
    // `a`. Wide band so the assertion locks weighting without coupling to the
    // exact hash output (deterministic, so never flaky).
    expect(aCount).toBeGreaterThan(bCount);
    expect(bCount).toBeGreaterThan(0);
    expect(aCount).toBeGreaterThan(240); // ~80% of 400 = 320
    expect(aCount).toBeLessThan(390);
  });

  test("relative weights are normalized by their sum ([80,20] ≡ [4,1])", () => {
    const llm2 = LLMSchema.parse({
      profiles: {
        a: { provider: "anthropic", model: "model-a" },
        b: { provider: "anthropic", model: "model-b" },
        ab: {
          mix: [
            { profile: "a", weight: 4 },
            { profile: "b", weight: 1 },
          ],
        },
      },
      activeProfile: "ab",
    });
    for (let i = 0; i < 200; i++) {
      const seed = `conv-${i}`;
      expect(
        resolveCallSiteConfig("mainAgent", llm2, { selectionSeed: seed }).model,
      ).toBe(
        resolveCallSiteConfig("mainAgent", mixLlm, { selectionSeed: seed })
          .model,
      );
    }
  });

  test("mix works as overrideProfile", () => {
    const llm = LLMSchema.parse({
      profiles: {
        a: { provider: "anthropic", model: "model-a" },
        b: { provider: "anthropic", model: "model-b" },
        ab: {
          mix: [
            { profile: "a", weight: 50 },
            { profile: "b", weight: 50 },
          ],
        },
      },
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm, {
      overrideProfile: "ab",
      selectionSeed: "conv-1",
    });
    expect(["model-a", "model-b"]).toContain(resolved.model);
  });

  test("mix works as a call-site profile (non-mainAgent and mainAgent)", () => {
    const llm = LLMSchema.parse({
      profiles: {
        a: { provider: "anthropic", model: "model-a" },
        b: { provider: "anthropic", model: "model-b" },
        ab: {
          mix: [
            { profile: "a", weight: 50 },
            { profile: "b", weight: 50 },
          ],
        },
      },
      callSites: {
        memoryExtraction: { profile: "ab" },
        mainAgent: { profile: "ab" },
      },
    });
    expect(["model-a", "model-b"]).toContain(
      resolveCallSiteConfig("memoryExtraction", llm, { selectionSeed: "c1" })
        .model,
    );
    expect(["model-a", "model-b"]).toContain(
      resolveCallSiteConfig("mainAgent", llm, { selectionSeed: "c1" }).model,
    );
  });

  test("onMixSelected reports the mix name and the chosen arm matching the resolved model", () => {
    const calls: Array<{ mixProfile: string; chosenProfile: string }> = [];
    const resolved = resolveCallSiteConfig("mainAgent", mixLlm, {
      selectionSeed: "conv-1",
      onMixSelected: (info) => calls.push(info),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].mixProfile).toBe("ab");
    expect(["a", "b"]).toContain(calls[0].chosenProfile);
    expect(resolved.model).toBe(
      calls[0].chosenProfile === "a" ? "model-a" : "model-b",
    );
  });

  test("no seed falls back to random selection without throwing (both arms reachable)", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      seen.add(resolveCallSiteConfig("mainAgent", mixLlm).model);
    }
    expect(seen.has("model-a")).toBe(true);
    expect(seen.has("model-b")).toBe(true);
  });
});

describe("mix validation (LLMSchema.superRefine)", () => {
  const base = {
    profiles: {
      a: { model: "model-a" },
      b: { model: "model-b" },
    },
  };

  test("valid mix parses cleanly", () => {
    expect(() =>
      LLMSchema.parse({
        ...base,
        profiles: {
          ...base.profiles,
          ab: {
            mix: [
              { profile: "a", weight: 80 },
              { profile: "b", weight: 20 },
            ],
          },
        },
      }),
    ).not.toThrow();
  });

  test("rejects a mix referencing an undefined profile", () => {
    expect(() =>
      LLMSchema.parse({
        ...base,
        profiles: {
          ...base.profiles,
          ab: {
            mix: [
              { profile: "a", weight: 1 },
              { profile: "ghost", weight: 1 },
            ],
          },
        },
      }),
    ).toThrow(/not defined in llm\.profiles/);
  });

  test("rejects a nested mix (arm references another mix)", () => {
    expect(() =>
      LLMSchema.parse({
        ...base,
        profiles: {
          ...base.profiles,
          ab: {
            mix: [
              { profile: "a", weight: 1 },
              { profile: "b", weight: 1 },
            ],
          },
          outer: {
            mix: [
              { profile: "ab", weight: 1 },
              { profile: "a", weight: 1 },
            ],
          },
        },
      }),
    ).toThrow(/cannot be nested/);
  });

  test("rejects a self-referencing mix", () => {
    expect(() =>
      LLMSchema.parse({
        ...base,
        profiles: {
          ...base.profiles,
          ab: {
            mix: [
              { profile: "ab", weight: 1 },
              { profile: "a", weight: 1 },
            ],
          },
        },
      }),
    ).toThrow(/cannot reference itself/);
  });

  test("rejects a mix that also sets a config field", () => {
    expect(() =>
      LLMSchema.parse({
        ...base,
        profiles: {
          ...base.profiles,
          ab: {
            model: "model-c",
            mix: [
              { profile: "a", weight: 1 },
              { profile: "b", weight: 1 },
            ],
          },
        },
      }),
    ).toThrow(/cannot also set/);
  });

  test("rejects a mix with fewer than two arms", () => {
    expect(() =>
      LLMSchema.parse({
        ...base,
        profiles: {
          ...base.profiles,
          ab: { mix: [{ profile: "a", weight: 1 }] },
        },
      }),
    ).toThrow();
  });

  test("rejects a non-positive arm weight", () => {
    expect(() =>
      LLMSchema.parse({
        ...base,
        profiles: {
          ...base.profiles,
          ab: {
            mix: [
              { profile: "a", weight: 0 },
              { profile: "b", weight: 1 },
            ],
          },
        },
      }),
    ).toThrow();
  });
});

describe("resolveDefaultProfileKey", () => {
  test("mainAgent returns activeProfile when set and enabled", () => {
    const llm = LLMSchema.parse({
      profiles: {
        balanced: { provider: "anthropic", model: "claude-sonnet-4-7" },
        gemini: { provider: "gemini", model: "gemini-2.5-pro" },
      },
      activeProfile: "gemini",
    });
    expect(resolveDefaultProfileKey("mainAgent", llm)).toBe("gemini");
  });

  test("mainAgent falls back to the call-site intent when activeProfile is unset", () => {
    const llm = LLMSchema.parse({
      profiles: {
        balanced: { provider: "anthropic", model: "claude-sonnet-4-7" },
      },
    });
    // mainAgent's CALL_SITE_DEFAULTS profile is `balanced`.
    expect(resolveDefaultProfileKey("mainAgent", llm)).toBe("balanced");
  });

  test("mainAgent falls back to the call-site intent when activeProfile points to a missing profile", () => {
    const llm = LLMSchema.parse({
      profiles: {
        balanced: { provider: "anthropic", model: "claude-sonnet-4-7" },
      },
    });
    // `LLMSchema.superRefine` rejects unknown `activeProfile` references at
    // config-load time, so this branch is unreachable for a parsed config.
    // Mutate after parse to exercise the resolver's defensive fall-through.
    const mutated = { ...llm, activeProfile: "does-not-exist" };
    expect(resolveDefaultProfileKey("mainAgent", mutated)).toBe("balanced");
  });

  test("mainAgent falls back to the call-site intent when activeProfile is disabled", () => {
    const llm = LLMSchema.parse({
      profiles: {
        balanced: { provider: "anthropic", model: "claude-sonnet-4-7" },
        gemini: {
          provider: "gemini",
          model: "gemini-2.5-pro",
          status: "disabled",
        },
      },
      activeProfile: "gemini",
    });
    expect(resolveDefaultProfileKey("mainAgent", llm)).toBe("balanced");
  });

  test("non-mainAgent inherits the main agent's active profile", () => {
    const llm = LLMSchema.parse({
      profiles: {
        balanced: { provider: "anthropic", model: "claude-sonnet-4-7" },
        "cost-optimized": { provider: "openai", model: "gpt-5-mini" },
        gemini: { provider: "gemini", model: "gemini-2.5-pro" },
      },
      activeProfile: "gemini",
    });
    // filingAgent ships no profile of its own — the chat model is the default.
    expect(resolveDefaultProfileKey("filingAgent", llm)).toBe("gemini");
  });

  test("a disabled managed default stub does not divert the key to custom-*", () => {
    // The main agent's anchor is code-owned: a legacy disabled stub is
    // overridden by the catalog body, and the user-mutable custom-* clone
    // never captures the call site.
    const llm = LLMSchema.parse({
      profiles: {
        "cost-optimized": { source: "cloud", status: "disabled" },
        "custom-cost-optimized": {
          provider: "openai",
          model: "gpt-5-mini",
        },
      },
    });
    expect(resolveDefaultProfileKey("filingAgent", llm)).toBe("balanced");
  });

  test("mainAgent returns the mix key (not an arm) when activeProfile is a mix", () => {
    const llm = LLMSchema.parse({
      profiles: {
        a: { provider: "anthropic", model: "model-a" },
        b: { provider: "anthropic", model: "model-b" },
        ab: {
          mix: [
            { profile: "a", weight: 1 },
            { profile: "b", weight: 1 },
          ],
        },
      },
      activeProfile: "ab",
    });
    expect(resolveDefaultProfileKey("mainAgent", llm)).toBe("ab");
  });

  test("mainAgent falls back to the call-site intent when the mix activeProfile is disabled", () => {
    const llm = LLMSchema.parse({
      profiles: {
        balanced: { provider: "anthropic", model: "claude-sonnet-4-7" },
        a: { provider: "anthropic", model: "model-a" },
        b: { provider: "anthropic", model: "model-b" },
        ab: {
          status: "disabled",
          mix: [
            { profile: "a", weight: 1 },
            { profile: "b", weight: 1 },
          ],
        },
      },
      activeProfile: "ab",
    });
    expect(resolveDefaultProfileKey("mainAgent", llm)).toBe("balanced");
  });
});

describe("resolveEffectiveProfileKey", () => {
  const llm = LLMSchema.parse({
    profiles: {
      balanced: { provider: "anthropic", model: "claude-sonnet-4-7" },
      "cost-optimized": { provider: "openai", model: "gpt-5-mini" },
      pinned: { provider: "gemini", model: "gemini-2.5-pro" },
    },
    activeProfile: "balanced",
  });

  test("mainAgent: override wins over active", () => {
    expect(
      resolveEffectiveProfileKey("mainAgent", llm, {
        overrideProfile: "pinned",
      }),
    ).toBe("pinned");
  });

  test("mainAgent: active wins when no override", () => {
    expect(resolveEffectiveProfileKey("mainAgent", llm)).toBe("balanced");
  });

  test("non-mainAgent: pinned override wins over the call-site intent", () => {
    expect(
      resolveEffectiveProfileKey("filingAgent", llm, {
        overrideProfile: "pinned",
      }),
    ).toBe("pinned");
  });

  test("non-mainAgent: inherits the main agent's active profile when no override", () => {
    // filingAgent ships no profile — the chat model is the default.
    expect(resolveEffectiveProfileKey("filingAgent", llm)).toBe("balanced");
  });

  test("non-mainAgent: the override outranks an explicit call-site profile (forced or not)", () => {
    // The override is the first rung of the selection chain on every call
    // site; `forceOverrideProfile` is a no-op.
    const withSite = LLMSchema.parse({
      ...llm,
      callSites: { filingAgent: { profile: "cost-optimized" } },
    });
    expect(
      resolveEffectiveProfileKey("filingAgent", withSite, {
        overrideProfile: "pinned",
      }),
    ).toBe("pinned");
    expect(
      resolveEffectiveProfileKey("filingAgent", withSite, {
        overrideProfile: "pinned",
        forceOverrideProfile: true,
      }),
    ).toBe("pinned");
  });
});

describe("resolveCallSiteConfig logitBias provenance", () => {
  const kimi = "accounts/fireworks/models/kimi-k2p6";

  test("forwards logitBias from the active profile that opted in", () => {
    const llm = LLMSchema.parse({
      profiles: {
        "balanced-economy": {
          provider: "fireworks",
          model: kimi,
          logitBias: "suppress-cjk",
        },
      },
      activeProfile: "balanced-economy",
    });
    expect(resolveCallSiteConfig("mainAgent", llm).logitBias).toBe(
      "suppress-cjk",
    );
  });

  test("an override profile that omits logitBias clears it", () => {
    // Active profile opts in, but a pinned (override) Kimi profile did not —
    // the override must not inherit suppress-cjk just because it resolves to
    // Fireworks.
    const llm = LLMSchema.parse({
      profiles: {
        "balanced-economy": {
          provider: "fireworks",
          model: kimi,
          logitBias: "suppress-cjk",
        },
        "my-kimi": { provider: "fireworks", model: kimi },
      },
      activeProfile: "balanced-economy",
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm, {
      overrideProfile: "my-kimi",
    });
    expect(resolved.logitBias).toBeUndefined();
  });

  test("does not leak the active profile's logitBias into a call site's own profile", () => {
    // For non-main call sites the call-site profile wins; since it didn't opt
    // in, the active profile's preset must not bleed through.
    const llm = LLMSchema.parse({
      profiles: {
        "balanced-economy": {
          provider: "fireworks",
          model: kimi,
          logitBias: "suppress-cjk",
        },
        plain: { provider: "anthropic", model: "claude-opus-4-7" },
      },
      activeProfile: "balanced-economy",
      callSites: { memoryExtraction: { profile: "plain" } },
    });
    expect(
      resolveCallSiteConfig("memoryExtraction", llm).logitBias,
    ).toBeUndefined();
  });
});

describe("resolveCallSiteConfig sampling-param provenance (temperature / top_p)", () => {
  // Mirrors production: the user's `balanced` profile carries `topP: 0.95` (a
  // MiniMax tuning), while background call sites resolve to the Anthropic
  // `cost-optimized` profile. A cross-profile leak would put the balanced
  // profile's `top_p` onto those Anthropic requests.
  const balancedActive = LLMSchema.parse({
    profiles: {
      balanced: {
        provider: "together",
        model: "MiniMaxAI/MiniMax-M3",
        topP: 0.95,
      },
      "cost-optimized": {
        provider: "anthropic",
        model: "claude-haiku-4-5-20251001",
        effort: "low",
        thinking: { enabled: false },
      },
    },
    activeProfile: "balanced",
  });

  test("active profile's top_p does not leak into a profile-pinned call site", () => {
    const llm = LLMSchema.parse({
      profiles: {
        balanced: {
          provider: "together",
          model: "MiniMaxAI/MiniMax-M3",
          topP: 0.95,
        },
        "cost-optimized": {
          provider: "anthropic",
          model: "claude-haiku-4-5-20251001",
        },
      },
      activeProfile: "balanced",
      callSites: { memoryExtraction: { profile: "cost-optimized" } },
    });
    const resolved = resolveCallSiteConfig("memoryExtraction", llm);
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.model).toBe("claude-haiku-4-5-20251001");
    // balanced is not the winner here, so its top_p must not ride along onto
    // the Anthropic request.
    expect(resolved.topP).toBeNull();
  });

  test("homeGreeting / commitMessage keep call-site temperature with the inherited winner's top_p", () => {
    const greeting = resolveCallSiteConfig("homeGreeting", balancedActive);
    expect(greeting.model).toBe("MiniMaxAI/MiniMax-M3");
    // Per-call-site temperature from CALL_SITE_DEFAULTS survives the
    // inheritance.
    expect(greeting.temperature).toBe(0.7);
    // The inherited winner's top_p applies — profile and sampling come from
    // one winner, so they are coherent by construction.
    expect(greeting.topP).toBe(0.95);

    const commit = resolveCallSiteConfig("commitMessage", balancedActive);
    expect(commit.temperature).toBe(0.2);
    expect(commit.topP).toBe(0.95);
  });

  test("a profile-less call site anchors on the balanced intent, which the user's shadow implements (provider AND sampling)", () => {
    // `workflowLeaf` pins no profile, so it anchors on the balanced intent —
    // here implemented by the user's own `balanced` shadow, which supplies
    // provider/model and its own (coherent, same-provider) sampling.
    const resolved = resolveCallSiteConfig("workflowLeaf", balancedActive);
    expect(resolved.provider).toBe("together");
    expect(resolved.model).toBe("MiniMaxAI/MiniMax-M3");
    expect(resolved.topP).toBe(0.95);
  });

  test("mainAgent keeps the active profile's top_p (balanced wins there)", () => {
    const resolved = resolveCallSiteConfig("mainAgent", balancedActive);
    expect(resolved.model).toBe("MiniMaxAI/MiniMax-M3");
    expect(resolved.topP).toBe(0.95);
  });

  test("an explicit call-site temperature override still wins over the winning profile", () => {
    const llm = LLMSchema.parse({
      profiles: {
        nucleus: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          topP: 0.9,
          temperature: 0.1,
        },
      },
      callSites: { memoryExtraction: { profile: "nucleus", temperature: 0.5 } },
    });
    const resolved = resolveCallSiteConfig("memoryExtraction", llm);
    // Call-site override wins for the field it sets.
    expect(resolved.temperature).toBe(0.5);
    // The winning profile's top_p (no call-site override) still applies.
    expect(resolved.topP).toBe(0.9);
  });

  test("an override winner that omits top_p clears a shadowed profile's top_p", () => {
    // The override profile wins and omits top_p, so balanced's 0.95 must not
    // survive — only the single winner contributes sampling.
    const llm = LLMSchema.parse({
      profiles: {
        balanced: {
          provider: "together",
          model: "MiniMaxAI/MiniMax-M3",
          topP: 0.95,
        },
        plain: { provider: "anthropic", model: "claude-opus-4-7" },
      },
      activeProfile: "balanced",
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm, {
      overrideProfile: "plain",
    });
    expect(resolved.model).toBe("claude-opus-4-7");
    expect(resolved.topP).toBeNull();
  });

  test("an explicit call-site temperature survives an override winner silent on sampling", () => {
    const llm = LLMSchema.parse({
      profiles: {
        sitep: { provider: "anthropic", model: "claude-haiku-4-5-20251001" },
        forced: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          effort: "high",
        },
      },
      callSites: {
        memoryExtraction: {
          profile: "sitep",
          temperature: 0.7,
          maxTokens: 1000,
        },
      },
    });
    const resolved = resolveCallSiteConfig("memoryExtraction", llm, {
      overrideProfile: "forced",
      forceOverrideProfile: true,
    });
    // The override profile is the winner for the fields it sets.
    expect(resolved.model).toBe("claude-opus-4-7");
    expect(resolved.effort).toBe("high");
    // It is silent on temperature, so the deliberate call-site value survives —
    // consistent with sibling call-site fields like maxTokens.
    expect(resolved.temperature).toBe(0.7);
    expect(resolved.maxTokens).toBe(1000);
  });

  test("mainAgent: an explicit call-site temperature survives an active profile silent on sampling", () => {
    const llm = LLMSchema.parse({
      profiles: {
        active: { provider: "anthropic", model: "claude-sonnet-4-7" },
      },
      callSites: { mainAgent: { temperature: 0.5 } },
      activeProfile: "active",
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    // The active profile wins the chain but is silent on temperature, so the
    // deliberate call-site value survives.
    expect(resolved.model).toBe("claude-sonnet-4-7");
    expect(resolved.temperature).toBe(0.5);
  });

  test("mainAgent: an explicit call-site temperature tweak applies over the active profile's", () => {
    const llm = LLMSchema.parse({
      profiles: {
        active: {
          provider: "anthropic",
          model: "claude-sonnet-4-7",
          temperature: 0.2,
        },
      },
      callSites: { mainAgent: { temperature: 0.5 } },
      activeProfile: "active",
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    // The call-site tweak is the last composition layer on every call site,
    // so its explicit temperature wins over the winner's.
    expect(resolved.temperature).toBe(0.5);
  });
});

describe("resolveCallSiteConfig — workflowLeaf default", () => {
  test("anchors on the main agent's winner rather than pinning cost-optimized", () => {
    const llm = LLMSchema.parse({
      profiles: {
        "cost-optimized": {
          source: "user",
          provider: "anthropic",
          model: "claude-haiku-4-5-20251001",
        },
      },
      default: {
        provider: "anthropic",
      },
    });
    const resolved = resolveCallSiteConfig("workflowLeaf", llm);
    // No pinned profile and no activeProfile → the model comes from the
    // main agent's code-owned balanced anchor, NOT the `cost-optimized`
    // profile.
    expect(resolved.model).toBe(resolveModelIntent("anthropic", "balanced"));
    expect(resolved.model).not.toBe("claude-haiku-4-5-20251001");
    // Call-site tuning still applies.
    expect(resolved.effort).toBe("low");
    expect(resolved.thinking?.enabled).toBe(false);
    // The call site's default key is the main agent's winner now.
    expect(resolveDefaultProfileKey("workflowLeaf", llm)).toBe("balanced");
  });

  test("honors an explicit workflowLeaf call-site override", () => {
    const llm = LLMSchema.parse({
      profiles: {
        cheap: { provider: "anthropic", model: "claude-haiku-4-5-20251001" },
      },
      callSites: { workflowLeaf: { profile: "cheap" } },
    });
    expect(resolveCallSiteConfig("workflowLeaf", llm).model).toBe(
      "claude-haiku-4-5-20251001",
    );
  });

  test("honors a per-call override profile (an explicit per-leaf profile)", () => {
    const llm = LLMSchema.parse({
      profiles: {
        fancy: { provider: "anthropic", model: "claude-sonnet-4-7" },
      },
    });
    expect(
      resolveCallSiteConfig("workflowLeaf", llm, { overrideProfile: "fancy" })
        .model,
    ).toBe("claude-sonnet-4-7");
  });
});

const capturedStringSchema = z.string();

const schemaBase = LLMConfigBase.parse({});

// A materialized (complete) custom profile, as the ensure pass produces.
const completeCustom = {
  source: "user" as const,
  provider: "openai" as const,
  provider_connection: "openai-personal",
  model: "gpt-5.5",
  maxTokens: 9000,
  effort: "high" as const,
  speed: "standard" as const,
  verbosity: "medium" as const,
  temperature: 0.4,
  thinking: { enabled: false, streamThinking: false },
  contextWindow: schemaBase.contextWindow,
  openrouter: { only: [] },
};

const anthropicDp = {
  default: {
    provider: "anthropic" as const,
  },
};

type FallbackInfo = {
  callSite: string;
  requested: string;
  reason: ResolutionFallbackReason;
};

const collectFallbacks = () => {
  const fallbacks: FallbackInfo[] = [];
  return {
    fallbacks,
    opts: {
      onResolutionFallback: (info: FallbackInfo) => fallbacks.push(info),
    },
  };
};

describe("selection chain", () => {
  test("an override pin wins on every call site, forced or not", () => {
    const llm = LLMSchema.parse({
      profiles: { mine: completeCustom },
      callSites: {
        conversationSummarization: { profile: "quality-optimized" },
      },
      ...anthropicDp,
    });
    for (const callSite of [
      "mainAgent",
      "conversationSummarization",
    ] as const) {
      const resolved = resolveCallSiteConfig(callSite, llm, {
        overrideProfile: "mine",
      });
      expect(resolved.model).toBe("gpt-5.5");
      expect(resolved.provider).toBe("openai");
    }
    // forceOverrideProfile is a no-op: same result with and without.
    const forced = resolveCallSiteConfig("conversationSummarization", llm, {
      overrideProfile: "mine",
      forceOverrideProfile: true,
    });
    expect(forced.model).toBe("gpt-5.5");
  });

  test("activeProfile anchors every call site through the main agent", () => {
    const llm = LLMSchema.parse({
      profiles: { mine: completeCustom },
      activeProfile: "mine",
      ...anthropicDp,
    });
    expect(resolveCallSiteConfig("mainAgent", llm).model).toBe("gpt-5.5");
    // A background call site inherits the main agent's winner — the chat
    // model is the single default (Velcro #18).
    const summarized = resolveCallSiteConfig("conversationSummarization", llm);
    expect(summarized.model).toBe("gpt-5.5");
    expect(summarized.provider).toBe("openai");
  });

  test("a call-site profile beats the default intent; the default intent resolves through llm.defaultProvider", () => {
    const llm = LLMSchema.parse({
      profiles: { mine: completeCustom },
      callSites: { conversationSummarization: { profile: "mine" } },
      ...anthropicDp,
    });
    expect(resolveCallSiteConfig("conversationSummarization", llm).model).toBe(
      "gpt-5.5",
    );

    const noPin = LLMSchema.parse(anthropicDp);
    const resolved = resolveCallSiteConfig("conversationSummarization", noPin);
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.provider_connection).toBe("anthropic-personal");
  });

  test("a null defaultProvider falls back to the cadet catalog bodies", () => {
    const llm = LLMSchema.parse({});
    const resolved = resolveCallSiteConfig("conversationSummarization", llm);
    const cadetBody = CODE_DEFAULT_PROFILE_ENTRIES["balanced"]!;
    expect(resolved.model).toBe(capturedStringSchema.parse(cadetBody.model));
    expect(resolved.provider_connection).toBe(cadetBody.provider_connection);
  });
});

describe("fallback and completeness", () => {
  test("a deleted override pin falls back to the call-site default with a report", () => {
    const llm = LLMSchema.parse(anthropicDp);
    const { fallbacks, opts } = collectFallbacks();
    const resolved = resolveCallSiteConfig("conversationSummarization", llm, {
      overrideProfile: "deleted-profile",
      ...opts,
    });
    expect(resolved.provider).toBe("anthropic");
    expect(fallbacks).toEqual([
      {
        callSite: "conversationSummarization",
        requested: "deleted-profile",
        reason: "missing",
      },
    ]);
  });

  test("an incomplete profile never wins a rung and never fills from the base", () => {
    const llm = LLMSchema.parse({
      profiles: { partial: { source: "user", model: "gpt-5.5" } },
      ...anthropicDp,
      activeProfile: "partial",
    });
    const { fallbacks, opts } = collectFallbacks();
    const resolved = resolveCallSiteConfig("mainAgent", llm, opts);
    // The base's schema-default identity must not stand in for "partial":
    // resolution lands on balanced-intent through anthropic.
    expect(resolved.model).not.toBe("gpt-5.5");
    expect(resolved.provider).toBe("anthropic");
    expect(fallbacks[0]).toEqual({
      callSite: "mainAgent",
      requested: "partial",
      reason: "incomplete",
    });
  });

  test("a disabled profile reports 'disabled' and falls through", () => {
    const llm = LLMSchema.parse({
      profiles: { mine: { ...completeCustom, status: "disabled" } },
      ...anthropicDp,
    });
    const { fallbacks, opts } = collectFallbacks();
    resolveCallSiteConfig("mainAgent", llm, {
      overrideProfile: "mine",
      ...opts,
    });
    expect(fallbacks[0]?.reason).toBe("disabled");
  });

  test("no custom-* hop: a drifted custom clone does not capture a background call site", () => {
    const llm = LLMSchema.parse({
      profiles: {
        "cost-optimized": { source: "cloud", status: "disabled" },
        "custom-cost-optimized": { ...completeCustom, model: "gpt-5.4" },
      },
      ...anthropicDp,
    });
    const resolved = resolveCallSiteConfig("conversationSummarization", llm);
    // The catalog intent through the default provider wins — never the
    // user-mutable custom-* clone, and the legacy disabled stub on the
    // default is overridden by the code-owned body.
    expect(resolved.model).not.toBe("gpt-5.4");
    expect(resolved.provider).toBe("anthropic");
  });
});

describe("composeCallSiteTweak", () => {
  // `CallSiteDefaultConfig` supports a shipped `model` (and the provider it
  // implies). No entry sets one today, so these pin the invariant the merge
  // depends on rather than waiting for the first entry that would break it.
  test("a workspace entry owns selection: a shipped model/provider is dropped", () => {
    const tweak = composeCallSiteTweak(
      { model: "shipped-model", provider: "openai", effort: "low" },
      { profile: "mine" },
    );
    expect("model" in tweak).toBe(false);
    expect("provider" in tweak).toBe(false);
    // The shipped tuning still layers in.
    expect(tweak.effort).toBe("low");
  });

  test("with no workspace entry the shipped fragment applies whole", () => {
    const tweak = composeCallSiteTweak(
      { model: "shipped-model", provider: "openai", effort: "low" },
      undefined,
    );
    expect(tweak.model).toBe("shipped-model");
    expect(tweak.provider).toBe("openai");
  });

  test("a workspace provider/model still applies", () => {
    const tweak = composeCallSiteTweak(
      { model: "shipped-model", effort: "low" },
      { provider: "anthropic", model: "chosen-model" },
    );
    expect(tweak.model).toBe("chosen-model");
    expect(tweak.provider).toBe("anthropic");
    expect(tweak.effort).toBe("low");
  });

  test("profile and logitBias never reach the fragment", () => {
    const tweak = composeCallSiteTweak(
      { effort: "low" },
      { profile: "mine", logitBias: "suppress-cjk", maxTokens: 10 },
    );
    expect("profile" in tweak).toBe(false);
    expect("logitBias" in tweak).toBe(false);
    expect(tweak.maxTokens).toBe(10);
  });
});

describe("shipped call-site tuning", () => {
  test("the escalation judge ships no tier and follows the chat model by default", () => {
    const resolved = resolveCallSiteConfig(
      "voiceEscalationJudge",
      LLMSchema.parse({}),
    );

    expect(resolved.provider).toBe("cadet");
    expect(resolved.provider_connection).toBeUndefined();
    expect(resolved.model).toBe(
      capturedStringSchema.parse(CODE_DEFAULT_PROFILE_ENTRIES.balanced.model),
    );
  });

  test("the escalation judge falls through on a BYOK default provider", () => {
    const resolved = resolveCallSiteConfig(
      "voiceEscalationJudge",
      LLMSchema.parse(anthropicDp),
    );

    expect(resolved.provider).toBe("anthropic");
    expect(resolved.model).not.toBe("jev-latest");
  });

  test("a BYOK Jev call-site override replaces the cloud default", () => {
    const llm = LLMSchema.parse({
      ...anthropicDp,
      profiles: {
        jev: {
          ...completeCustom,
          provider: "typesafe",
          provider_connection: "typesafe-personal",
          model: "jev-latest",
        },
      },
      callSites: {
        voiceEscalationJudge: { profile: "jev" },
      },
    });
    const resolved = resolveCallSiteConfig("voiceEscalationJudge", llm);

    expect(resolved.provider).toBe("typesafe");
    expect(resolved.provider_connection).toBe("typesafe-personal");
    expect(resolved.model).toBe("jev-latest");
  });

  // A workspace entry that only repoints the profile must not cost the call
  // site the tuning it ships with. `recall` carries a full set: a token
  // budget, effort, sampling, thinking, and cache posture.
  test("a profile-only entry keeps the shipped tuning and takes the new model", () => {
    const shipped = resolveCallSiteConfig(
      "recall",
      LLMSchema.parse({ profiles: { mine: completeCustom }, ...anthropicDp }),
    );
    const repointed = resolveCallSiteConfig(
      "recall",
      LLMSchema.parse({
        profiles: { mine: completeCustom },
        callSites: { recall: { profile: "mine" } },
        ...anthropicDp,
      }),
    );

    // The pin is what selects the model.
    expect(repointed.model).toBe("gpt-5.5");
    expect(repointed.model).not.toBe(shipped.model);

    // Everything the call site ships with survives the repoint.
    expect(repointed.maxTokens).toBe(4096);
    expect(repointed.effort).toBe("low");
    expect(repointed.temperature).toBe(0);
    expect(repointed.disableCache).toBe(true);
    expect(repointed.thinking.enabled).toBe(false);
    expect(repointed.thinking.streamThinking).toBe(false);
  });

  test("a profile-only entry keeps a shipped nested budget", () => {
    const resolved = resolveCallSiteConfig(
      "memoryRouter",
      LLMSchema.parse({
        profiles: { mine: completeCustom },
        callSites: { memoryRouter: { profile: "mine" } },
        ...anthropicDp,
      }),
    );
    expect(resolved.contextWindow.maxInputTokens).toBe(1000000);
  });

  test("an explicit workspace field beats the shipped one, field by field", () => {
    const resolved = resolveCallSiteConfig(
      "recall",
      LLMSchema.parse({
        profiles: { mine: completeCustom },
        callSites: {
          recall: { profile: "mine", maxTokens: 512, effort: "high" },
        },
        ...anthropicDp,
      }),
    );
    // The two fields the entry names come from the entry.
    expect(resolved.maxTokens).toBe(512);
    expect(resolved.effort).toBe("high");
    // The ones it does not name still come from the shipped tuning.
    expect(resolved.temperature).toBe(0);
    expect(resolved.disableCache).toBe(true);
    expect(resolved.thinking.enabled).toBe(false);
  });

  test("a provider/model entry keeps the shipped tuning too", () => {
    const resolved = resolveCallSiteConfig(
      "recall",
      LLMSchema.parse({
        profiles: { mine: completeCustom },
        callSites: {
          recall: { provider: "openai", model: "gpt-5.5" },
        },
        ...anthropicDp,
      }),
    );
    expect(resolved.model).toBe("gpt-5.5");
    expect(resolved.maxTokens).toBe(4096);
    expect(resolved.effort).toBe("low");
    expect(resolved.disableCache).toBe(true);
  });

  test("a call site with no shipped tuning is unaffected", () => {
    const resolved = resolveCallSiteConfig(
      "conversationSummarization",
      LLMSchema.parse({
        profiles: { mine: completeCustom },
        callSites: { conversationSummarization: { profile: "mine" } },
        ...anthropicDp,
      }),
    );
    expect(resolved.model).toBe("gpt-5.5");
    expect(resolved.maxTokens).toBe(completeCustom.maxTokens);
    expect(resolved.effort).toBe(completeCustom.effort);
  });
});

describe("composition", () => {
  test("base + winner + site-tweak composition (nested tweaks combine leaf-wise)", () => {
    const llm = LLMSchema.parse({
      profiles: { mine: completeCustom },
      callSites: {
        conversationSummarization: {
          profile: "mine",
          maxTokens: 1234,
          thinking: { enabled: true },
        },
      },
      ...anthropicDp,
    });
    const resolved = resolveCallSiteConfig("conversationSummarization", llm);
    expect(resolved.model).toBe("gpt-5.5");
    expect(resolved.maxTokens).toBe(1234);
    // Tweak's nested leaf merges into the winner's thinking without wiping
    // siblings.
    expect(resolved.thinking.enabled).toBe(true);
    expect(resolved.thinking.streamThinking).toBe(false);
    // Fields nobody set fall to the code-owned schema defaults.
    expect(resolved.verbosity).toBe(schemaBase.verbosity);
  });

  test("winner sampling applies; tweak sampling overrides; tweak logitBias is ignored", () => {
    const llm = LLMSchema.parse({
      profiles: { mine: { ...completeCustom, logitBias: "suppress-cjk" } },
      callSites: {
        conversationSummarization: {
          profile: "mine",
          temperature: 0.9,
          logitBias: "suppress-cjk",
        },
      },
      ...anthropicDp,
    });
    const withTweak = resolveCallSiteConfig("conversationSummarization", llm);
    expect(withTweak.temperature).toBe(0.9);
    expect(withTweak.logitBias).toBe("suppress-cjk"); // from the winner

    const noBias = LLMSchema.parse({
      profiles: { mine: completeCustom },
      callSites: {
        conversationSummarization: {
          profile: "mine",
          logitBias: "suppress-cjk",
        },
      },
      ...anthropicDp,
    });
    const resolved = resolveCallSiteConfig("conversationSummarization", noBias);
    expect(resolved.temperature).toBe(0.4); // winner's own
    expect(resolved.logitBias).toBeUndefined(); // tweak bias never applies
  });

  test("a direct call-site model override implies its catalog provider and drops the winner's connection", () => {
    const llm = LLMSchema.parse({
      profiles: { mine: completeCustom },
      callSites: {
        conversationSummarization: {
          profile: "mine",
          model: "claude-haiku-4-5-20251001",
        },
      },
      ...anthropicDp,
    });
    const resolved = resolveCallSiteConfig("conversationSummarization", llm);
    expect(resolved.model).toBe("claude-haiku-4-5-20251001");
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.provider_connection).toBeUndefined();
  });

  test("a provider-pinning tweak over the cadet default keeps the cloud routing", () => {
    const llm = LLMSchema.parse({
      callSites: {
        conversationSummarization: {
          provider: "anthropic",
          model: "claude-opus-4-6",
        },
      },
      default: {
        provider: "cadet",
      },
    });
    const resolved = resolveCallSiteConfig("conversationSummarization", llm);
    // The tweak wins the fields it sets; the identity winner contributes its
    // routing through the provider-agnostic cloud connection.
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.model).toBe("claude-opus-4-6");
    expect(resolved.provider_connection).toBe("cadet");
  });

  test("a model-only tweak on the cadet default keeps the identity provider", () => {
    const llm = LLMSchema.parse({
      callSites: {
        conversationSummarization: { model: "claude-haiku-4-5-20251001" },
      },
      default: {
        provider: "cadet",
      },
    });
    const resolved = resolveCallSiteConfig("conversationSummarization", llm);
    // provider "cadet" + the tweaked model is the complete dispatch shape:
    // the upstream derives from the model, no connection stamp needed.
    expect(resolved.provider).toBe("cadet");
    expect(resolved.provider_connection).toBeUndefined();
  });

  test("profileless call sites inherit the main agent's winner plus their tweaks", () => {
    const llm = LLMSchema.parse(anthropicDp);
    const resolved = resolveCallSiteConfig("workflowLeaf", llm);
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.provider_connection).toBe("anthropic-personal");
    expect(resolved.effort).toBe("low");
    expect(resolved.thinking.enabled).toBe(false);
    expect(resolveDefaultProfileKey("workflowLeaf", llm)).toBe("balanced");
  });
});

describe("mix profiles", () => {
  const mixLlm = () =>
    LLMSchema.parse({
      profiles: {
        a: { ...completeCustom, model: "gpt-5.5" },
        b: { ...completeCustom, model: "gpt-5.4" },
        ab: {
          source: "user",
          mix: [
            { profile: "a", weight: 1 },
            { profile: "b", weight: 1 },
          ],
        },
      },
      ...anthropicDp,
    });

  test("a mix expands to a seeded arm and the same seed always picks the same arm", () => {
    const llm = mixLlm();
    const first = resolveCallSiteConfig("mainAgent", llm, {
      overrideProfile: "ab",
      selectionSeed: "conversation-1",
    });
    for (let i = 0; i < 5; i++) {
      const again = resolveCallSiteConfig("mainAgent", llm, {
        overrideProfile: "ab",
        selectionSeed: "conversation-1",
      });
      expect(again.model).toBe(first.model);
    }
    expect(["gpt-5.5", "gpt-5.4"]).toContain(first.model);
  });

  test("selectWinningProfile reports the mix's own name as the winner", () => {
    const llm = mixLlm();
    const selection = selectWinningProfile("mainAgent", llm, {
      overrideProfile: "ab",
      selectionSeed: "conversation-1",
    });
    expect(selection.profileName).toBe("ab");
    expect(selection.source).toBe("override");
    expect(["gpt-5.5", "gpt-5.4"]).toContain(
      capturedStringSchema.parse(selection.entry?.model),
    );
  });
});

describe("resolveDefaultProfileKey", () => {
  test("mainAgent: activeProfile, else the balanced anchor; background sites inherit", () => {
    const withActive = LLMSchema.parse({
      profiles: { mine: completeCustom },
      activeProfile: "mine",
      ...anthropicDp,
    });
    expect(resolveDefaultProfileKey("mainAgent", withActive)).toBe("mine");
    const without = LLMSchema.parse(anthropicDp);
    expect(resolveDefaultProfileKey("mainAgent", without)).toBe("balanced");
    // conversationSummarization ships no profile — it reports the main
    // agent's winner.
    expect(resolveDefaultProfileKey("conversationSummarization", without)).toBe(
      "balanced",
    );
  });

  test("an incomplete activeProfile is skipped, not returned", () => {
    const llm = LLMSchema.parse({
      profiles: { partial: { source: "user", model: "gpt-5.5" } },
      activeProfile: "partial",
      ...anthropicDp,
    });
    expect(resolveDefaultProfileKey("mainAgent", llm)).toBe("balanced");
  });
});

describe("explicit default-profile references resolve through the default provider", () => {
  // Regressed failure mode: the cadet column's model ids dispatched to
  // BYOK connections.
  const managedStubs = {
    balanced: { provider: "cadet" as const },
    "cost-optimized": { provider: "cadet" as const },
  };

  test("an override pin to a default key matches the call-site pin resolution", () => {
    const llm = LLMSchema.parse({
      profiles: managedStubs,
      callSites: { conversationSummarization: { profile: "cost-optimized" } },
      ...anthropicDp,
    });
    const pinned = resolveCallSiteConfig("mainAgent", llm, {
      overrideProfile: "cost-optimized",
    });
    // A site pin to the same default key resolves the same body.
    const viaSitePin = resolveCallSiteConfig("conversationSummarization", llm);
    expect(pinned.provider).toBe("anthropic");
    expect(pinned.model).toBe(viaSitePin.model);
    expect(pinned.provider_connection).toBe(viaSitePin.provider_connection);
    expect(pinned.model).not.toBe(
      capturedStringSchema.parse(
        CODE_DEFAULT_PROFILE_ENTRIES["cost-optimized"].model,
      ),
    );
  });

  test("activeProfile set to a default key resolves the default provider's column", () => {
    const llm = LLMSchema.parse({
      profiles: managedStubs,
      activeProfile: "balanced",
      ...anthropicDp,
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.provider_connection).toBe("anthropic-personal");
    expect(resolved.model).not.toBe(
      capturedStringSchema.parse(CODE_DEFAULT_PROFILE_ENTRIES.balanced.model),
    );
  });

  test("a cadet default provider keeps the cadet bodies", () => {
    const llm = LLMSchema.parse({
      profiles: managedStubs,
      default: {
        provider: "cadet",
      },
    });
    const pinned = resolveCallSiteConfig("mainAgent", llm, {
      overrideProfile: "cost-optimized",
    });
    const cadetBody = CODE_DEFAULT_PROFILE_ENTRIES["cost-optimized"];
    expect(pinned.model).toBe(capturedStringSchema.parse(cadetBody.model));
    expect(pinned.provider_connection).toBe(cadetBody.provider_connection);
  });

  test("a mix arm naming a default key expands through the default provider", () => {
    const llm = LLMSchema.parse({
      profiles: {
        ...managedStubs,
        blend: {
          mix: [
            { profile: "cost-optimized", weight: 1 },
            { profile: "cost-optimized", weight: 1 },
          ],
        },
      },
      ...anthropicDp,
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm, {
      overrideProfile: "blend",
      selectionSeed: "seed",
    });
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.model).not.toBe(
      capturedStringSchema.parse(
        CODE_DEFAULT_PROFILE_ENTRIES["cost-optimized"].model,
      ),
    );
  });
});

describe("hatch-era disabled stubs on default keys", () => {
  // Fresh BYOK hatches persist disabled managed stubs.
  const disabledStubs = {
    balanced: { provider: "cadet" as const, status: "disabled" as const },
    "cost-optimized": {
      provider: "cadet" as const,
      status: "disabled" as const,
    },
  };

  test("an override pin to a disabled default stub still resolves the provider's column", () => {
    const llm = LLMSchema.parse({
      profiles: disabledStubs,
      callSites: { conversationSummarization: { profile: "cost-optimized" } },
      ...anthropicDp,
    });
    const pinned = resolveCallSiteConfig("mainAgent", llm, {
      overrideProfile: "cost-optimized",
    });
    const viaSitePin = resolveCallSiteConfig("conversationSummarization", llm);
    expect(pinned.provider).toBe("anthropic");
    expect(pinned.model).toBe(viaSitePin.model);
  });

  test("a call-site pin outranks a disabled activeProfile", () => {
    const llm = LLMSchema.parse({
      profiles: { ...disabledStubs, mine: completeCustom },
      activeProfile: "balanced",
      callSites: { mainAgent: { profile: "mine" } },
      ...anthropicDp,
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm);
    // The pin is rung 2, above activeProfile (rung 3) — and the disabled
    // stub never captures the turn.
    expect(resolved.provider).toBe("openai");
    expect(resolved.model).toBe(completeCustom.model);
  });

  test("a disabled CUSTOM profile is still skipped", () => {
    const { fallbacks, opts } = collectFallbacks();
    const llm = LLMSchema.parse({
      profiles: {
        mine: { ...completeCustom, status: "disabled" as const },
      },
      ...anthropicDp,
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm, {
      ...opts,
      overrideProfile: "mine",
    });
    expect(resolved.model).not.toBe(completeCustom.model);
    expect(fallbacks).toContainEqual({
      callSite: "mainAgent",
      requested: "mine",
      reason: "disabled",
    });
  });
});

describe("user shadows of default keys keep their intent", () => {
  test("a disabled user shadow reports and falls through, not silently the catalog", () => {
    const { fallbacks, opts } = collectFallbacks();
    const llm = LLMSchema.parse({
      profiles: {
        balanced: {
          ...completeCustom,
          status: "disabled" as const,
          model: "gpt-5.4",
        },
      },
      activeProfile: "balanced",
      ...anthropicDp,
    });
    const resolved = resolveCallSiteConfig("mainAgent", llm, opts);
    expect(fallbacks).toContainEqual({
      callSite: "mainAgent",
      requested: "balanced",
      reason: "disabled",
    });
    // The anchor lands on the same intent either way; the report above is
    // what distinguishes fall-through from silent replacement.
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.model).not.toBe("gpt-5.4");
  });

  test("a usable user shadow of a default key wins verbatim", () => {
    const llm = LLMSchema.parse({
      profiles: { balanced: { ...completeCustom, model: "gpt-5.4" } },
      ...anthropicDp,
    });
    const pinned = resolveCallSiteConfig("mainAgent", llm, {
      overrideProfile: "balanced",
    });
    expect(pinned.model).toBe("gpt-5.4");
    expect(pinned.provider).toBe("openai");
  });
});
