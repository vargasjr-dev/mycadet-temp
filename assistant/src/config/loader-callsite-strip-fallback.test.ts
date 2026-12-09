import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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

import { resolveCallSiteConfig } from "./llm-resolver.js";
import { getConfig, invalidateConfigCache } from "./loader.js";
import { deepMergeOverwrite } from "./loader.js";

function writeConfig(obj: unknown): void {
  writeFileSync(CONFIG_PATH, JSON.stringify(obj, null, 2) + "\n");
}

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
    if (existsSync(CONFIG_PATH)) {
      rmSync(CONFIG_PATH, { force: true });
    }
    invalidateConfigCache();
  });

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
    expect(config.llm.callSites?.memoryRouter).toEqual({ profile: "balanced" });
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
      { voiceFrontDoor: { profile: "balanced", provider: null, model: null } },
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
