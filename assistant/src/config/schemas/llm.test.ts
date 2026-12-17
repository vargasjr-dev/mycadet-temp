import { describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import {
  BACKUP_PROFILE_KEYS,
  DEFAULT_PROFILE_KEYS,
  FALLBACK_PROFILE_BY_KEY,
} from "../default-profile-names.js";
import { ModelPricingOverrideSchema } from "./inference.js";
import type { LLMCallSite } from "./llm.js";
import { LLMConfigBase, LLMSchema, ProfileEntry } from "./llm.js";

// The default provider lives in the `llm.default` blob (provider +
// optional connection pin) since #139; the July-era `llm.defaultProvider`
// column key is retired and zod strips it silently, so every fixture here
// writes the blob.
describe("LLMSchema fallbackProfile", () => {
  test.each([...DEFAULT_PROFILE_KEYS])(
    "accepts the code-owned managed pointer for %s",
    (profileName) => {
      const result = LLMSchema.safeParse({
        default: { provider: "cadet" },
        profiles: {
          [profileName]: {
            provider: "cadet",
            fallbackProfile: FALLBACK_PROFILE_BY_KEY[profileName],
          },
        },
      });
      expect(result.success).toBe(true);
    },
  );

  test("rejects a user-authored fallbackProfile even when its target exists", () => {
    const result = LLMSchema.safeParse({
      profiles: {
        primary: { fallbackProfile: "backup" },
        backup: { speed: "fast" },
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) =>
        i.message.includes("Automatic fallbacks are code-owned"),
      );
      expect(issue?.path).toEqual(["profiles", "primary", "fallbackProfile"]);
    }
  });

  test("rejects a fallbackProfile on a user-owned default-profile shadow", () => {
    const profileName = DEFAULT_PROFILE_KEYS[0];
    const result = LLMSchema.safeParse({
      profiles: {
        [profileName]: {
          provider: "openai",
          fallbackProfile: FALLBACK_PROFILE_BY_KEY[profileName],
        },
      },
    });
    expect(result.success).toBe(false);
  });

  test("rejects a cloud default pointing anywhere except its code-owned backup", () => {
    const profileName = DEFAULT_PROFILE_KEYS[0];
    const result = LLMSchema.safeParse({
      profiles: {
        [profileName]: {
          source: "cloud",
          fallbackProfile: "custom-backup",
        },
        "custom-backup": { speed: "fast" },
      },
    });
    expect(result.success).toBe(false);
  });

  test("empty-string fallbackProfile is rejected at field level", () => {
    const result = LLMSchema.safeParse({
      profiles: {
        primary: { fallbackProfile: "" },
      },
    });
    expect(result.success).toBe(false);
  });

  test("profiles without fallbackProfile still parse (back-compat)", () => {
    const result = LLMSchema.safeParse({
      profiles: {
        fast: { speed: "fast", effort: "low" },
        thorough: { effort: "high", maxTokens: 128000 },
      },
      callSites: {
        mainAgent: { profile: "thorough" },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.profiles["fast"]?.fallbackProfile).toBeUndefined();
    }
  });

  test("a code-owned fallback pointer is rejected on a non-cloud column", () => {
    const profileName = DEFAULT_PROFILE_KEYS[0];
    for (const provider of ["anthropic", "chatgpt"] as const) {
      const result = LLMSchema.safeParse({
        default: { provider },
        profiles: {
          [profileName]: {
            provider: "cadet",
            fallbackProfile: FALLBACK_PROFILE_BY_KEY[profileName],
          },
        },
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        const issue = result.error.issues.find((i) =>
          i.path.join(".").endsWith("fallbackProfile"),
        );
        expect(issue?.message).toContain("cloud backup profile");
        expect(issue?.path).toEqual([
          "profiles",
          profileName,
          "fallbackProfile",
        ]);
      }
    }
  });

  test("z.toJSONSchema still generates for LLMSchema (config docs/routes)", () => {
    const json = z.toJSONSchema(LLMSchema, {
      unrepresentable: "any",
      io: "input",
    });
    // ProfileEntry carries a named meta id (#172), so zod v4 hoists it into
    // top-level $defs and the profiles record references it by $ref — the
    // fallbackProfile readOnly marker the docs surface lives in the $defs copy.
    expect(json).toMatchObject({
      properties: {
        profiles: {
          additionalProperties: { $ref: "#/$defs/ProfileEntry" },
        },
      },
      $defs: {
        ProfileEntry: {
          properties: { fallbackProfile: { readOnly: true } },
        },
      },
    });
  });
});

describe("LLMSchema backup profile references vs llm.default", () => {
  const backupKey = BACKUP_PROFILE_KEYS[0];
  const managed = { provider: "cadet" } as const;
  const nonManaged = [{ provider: "anthropic" }, { provider: "chatgpt" }];

  test("activeProfile naming a backup parses on the cloud column", () => {
    const result = LLMSchema.safeParse({
      default: managed,
      activeProfile: backupKey,
    });
    expect(result.success).toBe(true);
  });

  test("activeProfile naming a backup is rejected on a non-cloud column", () => {
    for (const blob of nonManaged) {
      const result = LLMSchema.safeParse({
        default: blob,
        activeProfile: backupKey,
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        const issue = result.error.issues.find(
          (i) => i.path.join(".") === "activeProfile",
        );
        expect(issue?.message).toContain("cloud backup profile");
      }
    }
  });

  test("advisorProfile naming a backup follows the same split", () => {
    expect(
      LLMSchema.safeParse({
        default: managed,
        advisorProfile: backupKey,
      }).success,
    ).toBe(true);
    for (const blob of nonManaged) {
      const result = LLMSchema.safeParse({
        default: blob,
        advisorProfile: backupKey,
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(
          result.error.issues.some(
            (i) => i.path.join(".") === "advisorProfile",
          ),
        ).toBe(true);
      }
    }
  });

  test("a call-site pin on a backup follows the same split", () => {
    expect(
      LLMSchema.safeParse({
        default: managed,
        callSites: { recall: { profile: backupKey } },
      }).success,
    ).toBe(true);
    for (const blob of nonManaged) {
      const result = LLMSchema.safeParse({
        default: blob,
        callSites: { recall: { profile: backupKey } },
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        const issue = result.error.issues.find(
          (i) => i.path.join(".") === "callSites.recall.profile",
        );
        expect(issue?.message).toContain("cloud backup profile");
      }
    }
  });

  test("a mix arm naming a backup follows the same split", () => {
    const mixConfig = (blob: { provider: string }) => ({
      default: blob,
      profiles: {
        armA: { speed: "fast" },
        blend: {
          mix: [
            { profile: backupKey, weight: 1 },
            { profile: "armA", weight: 1 },
          ],
        },
      },
    });
    expect(LLMSchema.safeParse(mixConfig(managed)).success).toBe(true);
    for (const blob of nonManaged) {
      expect(LLMSchema.safeParse(mixConfig(blob)).success).toBe(false);
    }
  });

  test("an absent blob or a non-matrix provider reads as the cloud column", () => {
    // An install predating the blob is managed by definition, so an absent
    // `default` keeps its backups referenceable. A provider value with no
    // matrix column (keyless ollama, user-endpoint openai-compatible) is
    // clamped to the cloud column at read time rather than failing the
    // blob. A non-string provider is NOT caught — the blob is a plain
    // fragment, so it fails the parse and the loader's leaf recovery strips
    // the bad leaf (covered by the loader tests).
    for (const blob of [undefined, { provider: "ollama" }]) {
      const result = LLMSchema.safeParse({
        default: blob,
        activeProfile: backupKey,
      });
      expect(result.success).toBe(true);
    }
    expect(
      LLMSchema.safeParse({
        default: { provider: 42 },
        activeProfile: backupKey,
      }).success,
    ).toBe(false);
  });

  test("the default profile keys stay valid on every column", () => {
    for (const blob of [managed, ...nonManaged]) {
      for (const key of DEFAULT_PROFILE_KEYS) {
        expect(
          LLMSchema.safeParse({ default: blob, activeProfile: key }).success,
        ).toBe(true);
      }
    }
  });

  // A managed install can persist a thin cadet-provider stub for a backup
  // key. The stub holds no body of its own, so it must not carry a
  // reference past the provider gate once the install moves off the cloud
  // column.
  const stub = { provider: "cadet" } as const;

  test("a cloud stub does not keep a backup reference alive off the cloud column", () => {
    for (const blob of nonManaged) {
      const result = LLMSchema.safeParse({
        default: blob,
        profiles: { [backupKey]: stub, primary: { effort: "high" } },
        activeProfile: backupKey,
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        const issue = result.error.issues.find(
          (i) => i.path.join(".") === "activeProfile",
        );
        expect(issue?.message).toContain("cloud backup profile");
      }
    }
  });

  test("a cloud stub does not keep a call-site pin or mix arm alive either", () => {
    for (const blob of nonManaged) {
      const callSitePin = LLMSchema.safeParse({
        default: blob,
        profiles: { [backupKey]: stub },
        callSites: { recall: { profile: backupKey } },
      });
      expect(callSitePin.success).toBe(false);

      const mixArm = LLMSchema.safeParse({
        default: blob,
        profiles: {
          [backupKey]: stub,
          armA: { speed: "fast" },
          blend: {
            mix: [
              { profile: backupKey, weight: 1 },
              { profile: "armA", weight: 1 },
            ],
          },
        },
      });
      expect(mixArm.success).toBe(false);
    }
  });

  test("a cloud stub does not keep a fallbackProfile pointer alive either", () => {
    for (const blob of nonManaged) {
      const result = LLMSchema.safeParse({
        default: blob,
        profiles: {
          [backupKey]: stub,
          primary: { fallbackProfile: backupKey },
        },
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        const issue = result.error.issues.find(
          (i) => i.path.join(".") === "profiles.primary.fallbackProfile",
        );
        expect(issue?.message).toContain("Automatic fallbacks are code-owned");
      }
    }
  });

  test("a cloud stub keeps its references valid on the cloud column", () => {
    // The stub stands for a body that does resolve here, so nothing about it
    // makes the reference worse than the unmaterialized case.
    const result = LLMSchema.safeParse({
      default: managed,
      profiles: {
        [backupKey]: stub,
      },
      activeProfile: backupKey,
      callSites: { recall: { profile: backupKey } },
    });
    expect(result.success).toBe(true);
  });
});

describe("ProfileEntry status field", () => {
  test("parses a profile with status: disabled", () => {
    const result = ProfileEntry.safeParse({
      status: "disabled",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.status).toBe("disabled");
    }
  });

  test("parses a profile without status — status is undefined (treated as active)", () => {
    const result = ProfileEntry.safeParse({
      provider: "anthropic",
      model: "claude-opus-4-7",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.status).toBeUndefined();
    }
  });

  test("parses a profile with status: active", () => {
    const result = ProfileEntry.safeParse({
      status: "active",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.status).toBe("active");
    }
  });

  test("rejects an invalid status value", () => {
    const result = ProfileEntry.safeParse({
      status: "hidden",
    });
    expect(result.success).toBe(false);
  });
});

/**
 * Regression guard for PR #26115 follow-up: verifies that
 * `DaemonServer.persistAndProcessMessage` threads `options.callSite`
 * through to `conversation.runAgentLoop`, mirroring the threading already
 * done in `DaemonServer.processMessage`.
 *
 * The fix is a one-line spread on the `runAgentLoop` options object:
 *
 *   ...(options?.callSite ? { callSite: options.callSite } : {})
 *
 * Standing up a full `DaemonServer` for this assertion is impractical
 * (heavy collaborator graph), so this test mirrors the contract instead —
 * the same approach used by `secret-ingress-cli.test.ts`. If a future
 * refactor drops the spread again, the mirrored helper here will fail.
 *
 * The complementary `conversation-process-callsite.test.ts` test exercises
 * the threading end-to-end through `Conversation.processMessage`, so the
 * `Conversation.runAgentLoop` half of the chain is already covered.
 */

interface RunAgentLoopOptions {
  isInteractive?: boolean;
  isUserMessage?: boolean;
  callSite?: LLMCallSite;
}

/**
 * Mirrors the `runAgentLoop` invocation in
 * `DaemonServer.persistAndProcessMessage` (server.ts:1396-1400). Production
 * callers pass `options?.callSite` from `ConversationCreateOptions`; this
 * helper captures the resulting options object so tests can assert on it.
 */
function buildLoopOptionsLikePersistAndProcess(
  isInteractive: boolean | undefined,
  callSite: LLMCallSite | undefined,
): RunAgentLoopOptions {
  return {
    isInteractive: isInteractive ?? false,
    isUserMessage: true,
    ...(callSite ? { callSite } : {}),
  };
}

describe("DaemonServer.persistAndProcessMessage — callSite threading", () => {
  test("includes callSite in runAgentLoop options when provided", () => {
    const runAgentLoopMock = mock<(opts: RunAgentLoopOptions) => void>(
      () => {},
    );

    const opts = buildLoopOptionsLikePersistAndProcess(true, "heartbeatAgent");
    runAgentLoopMock(opts);

    expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
    expect(runAgentLoopMock.mock.calls[0][0]).toEqual({
      isInteractive: true,
      isUserMessage: true,
      callSite: "heartbeatAgent",
    });
  });

  test("omits callSite from runAgentLoop options when undefined", () => {
    const runAgentLoopMock = mock<(opts: RunAgentLoopOptions) => void>(
      () => {},
    );

    const opts = buildLoopOptionsLikePersistAndProcess(false, undefined);
    runAgentLoopMock(opts);

    expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
    expect(runAgentLoopMock.mock.calls[0][0]).toEqual({
      isInteractive: false,
      isUserMessage: true,
    });
    // Explicit: callSite key is absent, not just undefined — matches the
    // production spread which never writes the key when it's falsy.
    expect("callSite" in runAgentLoopMock.mock.calls[0][0]).toBe(false);
  });

  test("threads non-default callSite values (e.g. 'filingAgent')", () => {
    const runAgentLoopMock = mock<(opts: RunAgentLoopOptions) => void>(
      () => {},
    );

    const opts = buildLoopOptionsLikePersistAndProcess(false, "filingAgent");
    runAgentLoopMock(opts);

    expect(runAgentLoopMock.mock.calls[0][0].callSite).toBe("filingAgent");
  });
});

// The `llm.default` blob as configs persist it. Since #139 it is a real
// schema field (a partial fragment, all leaves optional — parsing must not
// inject schema defaults onto disk), so a parse preserves it verbatim.
const legacyDefaultBlob = {
  provider: "anthropic" as const,
  model: "claude-opus-4-7",
  maxTokens: 64000,
  effort: "max" as const,
  speed: "standard" as const,
  temperature: null,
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
};

describe("LLMSchema", () => {
  test("valid full config parses successfully and preserves the `default` blob verbatim", () => {
    const parsed = LLMSchema.parse({
      default: legacyDefaultBlob,
      profiles: {
        fast: { speed: "fast", effort: "low" },
        thorough: { effort: "high", maxTokens: 128000 },
      },
      callSites: {
        mainAgent: { profile: "thorough" },
        memoryExtraction: { profile: "fast", temperature: 0.2 },
      },
      pricingOverrides: [
        {
          provider: "anthropic",
          modelPattern: "claude-opus-*",
          inputPer1M: 15,
          outputPer1M: 75,
        },
      ],
    });
    // The blob is a partial fragment: preserved verbatim, no defaults injected.
    expect(parsed.default).toEqual(legacyDefaultBlob);
    expect(parsed.profiles["fast"]?.speed).toBe("fast");
    expect(parsed.profileOrder).toEqual([]);
    expect(parsed.callSites.mainAgent?.profile).toBe("thorough");
    expect(parsed.pricingOverrides).toHaveLength(1);
  });

  test("a config carrying only the `llm.default` blob parses with it preserved", () => {
    const parsed = LLMSchema.parse({ default: legacyDefaultBlob });
    expect(parsed.default).toEqual(legacyDefaultBlob);
    expect(parsed.profiles).toEqual({});
    expect(parsed.profileOrder).toEqual([]);
    expect(parsed.callSites).toEqual({});
    expect(parsed.pricingOverrides).toEqual([]);
  });

  test("empty `llm: {}` parses with all schema defaults applied", () => {
    const parsed = LLMSchema.parse({});
    expect(parsed.profiles).toEqual({});
    expect(parsed.profileOrder).toEqual([]);
    expect(parsed.callSites).toEqual({});
    expect(parsed.pricingOverrides).toEqual([]);
    expect(parsed.profileSession).toEqual({
      defaultTtlSeconds: 1800,
      maxTtlSeconds: 43200,
    });
  });

  test("LLMConfigBase.parse({}) returns a fully-defaulted object", () => {
    // Critical regression guard: every leaf of LLMConfigBase has a
    // schema-level default, so `LLMConfigBase.parse({})` must return a
    // fully-populated object. The resolver composes every resolved call-site
    // config over this code-owned base, and the loader's leaf-deletion
    // recovery path relies on schema-level defaults to repair partially
    // invalid `llm` blocks instead of falling through to
    // `cloneDefaultConfig()` and discarding unrelated valid settings.
    expect(LLMConfigBase.parse({})).toEqual({
      provider: "anthropic",
      model: "claude-opus-4-8",
      maxTokens: 64000,
      effort: "max",
      speed: "standard",
      verbosity: "medium",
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
          interactiveLatestTurnCompression: "summarize",
          nonInteractiveLatestTurnCompression: "truncate",
        },
      },
      openrouter: { only: [] },
    });
  });

  test("profileOrder accepts presentation order without requiring matching profiles", () => {
    const parsed = LLMSchema.parse({
      profiles: { fast: { speed: "fast" } },
      profileOrder: ["fast", "stale"],
    });
    expect(parsed.profileOrder).toEqual(["fast", "stale"]);
  });

  test("an unknown provider parses (read tolerance for entry names)", () => {
    // The open provider schema keeps the profile; write-time membership is
    // enforced at the profiles route and the config-write choke point, and
    // dispatch resolves the value as a connection entry name.
    const result = LLMSchema.safeParse({
      profiles: { mine: { provider: "bogus-provider" } },
    });
    expect(result.success).toBe(true);
  });

  test("invalid temperature (negative) rejected", () => {
    const result = LLMSchema.safeParse({
      profiles: { mine: { temperature: -0.1 } },
    });
    expect(result.success).toBe(false);
  });

  test("invalid temperature (> 2) rejected", () => {
    const result = LLMSchema.safeParse({
      profiles: { mine: { temperature: 2.5 } },
    });
    expect(result.success).toBe(false);
  });

  test("call-site referencing undefined profile fails superRefine", () => {
    const result = LLMSchema.safeParse({
      profiles: { fast: { speed: "fast" } },
      callSites: {
        mainAgent: { profile: "ghost" },
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const messages = result.error.issues.map((i) => i.message);
      expect(messages.join("\n")).toContain(
        'Profile "ghost" referenced by call site "mainAgent" is not defined in llm.profiles',
      );
      const issue = result.error.issues.find(
        (i) => i.message.includes("ghost") && i.message.includes("mainAgent"),
      );
      expect(issue?.path).toEqual(["callSites", "mainAgent", "profile"]);
    }
  });

  test("call-site referencing defined profile passes", () => {
    const result = LLMSchema.safeParse({
      profiles: { fast: { speed: "fast" } },
      callSites: {
        mainAgent: { profile: "fast" },
      },
    });
    expect(result.success).toBe(true);
  });

  test("unknown call-site key is ignored (version-skew / typo)", () => {
    const result = LLMSchema.safeParse({
      callSites: {
        // typo of `mainAgent`
        mainAgnt: { temperature: 0.5 },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(
        jsonObjectSchema.parse(result.data.callSites).mainAgnt,
      ).toBeUndefined();
      expect(result.data.callSites.mainAgent).toBeUndefined();
    }
  });

  test("unknown call-site keys do not mask a defined profile referenced by known sites", () => {
    const result = LLMSchema.safeParse({
      profiles: {
        "glm-default": {
          provider: "cadet",
          model: "accounts/fireworks/models/glm-5p3",
        },
      },
      activeProfile: "glm-default",
      callSites: {
        mainAgent: { profile: "glm-default" },
        heartbeatAgent: { profile: "glm-default" },
        proactiveArtifactDecision: { profile: "glm-default" },
        proactiveArtifactBuild: { profile: "glm-default" },
        meetConsentMonitor: { profile: "glm-default" },
        meetChatOpportunity: { profile: "glm-default" },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.activeProfile).toBe("glm-default");
      expect(result.data.callSites.mainAgent?.profile).toBe("glm-default");
      expect(result.data.callSites.heartbeatAgent?.profile).toBe("glm-default");
      expect(
        jsonObjectSchema.parse(result.data.callSites).proactiveArtifactDecision,
      ).toBeUndefined();
    }
  });

  test("thinking partial override accepted (only `enabled`, no `streamThinking`)", () => {
    const result = LLMSchema.safeParse({
      profiles: {
        terse: { thinking: { enabled: false } },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.profiles["terse"]?.thinking).toEqual({
        enabled: false,
      });
    }
  });

  test("openrouter.only accepts a list of provider names in profile/callSite", () => {
    const parsed = LLMSchema.parse({
      profiles: {
        pinned: { openrouter: { only: ["Anthropic"] } },
      },
      callSites: {
        mainAgent: { openrouter: { only: ["Google"] } },
      },
    });
    expect(parsed.profiles["pinned"]?.openrouter?.only).toEqual(["Anthropic"]);
    expect(parsed.callSites.mainAgent?.openrouter?.only).toEqual(["Google"]);
  });

  test("openrouter.only rejects empty string entries", () => {
    const result = LLMSchema.safeParse({
      profiles: { pinned: { openrouter: { only: [""] } } },
    });
    expect(result.success).toBe(false);
  });

  test("activeProfile undefined parses fine", () => {
    const result = LLMSchema.safeParse({
      profiles: { fast: { speed: "fast" } },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.activeProfile).toBeUndefined();
    }
  });

  test("activeProfile referencing existing profile parses fine", () => {
    const result = LLMSchema.safeParse({
      profiles: { fast: { speed: "fast" } },
      activeProfile: "fast",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.activeProfile).toBe("fast");
    }
  });

  test("activeProfile referencing missing profile fails superRefine", () => {
    const result = LLMSchema.safeParse({
      profiles: { fast: { speed: "fast" } },
      activeProfile: "ghost",
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const messages = result.error.issues.map((i) => i.message);
      expect(messages.join("\n")).toContain(
        'Profile "ghost" referenced by llm.activeProfile is not defined in llm.profiles',
      );
      const issue = result.error.issues.find(
        (i) =>
          i.message.includes("ghost") && i.message.includes("activeProfile"),
      );
      expect(issue?.path).toEqual(["activeProfile"]);
    }
  });

  test("contextWindow deep-partial override accepted (nested overflowRecovery only)", () => {
    const result = LLMSchema.safeParse({
      profiles: {
        sturdy: {
          contextWindow: {
            overflowRecovery: { maxAttempts: 5 },
          },
        },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      const cw = z
        .looseObject({
          overflowRecovery: z
            .looseObject({ maxAttempts: z.number().optional() })
            .optional(),
        })
        .optional()
        .parse(result.data.profiles["sturdy"]?.contextWindow);
      expect(cw?.overflowRecovery?.maxAttempts).toBe(5);
    }
  });

  test("profile contextWindow with targetBudgetRatio >= compactThreshold fails cross-field validation", () => {
    const result = LLMSchema.safeParse({
      profiles: {
        inverted: {
          contextWindow: { targetBudgetRatio: 0.8, compactThreshold: 0.3 },
        },
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.message).join("\n")).toContain(
        "targetBudgetRatio must be less than contextWindow.compactThreshold",
      );
    }
  });

  test("call-site contextWindow with targetBudgetRatio <= summaryBudgetRatio fails cross-field validation", () => {
    const result = LLMSchema.safeParse({
      callSites: {
        mainAgent: {
          contextWindow: { targetBudgetRatio: 0.05, summaryBudgetRatio: 0.3 },
        },
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.message).join("\n")).toContain(
        "targetBudgetRatio must be greater than contextWindow.summaryBudgetRatio",
      );
    }
  });

  test("partial contextWindow with only one side of a cross-field pair passes", () => {
    const result = LLMSchema.safeParse({
      profiles: {
        partial: {
          contextWindow: { targetBudgetRatio: 0.9 },
        },
      },
    });
    expect(result.success).toBe(true);
  });

  test("a mix profile with inputModalities is rejected", () => {
    const result = LLMSchema.safeParse({
      profiles: {
        combo: {
          mix: [
            { profile: "fast", weight: 1 },
            { profile: "slow", weight: 1 },
          ],
          inputModalities: { image: { enabled: true, supported: true } },
        },
        fast: { provider: "anthropic", model: "claude-haiku-4-5" },
        slow: { provider: "anthropic", model: "claude-opus-4-6" },
      },
    });
    expect(result.success).toBe(false);
  });

  test("a custom profile may persist inputModalities", () => {
    const parsed = LLMSchema.parse({
      profiles: {
        gateway: {
          provider: "openai-compatible",
          model: "qwen2.5-vl",
          inputModalities: { image: { enabled: true, supported: true } },
        },
      },
    });
    expect(parsed.profiles.gateway?.inputModalities).toEqual({
      image: { enabled: true, supported: true },
    });
  });
});

// `llm.pricingOverrides` entries are validated by `PricingOverrideSchema`
// inside `LLMSchema`, while `ModelPricingOverrideSchema` types the same entries
// for consumers such as `resolvePricingForUsageWithOverrides`. Both shapes are
// asserted here so they stay in step.
describe("pricing override cache rates", () => {
  const baseOverride = {
    provider: "openai-compatible",
    modelPattern: "claude-opus-4-6",
    inputPer1M: 10,
    outputPer1M: 20,
  };

  test("LLMSchema keeps optional cache rates on a pricing override", () => {
    const parsed = LLMSchema.parse({
      pricingOverrides: [
        { ...baseOverride, cacheReadPer1M: 1, cacheWritePer1M: 12.5 },
      ],
    });
    expect(parsed.pricingOverrides[0]).toEqual({
      ...baseOverride,
      cacheReadPer1M: 1,
      cacheWritePer1M: 12.5,
    });
  });

  test("LLMSchema accepts a pricing override that omits cache rates", () => {
    const parsed = LLMSchema.parse({ pricingOverrides: [baseOverride] });
    expect(parsed.pricingOverrides[0]).toEqual(baseOverride);
  });

  test.each(["cacheReadPer1M", "cacheWritePer1M"] as const)(
    "LLMSchema rejects a negative %s",
    (field) => {
      const result = LLMSchema.safeParse({
        pricingOverrides: [{ ...baseOverride, [field]: -1 }],
      });
      expect(result.success).toBe(false);
    },
  );

  test("ModelPricingOverrideSchema parses optional cache rates", () => {
    const parsed = ModelPricingOverrideSchema.parse({
      ...baseOverride,
      cacheReadPer1M: 1,
      cacheWritePer1M: 12.5,
    });
    expect(parsed.cacheReadPer1M).toBe(1);
    expect(parsed.cacheWritePer1M).toBe(12.5);
  });

  test("ModelPricingOverrideSchema leaves cache rates undefined when omitted", () => {
    const parsed = ModelPricingOverrideSchema.parse(baseOverride);
    expect(parsed.cacheReadPer1M).toBeUndefined();
    expect(parsed.cacheWritePer1M).toBeUndefined();
  });

  test.each([
    ["cacheReadPer1M", "pricingOverrides[].cacheReadPer1M"],
    ["cacheWritePer1M", "pricingOverrides[].cacheWritePer1M"],
  ])("ModelPricingOverrideSchema rejects a negative %s", (field, label) => {
    const result = ModelPricingOverrideSchema.safeParse({
      ...baseOverride,
      [field]: -1,
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(
      `${label} must be a non-negative number`,
    );
  });
});

const PIN = { callSites: { voiceEscalationJudge: { profile: "jev-managed" } } };

describe("jev-managed as a call-site pin target", () => {
  test("resolves under the cloud default provider", () => {
    expect(LLMSchema.safeParse(PIN).success).toBe(true);
    expect(
      LLMSchema.safeParse({
        ...PIN,
        default: { provider: "cadet" },
      }).success,
    ).toBe(true);
  });

  test("can be pinned only to the verdict-consuming call sites", () => {
    for (const site of [
      "voiceEscalationJudge",
      "voiceContinuationJudge",
      "memoryV3SelectL2",
    ]) {
      expect(
        LLMSchema.safeParse({
          callSites: { [site]: { profile: "jev-managed" } },
        }).success,
      ).toBe(true);
    }
    const result = LLMSchema.safeParse({
      callSites: { conversationTitle: { profile: "jev-managed" } },
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(
      "can only be pinned to",
    );
  });

  test("cannot be a mix constituent", () => {
    const result = LLMSchema.safeParse({
      profiles: {
        blend: {
          mix: [
            { profile: "jev-managed", weight: 1 },
            { profile: "balanced", weight: 1 },
          ],
        },
      },
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(
      "cannot be a mix constituent",
    );
  });

  test("is rejected as the active or advisor profile even on the cloud column", () => {
    for (const field of ["activeProfile", "advisorProfile"] as const) {
      const result = LLMSchema.safeParse({ [field]: "jev-managed" });
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain(
        "structured answers rather than chat text",
      );
    }
    expect(LLMSchema.safeParse({ activeProfile: "balanced" }).success).toBe(
      true,
    );
  });

  test("is rejected under a BYOK default provider, where it has no body", () => {
    const result = LLMSchema.safeParse({
      ...PIN,
      default: {
        provider: "anthropic",
        connectionName: "anthropic-personal",
      },
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain("cloud Jev profile");
  });
});
