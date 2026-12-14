import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import {
  type AssistantConfig,
  AssistantConfigSchema,
} from "../../../../config/schema.js";
/**
 * Tests for the boot-maintenance helpers in `boot-maintenance.ts`:
 *
 * - `maybeReseedCapabilitiesAfterCloudCredential`: the secrets route calls
 *   this when a cloud-proxy credential lands, to close the first-boot race
 *   where the daemon's startup capability seed (skills + CLI commands) runs
 *   before the cloud provisions the cloud embedding credential — the
 *   seed's embed throws and the synthetic capability pages never reach the
 *   page index. The reseed must fire only when the substrate is active AND the
 *   cloud-proxy prerequisites are now satisfied, so self-hosted / BYOK
 *   assistants (no cloud proxy) are never made to run a doomed embed. When
 *   v3 is live it then enqueues a `memory_v3_maintain` job so v3 picks up the
 *   capability pages immediately instead of waiting out the 6h maintain
 *   backstop.
 *
 * - `maybeRebuildConceptCollection`: reembed-enqueue dedup against an
 *   in-flight `memory_v2_reembed` job.
 *
 * Dynamic-imported collaborators are mocked; `bun:test` isolates
 * `mock.module` per test file. Every collaborator mock is installed at module
 * scope, BEFORE the first import of the module under test, behind swappable
 * delegate objects; tests retarget delegates instead of calling `mock.module`
 * mid-file. This ordering is load-bearing: `mock.module` on a module that has
 * already been evaluated is not reliably re-linked for a subsequent dynamic
 * import across bun versions (CI's bun served the real, cached
 * `qdrant.js` — pulled in via the real `embedding-reconcile.js` import graph —
 * to the first rebuild test even after `mock.module` ran). Module-scope
 * registration means the real collaborators never load at all.
 */

interface TestState {
  seedCallCount: number;
  seedCallOpts: Array<{ throwOnError?: boolean } | undefined>;
  seedShouldReject: Error | null;
  warnCalls: Array<{ obj: unknown; msg: unknown }>;
  infoCalls: Array<{ obj: unknown; msg: unknown }>;
  // Rebuild-gate mocks (drive maybeRebuildConceptCollection).
  ensureCollectionCallCount: number;
  ensureCollectionResult: { migrated: boolean };
  ensureCollectionThrows: Error | null;
  countResult: number;
  listPagesResult: string[];
  enqueueCalls: Array<{ type: string; payload: Record<string, unknown> }>;
  clearSentinelCallCount: number;
  // BM25 corpus-stats rebuild + reseed mocks.
  corpusStatsBuildCount: number;
  corpusStatsThrows: Error | null;
}

const state: TestState = {
  seedCallCount: 0,
  seedCallOpts: [],
  seedShouldReject: null,
  warnCalls: [],
  infoCalls: [],
  ensureCollectionCallCount: 0,
  ensureCollectionResult: { migrated: false },
  ensureCollectionThrows: null,
  countResult: 0,
  listPagesResult: [],
  enqueueCalls: [],
  clearSentinelCallCount: 0,
  corpusStatsBuildCount: 0,
  corpusStatsThrows: null,
};

mock.module("./sparse-bm25.js", () => ({
  rebuildConceptPageCorpusStats: async (): Promise<void> => {
    state.corpusStatsBuildCount += 1;
    if (state.corpusStatsThrows) {
      throw state.corpusStatsThrows;
    }
  },
}));

mock.module("../../../../util/logger.js", () => ({
  getLogger: () => ({
    warn: (obj: unknown, msg: unknown) => {
      state.warnCalls.push({ obj, msg });
    },
    info: (obj: unknown, msg: unknown) => {
      state.infoCalls.push({ obj, msg });
    },
    error: () => {},
    debug: () => {},
  }),
}));

const proxyState = { prereqs: true };
const seedSkill = mock(async (opts?: { throwOnError?: boolean }) => {
  state.seedCallCount++;
  state.seedCallOpts.push(opts);
  if (state.seedShouldReject) {
    throw state.seedShouldReject;
  }
});
const seedCli = mock(async () => {});
const enqueueJob = mock(
  (_type: string, _payload: Record<string, unknown>) => 1,
);

/**
 * Swappable delegates behind the module-scope mocks. A module namespace's
 * export set is fixed at instantiation, so every export is declared up front
 * and `withMocks` retargets the delegates instead of re-installing a mock.
 */
const jobsStoreDelegates: {
  enqueueMemoryJob: (type: string, payload: Record<string, unknown>) => unknown;
  hasActiveJobOfType: (type: string) => boolean;
} = {
  enqueueMemoryJob: enqueueJob,
  hasActiveJobOfType: () => false,
};

const qdrantDelegates: {
  ensureConceptPageCollection: () => Promise<{ migrated: boolean }>;
  countConceptPagePoints: () => Promise<number>;
  clearReembedSentinel: () => Promise<void>;
} = {
  ensureConceptPageCollection: async () => ({ migrated: false }),
  countConceptPagePoints: async () => 0,
  clearReembedSentinel: async () => {},
};

const pageStoreDelegates: {
  hasConceptPages: (workspaceDir: string) => Promise<boolean>;
} = {
  hasConceptPages: async () => true,
};

mock.module("../../../../providers/cloud-proxy/context.js", () => ({
  hasCloudProxyPrereqs: async () => proxyState.prereqs,
}));

// `config/memory-v3-gate.js` is deliberately NOT mocked. It is pure (its only
// import is a type) and it is the predicate under test as much as
// `boot-maintenance.ts` is: the tiers are selected by real config here, so a
// semantics change in `usesConceptPageMemory` / `isMemoryV3Live` fails these
// tests instead of passing against a hand-inlined copy.

mock.module("../../../../persistence/jobs-store.js", () => ({
  enqueueMemoryJob: (type: string, payload: Record<string, unknown>) =>
    jobsStoreDelegates.enqueueMemoryJob(type, payload),
  hasActiveJobOfType: (type: string) =>
    jobsStoreDelegates.hasActiveJobOfType(type),
}));

mock.module("./skill-store.js", () => ({
  seedV2SkillEntries: seedSkill,
}));

mock.module("./cli-command-store.js", () => ({
  seedV2CliCommandEntries: seedCli,
}));

mock.module("./qdrant.js", () => ({
  ensureConceptPageCollection: () =>
    qdrantDelegates.ensureConceptPageCollection(),
  countConceptPagePoints: () => qdrantDelegates.countConceptPagePoints(),
  clearReembedSentinel: () => qdrantDelegates.clearReembedSentinel(),
  dropLegacySkillsCollection: async () => {},
}));

mock.module("./page-store.js", () => ({
  hasConceptPages: (workspaceDir: string) =>
    pageStoreDelegates.hasConceptPages(workspaceDir),
}));

// The real embedding-reconcile statically imports the real `../qdrant.js`
// (among a large daemon graph); mocking it keeps that graph out of the module
// cache entirely. No test here asserts on the reconcile itself — the reseed
// path contains its failures by contract.
mock.module("../../../../daemon/embedding-reconcile.js", () => ({
  reconcileEmbeddingIdentity: async () => {},
}));

const {
  maybeRebuildConceptCollection,
  maybeSeedCapabilitySkills,
  rebuildBm25CorpusStatsAndReseedSkills,
  maybeReseedCapabilitiesAfterCloudCredential,
} = await import("./boot-maintenance.js");

/**
 * Substrate active (or not) via the v2 injection engine, with v3 NOT live:
 * `usesConceptPageMemory` follows `enabled`, `isMemoryV3Live` is false.
 */
function configWithV2(enabled: boolean): AssistantConfig {
  return AssistantConfigSchema.parse({ memory: { v2: { enabled } } });
}

/**
 * Substrate active with memory-v3 as the live injected source — the shape a
 * v3-live assistant actually carries (`v2.enabled` stays set alongside
 * `v3.live`).
 */
function configWithV3(): AssistantConfig {
  return AssistantConfigSchema.parse({
    memory: { v2: { enabled: true }, v3: { live: true } },
  });
}

/** Poll until `m` has been called at least `n` times, or `timeoutMs` elapses. */
async function waitForCalls(
  m: { mock: { calls: unknown[] } },
  n: number,
  timeoutMs = 1000,
): Promise<void> {
  const start = Date.now();
  while (m.mock.calls.length < n && Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(() => {
  seedSkill.mockClear();
  seedCli.mockClear();
  enqueueJob.mockClear();
  proxyState.prereqs = true;
});

describe("maybeReseedCapabilitiesAfterCloudCredential", () => {
  test("reseeds both skill and CLI entries when v2 is enabled and cloud-proxy prereqs are satisfied", async () => {
    proxyState.prereqs = true;

    await maybeReseedCapabilitiesAfterCloudCredential(configWithV2(true));

    expect(seedSkill).toHaveBeenCalledTimes(1);
    expect(seedCli).toHaveBeenCalledTimes(1);
  });

  test("enqueues a v3 maintain pass after reseeding when v3 is live", async () => {
    proxyState.prereqs = true;

    await maybeReseedCapabilitiesAfterCloudCredential(configWithV3());

    expect(enqueueJob).toHaveBeenCalledTimes(1);
    expect(enqueueJob).toHaveBeenCalledWith("memory_v3_maintain", {});
  });

  test("reseeds but does not enqueue a v3 maintain pass when v3 is not live", async () => {
    proxyState.prereqs = true;

    await maybeReseedCapabilitiesAfterCloudCredential(configWithV2(true));

    expect(seedSkill).toHaveBeenCalledTimes(1);
    expect(seedCli).toHaveBeenCalledTimes(1);
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  test("no-op when v2 memory is disabled", async () => {
    await maybeReseedCapabilitiesAfterCloudCredential(configWithV2(false));

    expect(seedSkill).not.toHaveBeenCalled();
    expect(seedCli).not.toHaveBeenCalled();
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  test("no-op for non-cloud assistants (cloud-proxy prereqs not satisfied)", async () => {
    proxyState.prereqs = false;

    await maybeReseedCapabilitiesAfterCloudCredential(configWithV2(true));

    expect(seedSkill).not.toHaveBeenCalled();
    expect(seedCli).not.toHaveBeenCalled();
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  test("swallows a seed failure and still reseeds the other catalog", async () => {
    proxyState.prereqs = true;
    seedSkill.mockImplementationOnce(async () => {
      throw new Error('Embedding backend "gemini" is not configured');
    });

    // Must not reject — the helper contains each seed's failure so a doomed
    // embed never propagates back to the credential-store caller.
    await maybeReseedCapabilitiesAfterCloudCredential(configWithV2(true));

    expect(seedCli).toHaveBeenCalledTimes(1);
  });

  test("enqueues the v3 maintain pass even when one catalog reseed rejects", async () => {
    proxyState.prereqs = true;
    seedSkill.mockImplementationOnce(async () => {
      throw new Error('Embedding backend "gemini" is not configured');
    });

    await maybeReseedCapabilitiesAfterCloudCredential(configWithV3());

    // The CLI catalog seeded, so v3 must still rebuild its lanes — a single
    // catalog failure cannot suppress the maintain pass.
    expect(seedCli).toHaveBeenCalledTimes(1);
    expect(enqueueJob).toHaveBeenCalledTimes(1);
    expect(enqueueJob).toHaveBeenCalledWith("memory_v3_maintain", {});
  });

  test("enqueues the v3 maintain pass without blocking when a catalog reseed exceeds the timeout", async () => {
    proxyState.prereqs = true;
    // Skill reseed never settles — mirrors the wedged getCatalog()/embed seen in
    // the field. The CLI reseed completes normally.
    seedSkill.mockImplementationOnce(() => new Promise<void>(() => {}));

    await maybeReseedCapabilitiesAfterCloudCredential(configWithV3(), {
      reseedTimeoutMs: 20,
    });

    // An unbounded `Promise.all` barrier would hang here forever; the bounded
    // barrier lets the CLI catalog's maintain pass enqueue regardless.
    expect(seedCli).toHaveBeenCalledTimes(1);
    expect(enqueueJob).toHaveBeenCalledTimes(1);
    expect(enqueueJob).toHaveBeenCalledWith("memory_v3_maintain", {});
  });

  test("re-enqueues the v3 maintain pass when a straggler catalog finishes after the timeout", async () => {
    proxyState.prereqs = true;
    let resolveSkill!: () => void;
    seedSkill.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSkill = resolve;
        }),
    );

    await maybeReseedCapabilitiesAfterCloudCredential(configWithV3(), {
      reseedTimeoutMs: 10,
    });

    // Post-barrier enqueue fires once even though the skill catalog is still
    // embedding.
    expect(enqueueJob).toHaveBeenCalledTimes(1);

    // The straggler lands; maintain re-enqueues so its late capability rows are
    // reconciled without waiting out the 6h backstop.
    resolveSkill();
    await waitForCalls(enqueueJob, 2);
    expect(enqueueJob).toHaveBeenCalledTimes(2);
  });
});

/**
 * Retarget the module-scope delegates at fresh spies for one
 * `maybeRebuildConceptCollection` test and return them.
 *
 * Drives the empty-after-create branch (collection not migrated, zero points,
 * pages on disk) so the reembed enqueue decision is reached, and lets the test
 * choose whether a `memory_v2_reembed` job is already in-flight.
 * `hasConceptPages` ignores its workspace-dir argument, so the real
 * `getWorkspaceDir()` (resolving to the preload's per-test temp workspace)
 * needs no mock.
 */
function withMocks(opts: { reembedInFlight: boolean }) {
  const spies = {
    enqueueMemoryJob: mock(() => "job-id"),
    hasActiveJobOfType: mock(
      (type: string) => opts.reembedInFlight && type === "memory_v2_reembed",
    ),
    ensureConceptPageCollection: mock(async () => ({ migrated: false })),
    countConceptPagePoints: mock(async () => 0),
    clearReembedSentinel: mock(async () => {}),
    hasConceptPages: mock(async () => true),
  };

  jobsStoreDelegates.enqueueMemoryJob = spies.enqueueMemoryJob;
  jobsStoreDelegates.hasActiveJobOfType = spies.hasActiveJobOfType;
  qdrantDelegates.ensureConceptPageCollection =
    spies.ensureConceptPageCollection;
  qdrantDelegates.countConceptPagePoints = spies.countConceptPagePoints;
  qdrantDelegates.clearReembedSentinel = spies.clearReembedSentinel;
  pageStoreDelegates.hasConceptPages = spies.hasConceptPages;

  return spies;
}

describe("maybeRebuildConceptCollection reembed dedup", () => {
  test("does NOT enqueue a second reembed when one is already in-flight", async () => {
    const spies = withMocks({ reembedInFlight: true });

    await maybeRebuildConceptCollection(configWithV2(true));

    expect(spies.hasActiveJobOfType).toHaveBeenCalledWith("memory_v2_reembed");
    expect(spies.enqueueMemoryJob).toHaveBeenCalledTimes(0);
    // The sentinel is still retired even when the enqueue is skipped.
    expect(spies.clearReembedSentinel).toHaveBeenCalledTimes(1);
  });

  test("enqueues the reembed when none is in-flight", async () => {
    const spies = withMocks({ reembedInFlight: false });

    await maybeRebuildConceptCollection(configWithV2(true));

    expect(spies.enqueueMemoryJob).toHaveBeenCalledTimes(1);
    expect(spies.enqueueMemoryJob).toHaveBeenCalledWith(
      "memory_v2_reembed",
      {},
    );
    expect(spies.clearReembedSentinel).toHaveBeenCalledTimes(1);
  });
});

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

function resetState(): void {
  jobsStoreDelegates.enqueueMemoryJob = (type, payload) => {
    state.enqueueCalls.push({ type, payload });
    return "test-job-id";
  };
  jobsStoreDelegates.hasActiveJobOfType = () => false;
  qdrantDelegates.ensureConceptPageCollection = async () => {
    state.ensureCollectionCallCount++;
    if (state.ensureCollectionThrows) {
      throw state.ensureCollectionThrows;
    }
    return state.ensureCollectionResult;
  };
  qdrantDelegates.countConceptPagePoints = async () => state.countResult;
  qdrantDelegates.clearReembedSentinel = async () => {
    state.clearSentinelCallCount++;
  };
  pageStoreDelegates.hasConceptPages = async () =>
    state.listPagesResult.length > 0;
  state.seedCallCount = 0;
  state.seedCallOpts = [];
  state.seedShouldReject = null;
  state.warnCalls = [];
  state.infoCalls = [];
  state.ensureCollectionCallCount = 0;
  state.ensureCollectionResult = { migrated: false };
  state.ensureCollectionThrows = null;
  state.countResult = 0;
  state.listPagesResult = [];
  state.enqueueCalls = [];
  state.clearSentinelCallCount = 0;
  state.corpusStatsBuildCount = 0;
  state.corpusStatsThrows = null;
}

describe("maybeSeedCapabilitySkills (daemon startup gate)", () => {
  beforeEach(resetState);

  test("invokes seedV2SkillEntries when memory.v2.enabled is true", async () => {
    maybeSeedCapabilitySkills(configWithV2(true));
    await flushMicrotasks();
    expect(state.seedCallCount).toBe(1);
    expect(state.warnCalls).toHaveLength(0);
  });

  test("does not invoke seedV2SkillEntries when memory.v2.enabled is false", async () => {
    maybeSeedCapabilitySkills(configWithV2(false));
    await flushMicrotasks();
    expect(state.seedCallCount).toBe(0);
    expect(state.warnCalls).toHaveLength(0);
  });

  test("swallows seedV2SkillEntries rejections and logs a warning", async () => {
    state.seedShouldReject = new Error("seed failed");

    // The gate must not throw — startup must not block on this.
    expect(() => maybeSeedCapabilitySkills(configWithV2(true))).not.toThrow();

    await flushMicrotasks();

    expect(state.seedCallCount).toBe(1);
    expect(state.warnCalls).toHaveLength(1);
    const [{ obj, msg }] = state.warnCalls;
    expect(obj).toMatchObject({ err: { message: "seed failed" } });
    expect(msg).toBe("Failed to seed v2 skill entries");
  });
});

describe("maybeRebuildConceptCollection (daemon startup gate)", () => {
  beforeEach(resetState);

  test("does nothing when memory.v2.enabled is false", async () => {
    await maybeRebuildConceptCollection(configWithV2(false));

    expect(state.ensureCollectionCallCount).toBe(0);
    expect(state.enqueueCalls).toEqual([]);
  });

  test("enqueues memory_v2_reembed when the collection was migrated", async () => {
    state.ensureCollectionResult = { migrated: true };

    await maybeRebuildConceptCollection(configWithV2(true));

    expect(state.ensureCollectionCallCount).toBe(1);
    expect(state.enqueueCalls).toEqual([
      { type: "memory_v2_reembed", payload: {} },
    ]);
    // After the reembed is queued, the on-disk sentinel that the qdrant
    // ensure-path may have written is cleared so it does not re-trigger on
    // the next startup.
    expect(state.clearSentinelCallCount).toBe(1);
    // Migrated path skips the count probe — drift detection is the trigger.
    // (The mock's countConceptPagePoints would silently return 0 either way,
    // but keeping the path conditional keeps the lifecycle hook predictable.)
  });

  test("enqueues reembed when the collection is empty but pages exist on disk (crash-mid-rebuild recovery)", async () => {
    state.ensureCollectionResult = { migrated: false };
    state.countResult = 0;
    state.listPagesResult = ["people/alice", "topics/zsh"];

    await maybeRebuildConceptCollection(configWithV2(true));

    expect(state.enqueueCalls).toEqual([
      { type: "memory_v2_reembed", payload: {} },
    ]);
  });

  test("does not enqueue when the collection is healthy and populated", async () => {
    state.ensureCollectionResult = { migrated: false };
    state.countResult = 1185;
    state.listPagesResult = ["people/alice"];

    await maybeRebuildConceptCollection(configWithV2(true));

    expect(state.enqueueCalls).toEqual([]);
  });

  test("does not enqueue when the collection is empty AND no pages exist on disk (fresh workspace)", async () => {
    state.ensureCollectionResult = { migrated: false };
    state.countResult = 0;
    state.listPagesResult = [];

    await maybeRebuildConceptCollection(configWithV2(true));

    expect(state.enqueueCalls).toEqual([]);
  });

  test("swallows ensureConceptPageCollection failures and logs a warning", async () => {
    state.ensureCollectionThrows = new Error("Qdrant unreachable");

    // Must not throw — startup never blocks on this gate.
    let thrown: unknown = null;
    try {
      await maybeRebuildConceptCollection(configWithV2(true));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeNull();

    expect(state.enqueueCalls).toEqual([]);
    expect(state.warnCalls.length).toBeGreaterThan(0);
    const lastWarn = state.warnCalls[state.warnCalls.length - 1];
    expect(lastWarn.obj).toMatchObject({
      err: { message: "Qdrant unreachable" },
    });
  });
});

describe("rebuildBm25CorpusStatsAndReseedSkills", () => {
  beforeEach(resetState);

  test("builds corpus stats then re-seeds skills when v2 is enabled", async () => {
    await rebuildBm25CorpusStatsAndReseedSkills(configWithV2(true));

    expect(state.corpusStatsBuildCount).toBe(1);
    expect(state.seedCallCount).toBe(1);
    // Must pass throwOnError: true so a swallowed internal seed failure
    // cannot trip the unconditional success log in the caller.
    expect(state.seedCallOpts[0]).toEqual({ throwOnError: true });
    expect(state.warnCalls).toHaveLength(0);
  });

  test("skips both corpus stats and skill reseed when v2 is disabled", async () => {
    await rebuildBm25CorpusStatsAndReseedSkills(configWithV2(false));

    expect(state.corpusStatsBuildCount).toBe(0);
    expect(state.seedCallCount).toBe(0);
    expect(state.warnCalls).toHaveLength(0);
  });

  test("skips the reseed and logs a warning when the corpus-stats build throws", async () => {
    state.corpusStatsThrows = new Error("listPages failed");

    // Must not throw — fire-and-forget startup must not block.
    let thrown: unknown = null;
    try {
      await rebuildBm25CorpusStatsAndReseedSkills(configWithV2(true));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeNull();

    expect(state.corpusStatsBuildCount).toBe(1);
    expect(state.seedCallCount).toBe(0);
    const corpusWarn = state.warnCalls.find(
      (w) =>
        typeof w.msg === "string" &&
        w.msg.includes("BM25 corpus-stats rebuild failed"),
    );
    expect(corpusWarn).toBeTruthy();
  });

  test("swallows skill-reseed rejections after a successful corpus-stats build", async () => {
    state.seedShouldReject = new Error("reseed failed");

    let thrown: unknown = null;
    try {
      await rebuildBm25CorpusStatsAndReseedSkills(configWithV2(true));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeNull();

    expect(state.corpusStatsBuildCount).toBe(1);
    expect(state.seedCallCount).toBe(1);
    const reseedWarn = state.warnCalls.find(
      (w) =>
        typeof w.msg === "string" &&
        w.msg.includes("Failed to re-seed v2 skill entries"),
    );
    expect(reseedWarn).toBeTruthy();
  });
});
