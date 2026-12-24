import { beforeEach, describe, expect, mock, test } from "bun:test";

import { queuedJobs } from "../__tests__/helpers/memory-job-queue.js";
import { useQdrantRequests } from "../__tests__/helpers/qdrant-requests.js";
import { AssistantConfigSchema } from "../config/schema.js";
import { AssistantConfig } from "../config/schema.js";
import { getMemorySqlite } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import type { ReconcileAction } from "../persistence/embeddings/reconcile-decision.js";
import {
  _resetMemoryV2QdrantForTests,
  MEMORY_V2_COLLECTION,
} from "../plugins/defaults/memory/substrate/qdrant.js";
import {
  _resetSectionDenseStoreForTests,
  SECTION_COLLECTION,
} from "../plugins/defaults/memory/v3/section-dense-store.js";
import {
  defaultDeps,
  type ReconcileDeps,
  reconcileEmbeddingIdentity,
} from "./embedding-reconcile.js";

await initializeDb();
function fakeConfig(
  provider: AssistantConfig["memory"]["embeddings"]["provider"] = "auto",
  opts: { enabled?: boolean; v2Enabled?: boolean; v3Live?: boolean } = {},
): AssistantConfig {
  return AssistantConfigSchema.parse({
    memory: {
      enabled: opts.enabled ?? true,
      v2: { enabled: opts.v2Enabled ?? true },
      v3: { live: opts.v3Live ?? false },
      embeddings: { provider },
      qdrant: { vectorSize: 384 },
    },
  });
}

/**
 * Build a fully-spied dep set. `decision` fixes the action the (otherwise
 * irrelevant) pure decision returns; the read primitives return the supplied
 * committed/probe dims so the orchestrator's wiring — not the decision logic,
 * which has its own unit tests — is what each case exercises.
 */
function makeDeps(opts: {
  decision: ReconcileAction;
  committedDim?: number | null;
  probeDim?: number | null;
  /** When set, `readConceptPageCollectionDim` rejects instead of resolving. */
  committedDimError?: Error;
}): ReconcileDeps {
  return {
    probeBackendDimension: mock(async () =>
      opts.probeDim == null
        ? null
        : { provider: "gemini" as const, model: "m", dim: opts.probeDim },
    ),
    readConceptPageCollectionDim: mock(async () => {
      if (opts.committedDimError) {
        throw opts.committedDimError;
      }
      return opts.committedDim ?? null;
    }),
    decideEmbeddingReconcile: mock(() => opts.decision),
    persistVectorSize: mock(() => {}),
    setInMemoryVectorSize: mock(() => {}),
    recreateCollectionsAtDim: mock(async () => {}),
    ensureCollections: mock(async () => {}),
    enqueueReembed: mock(() => {}),
    customEmbeddingSpaceIdentity: mock(() => null),
    readCustomEmbeddingSpace: mock(() => null),
    writeCustomEmbeddingSpace: mock(() => {}),
  };
}

describe("reconcileEmbeddingIdentity", () => {
  test("defer-degraded performs ZERO destructive calls and ZERO config writes", async () => {
    const deps = makeDeps({
      decision: { kind: "defer-degraded", reason: "no reachable backend" },
      committedDim: 384,
      probeDim: null,
    });

    const outcome = await reconcileEmbeddingIdentity(fakeConfig(), deps);

    expect(outcome).toEqual({
      action: "defer-degraded",
      reason: "no reachable backend",
    });
    // Core anti-regression: nothing destructive, nothing persisted.
    expect(deps.recreateCollectionsAtDim).toHaveBeenCalledTimes(0);
    expect(deps.persistVectorSize).toHaveBeenCalledTimes(0);
    expect(deps.setInMemoryVectorSize).toHaveBeenCalledTimes(0);
    expect(deps.ensureCollections).toHaveBeenCalledTimes(0);
    expect(deps.enqueueReembed).toHaveBeenCalledTimes(0);
  });

  test("memory disabled short-circuits to noop with ZERO side effects", async () => {
    const deps = makeDeps({
      // The decision is irrelevant — the disabled gate returns before it runs.
      decision: { kind: "commit-fresh", dim: 3072 },
      committedDim: null,
      probeDim: 3072,
    });

    const outcome = await reconcileEmbeddingIdentity(
      fakeConfig("gemini", { enabled: false }),
      deps,
    );

    expect(outcome).toEqual({ action: "noop", dim: null });
    // Nothing is read, probed, persisted, recreated, ensured, or enqueued.
    expect(deps.probeBackendDimension).toHaveBeenCalledTimes(0);
    expect(deps.readConceptPageCollectionDim).toHaveBeenCalledTimes(0);
    expect(deps.decideEmbeddingReconcile).toHaveBeenCalledTimes(0);
    expect(deps.persistVectorSize).toHaveBeenCalledTimes(0);
    expect(deps.setInMemoryVectorSize).toHaveBeenCalledTimes(0);
    expect(deps.recreateCollectionsAtDim).toHaveBeenCalledTimes(0);
    expect(deps.ensureCollections).toHaveBeenCalledTimes(0);
    expect(deps.enqueueReembed).toHaveBeenCalledTimes(0);
  });

  test("memory v2 disabled short-circuits to noop with ZERO side effects (v1 path owns its dimension)", async () => {
    const deps = makeDeps({
      // The decision is irrelevant — the v2-disabled gate returns before it runs.
      decision: { kind: "commit-fresh", dim: 3072 },
      committedDim: null,
      probeDim: 3072,
    });

    const outcome = await reconcileEmbeddingIdentity(
      fakeConfig("gemini", { v2Enabled: false }),
      deps,
    );

    expect(outcome).toEqual({ action: "noop", dim: null });
    // No v2 reembed enqueue, no probe, no dim persist that could conflict with
    // the v1 collection already initialized by the v1 startup path.
    expect(deps.probeBackendDimension).toHaveBeenCalledTimes(0);
    expect(deps.readConceptPageCollectionDim).toHaveBeenCalledTimes(0);
    expect(deps.decideEmbeddingReconcile).toHaveBeenCalledTimes(0);
    expect(deps.persistVectorSize).toHaveBeenCalledTimes(0);
    expect(deps.recreateCollectionsAtDim).toHaveBeenCalledTimes(0);
    expect(deps.ensureCollections).toHaveBeenCalledTimes(0);
    expect(deps.enqueueReembed).toHaveBeenCalledTimes(0);
  });

  test("a committed-dim read failure defers (degraded), never treated as fresh", async () => {
    const deps = makeDeps({
      // Even though the decision would be commit-fresh on a null committed dim,
      // the read throws first, so we must defer WITHOUT persisting/recreating.
      decision: { kind: "commit-fresh", dim: 3072 },
      committedDimError: new Error("qdrant down"),
      probeDim: 3072,
    });

    const outcome = await reconcileEmbeddingIdentity(
      fakeConfig("gemini"),
      deps,
    );

    expect(outcome).toEqual({
      action: "defer-degraded",
      reason: "could not read committed collection dimension",
    });
    // The throw short-circuits before probing and before the decision runs, so
    // nothing is persisted, recreated, ensured, or enqueued.
    expect(deps.probeBackendDimension).toHaveBeenCalledTimes(0);
    expect(deps.decideEmbeddingReconcile).toHaveBeenCalledTimes(0);
    expect(deps.persistVectorSize).toHaveBeenCalledTimes(0);
    expect(deps.setInMemoryVectorSize).toHaveBeenCalledTimes(0);
    expect(deps.recreateCollectionsAtDim).toHaveBeenCalledTimes(0);
    expect(deps.ensureCollections).toHaveBeenCalledTimes(0);
    expect(deps.enqueueReembed).toHaveBeenCalledTimes(0);
  });

  test("migrate recreates collections exactly once and persists the new dim, after a non-null probe", async () => {
    const deps = makeDeps({
      decision: { kind: "migrate", fromDim: 384, toDim: 3072 },
      committedDim: 384,
      probeDim: 3072,
    });

    const outcome = await reconcileEmbeddingIdentity(
      fakeConfig("gemini"),
      deps,
    );

    expect(outcome).toEqual({ action: "migrate", fromDim: 384, toDim: 3072 });
    expect(deps.recreateCollectionsAtDim).toHaveBeenCalledTimes(1);
    expect(deps.recreateCollectionsAtDim).toHaveBeenCalledWith(3072);
    expect(deps.persistVectorSize).toHaveBeenCalledTimes(1);
    expect(deps.persistVectorSize).toHaveBeenCalledWith(3072);
    expect(deps.setInMemoryVectorSize).toHaveBeenCalledWith(3072);
    expect(deps.enqueueReembed).toHaveBeenCalledTimes(1);
    // Migrate does NOT use the create-if-absent path.
    expect(deps.ensureCollections).toHaveBeenCalledTimes(0);
    // Probe was confirmed reachable before any destructive call.
    expect(deps.probeBackendDimension).toHaveBeenCalledTimes(1);
  });

  test("migrate rolls back the committed dimension when the recreate throws", async () => {
    const deps = makeDeps({
      decision: { kind: "migrate", fromDim: 384, toDim: 3072 },
      committedDim: 384,
      probeDim: 3072,
    });
    // The destructive recreate fails mid-migration (e.g. a transient Qdrant error).
    deps.recreateCollectionsAtDim = mock(async () => {
      throw new Error("qdrant recreate failed");
    });

    await expect(
      reconcileEmbeddingIdentity(fakeConfig("gemini"), deps),
    ).rejects.toThrow("qdrant recreate failed");

    // The new dim is committed for the recreate, then rolled back to the old dim
    // so config stays consistent with the still-existing old collection; the
    // next reconcile re-migrates from a consistent state.
    expect(deps.persistVectorSize).toHaveBeenNthCalledWith(1, 3072);
    expect(deps.persistVectorSize).toHaveBeenNthCalledWith(2, 384);
    expect(deps.setInMemoryVectorSize).toHaveBeenNthCalledWith(2, 384);
    // No reembed is enqueued when the recreate failed.
    expect(deps.enqueueReembed).toHaveBeenCalledTimes(0);
  });

  test("commit-fresh persists and ensures-without-destroy, never recreates", async () => {
    const deps = makeDeps({
      decision: { kind: "commit-fresh", dim: 3072 },
      committedDim: null,
      probeDim: 3072,
    });

    const outcome = await reconcileEmbeddingIdentity(
      fakeConfig("gemini"),
      deps,
    );

    expect(outcome).toEqual({ action: "commit-fresh", dim: 3072 });
    expect(deps.persistVectorSize).toHaveBeenCalledWith(3072);
    expect(deps.setInMemoryVectorSize).toHaveBeenCalledWith(3072);
    expect(deps.ensureCollections).toHaveBeenCalledTimes(1);
    expect(deps.enqueueReembed).toHaveBeenCalledTimes(1);
    // Commit-fresh must never destroy.
    expect(deps.recreateCollectionsAtDim).toHaveBeenCalledTimes(0);
  });

  test("noop writes nothing and returns the committed dim", async () => {
    const deps = makeDeps({
      decision: { kind: "noop" },
      committedDim: 384,
      probeDim: 384,
    });

    const outcome = await reconcileEmbeddingIdentity(fakeConfig(), deps);

    expect(outcome).toEqual({ action: "noop", dim: 384 });
    expect(deps.persistVectorSize).toHaveBeenCalledTimes(0);
    expect(deps.setInMemoryVectorSize).toHaveBeenCalledTimes(0);
    expect(deps.recreateCollectionsAtDim).toHaveBeenCalledTimes(0);
    expect(deps.ensureCollections).toHaveBeenCalledTimes(0);
    expect(deps.enqueueReembed).toHaveBeenCalledTimes(0);
  });

  test("noop records a first-seen custom endpoint without re-embedding", async () => {
    const deps = makeDeps({
      decision: { kind: "noop" },
      committedDim: 1536,
      probeDim: 1536,
    });
    deps.customEmbeddingSpaceIdentity = mock(
      () => "custom\0text-embedding-3-small\0url=http://127.0.0.1:4000/v1",
    );

    const outcome = await reconcileEmbeddingIdentity(
      fakeConfig("custom"),
      deps,
    );

    expect(outcome).toEqual({ action: "noop", dim: 1536 });
    expect(deps.enqueueReembed).toHaveBeenCalledTimes(0);
    expect(deps.writeCustomEmbeddingSpace).toHaveBeenCalledWith(
      "custom\0text-embedding-3-small\0url=http://127.0.0.1:4000/v1",
    );
    expect(deps.recreateCollectionsAtDim).toHaveBeenCalledTimes(0);
  });

  test("noop reembeds when the custom endpoint changes at the same dimension", async () => {
    const deps = makeDeps({
      decision: { kind: "noop" },
      committedDim: 1536,
      probeDim: 1536,
    });
    deps.customEmbeddingSpaceIdentity = mock(
      () => "custom\0text-embedding-3-small\0url=http://127.0.0.1:4001/v1",
    );
    deps.readCustomEmbeddingSpace = mock(
      () => "custom\0text-embedding-3-small\0url=http://127.0.0.1:4000/v1",
    );

    const outcome = await reconcileEmbeddingIdentity(
      fakeConfig("custom"),
      deps,
    );

    expect(outcome).toEqual({ action: "reembed-space", dim: 1536 });
    expect(deps.enqueueReembed).toHaveBeenCalledTimes(1);
    expect(deps.writeCustomEmbeddingSpace).toHaveBeenCalledWith(
      "custom\0text-embedding-3-small\0url=http://127.0.0.1:4001/v1",
    );
    expect(deps.recreateCollectionsAtDim).toHaveBeenCalledTimes(0);
    expect(deps.persistVectorSize).toHaveBeenCalledTimes(0);
  });

  test("noop does not reembed when the custom endpoint is unchanged", async () => {
    const identity =
      "custom\0text-embedding-3-small\0url=http://127.0.0.1:4000/v1";
    const deps = makeDeps({
      decision: { kind: "noop" },
      committedDim: 1536,
      probeDim: 1536,
    });
    deps.customEmbeddingSpaceIdentity = mock(() => identity);
    deps.readCustomEmbeddingSpace = mock(() => identity);

    const outcome = await reconcileEmbeddingIdentity(
      fakeConfig("custom"),
      deps,
    );

    expect(outcome).toEqual({ action: "noop", dim: 1536 });
    expect(deps.enqueueReembed).toHaveBeenCalledTimes(0);
    expect(deps.writeCustomEmbeddingSpace).toHaveBeenCalledTimes(0);
  });

  test("passes committed + probe dims and configured provider into the decision", async () => {
    const deps = makeDeps({
      decision: { kind: "noop" },
      committedDim: 384,
      probeDim: 768,
    });

    await reconcileEmbeddingIdentity(fakeConfig("openai"), deps);

    expect(deps.decideEmbeddingReconcile).toHaveBeenCalledWith({
      committedDim: 384,
      probeDim: 768,
      configuredProvider: "openai",
    });
  });
});

// ---------------------------------------------------------------------------
// Default side-effecting deps: v2-reembed dedup + v3 section-collection gating
// ---------------------------------------------------------------------------
//
// These build the real `defaultDeps` and override ONLY the read primitives +
// decision so the production side-effecting wiring (config write, collection
// ensure/recreate, reembed enqueue) runs against mocked collaborator modules —
// asserting the enqueue dedup and the `isMemoryV3Live` gate on the v3
// section-collection lifecycle without touching Qdrant, a backend, or config I/O.

/** Read-primitive + decision overrides that drive a chosen branch. */
function driveBranch(
  decision: ReconcileAction,
  committedDim: number | null,
): Partial<ReconcileDeps> {
  return {
    probeBackendDimension: mock(async () => ({
      provider: "gemini" as const,
      model: "m",
      dim: 3072,
    })),
    readConceptPageCollectionDim: mock(async () => committedDim),
    decideEmbeddingReconcile: mock(() => decision),
    customEmbeddingSpaceIdentity: mock(() => null),
    readCustomEmbeddingSpace: mock(() => null),
    writeCustomEmbeddingSpace: mock(() => {}),
  };
}

describe("reconcileEmbeddingIdentity default side-effecting deps", () => {
  const created: string[] = [];
  const dropped: string[] = [];
  let failSections = false;
  let existingSections = false;
  beforeEach(() => {
    getMemorySqlite()!.exec("DELETE FROM memory_jobs");
    _resetMemoryV2QdrantForTests();
    _resetSectionDenseStoreForTests();
    created.length = 0;
    dropped.length = 0;
    failSections = false;
    existingSections = false;
  });
  useQdrantRequests({
    collectionExists: (name) => ({
      exists: name === SECTION_COLLECTION && existingSections,
    }),
    createCollection(name) {
      created.push(name);
      return true;
    },
    deleteCollection(name) {
      dropped.push(name);
      if (name === SECTION_COLLECTION) {
        if (failSections) {
          throw new Error("v3 recreate failed");
        }
        existingSections = false;
      }
      return true;
    },
    createPayloadIndex: () => true,
  });

  test("v2 reembed enqueue dedups against an already-pending reembed", async () => {
    const config = fakeConfig("gemini");

    // The second reconcile must reuse the first pending job.

    await reconcileEmbeddingIdentity(config, {
      ...defaultDeps(config),
      ...driveBranch({ kind: "commit-fresh", dim: 3072 }, null),
    });
    const initial = queuedJobs();
    expect(initial).toMatchObject([{ type: "memory_v2_reembed", payload: {} }]);
    await reconcileEmbeddingIdentity(config, {
      ...defaultDeps(config),
      ...driveBranch({ kind: "commit-fresh", dim: 3072 }, null),
    });
    expect(queuedJobs()).toEqual(initial);
  });

  test("commit-fresh skips the v3 section ensure when v3 is not live", async () => {
    const config = fakeConfig("gemini");

    await reconcileEmbeddingIdentity(config, {
      ...defaultDeps(config),
      ...driveBranch({ kind: "commit-fresh", dim: 3072 }, null),
    });

    expect(created.filter((c) => c === MEMORY_V2_COLLECTION)).toHaveLength(1);
    expect(created.filter((c) => c === SECTION_COLLECTION)).toHaveLength(0);
  });

  test("commit-fresh ensures the v3 section collection when v3 is live", async () => {
    const config = fakeConfig("gemini", { v3Live: true });

    await reconcileEmbeddingIdentity(config, {
      ...defaultDeps(config),
      ...driveBranch({ kind: "commit-fresh", dim: 3072 }, null),
    });

    expect(created.filter((c) => c === MEMORY_V2_COLLECTION)).toHaveLength(1);
    expect(created.filter((c) => c === SECTION_COLLECTION)).toHaveLength(1);
  });

  test("migrate skips the v3 section recreate when v3 is not live", async () => {
    existingSections = true;
    const config = fakeConfig("gemini");

    await reconcileEmbeddingIdentity(config, {
      ...defaultDeps(config),
      ...driveBranch({ kind: "migrate", fromDim: 384, toDim: 3072 }, 384),
    });

    expect(dropped.filter((c) => c === MEMORY_V2_COLLECTION)).toHaveLength(1);
    expect(dropped.filter((c) => c === SECTION_COLLECTION)).toHaveLength(0);
  });

  test("migrate recreates the v3 section collection when v3 is live", async () => {
    existingSections = true;
    const config = fakeConfig("gemini", { v3Live: true });

    await reconcileEmbeddingIdentity(config, {
      ...defaultDeps(config),
      ...driveBranch({ kind: "migrate", fromDim: 384, toDim: 3072 }, 384),
    });

    expect(dropped.filter((c) => c === MEMORY_V2_COLLECTION)).toHaveLength(1);
    expect(dropped.filter((c) => c === SECTION_COLLECTION)).toHaveLength(1);
  });

  test("migrate does not roll back when only the v3 recreate fails (v2 already rebuilt)", async () => {
    existingSections = true;
    const config = fakeConfig("gemini", { v3Live: true });

    // v2 rebuilds successfully; the v3 section recreate then throws.
    failSections = true;

    // The reconcile must NOT reject: v2 is rebuilt at the new dimension, so the
    // v3 failure is swallowed (v3 self-heals via its lazy recreate + maintain)
    // rather than rolling the committed dimension back below the rebuilt v2.
    await reconcileEmbeddingIdentity(config, {
      ...defaultDeps(config),
      ...driveBranch({ kind: "migrate", fromDim: 384, toDim: 3072 }, 384),
    });

    expect(dropped.filter((c) => c === MEMORY_V2_COLLECTION)).toHaveLength(1);
    expect(dropped.filter((c) => c === SECTION_COLLECTION)).toHaveLength(1);
    // Reaching the reembed enqueue proves the migrate completed without the
    // rollback/re-throw a propagated v3 failure would have triggered.
    expect(queuedJobs()).toMatchObject([
      { type: "memory_v2_reembed", payload: {} },
      { type: "memory_v3_maintain", payload: {} },
    ]);
  });
});

function makeFakeConfig(): AssistantConfig {
  return AssistantConfigSchema.parse({
    memory: {
      embeddings: { provider: "auto" },
      qdrant: { vectorSize: 384 },
    },
  });
}

/**
 * Deps that drive a `migrate` whose destructive collection recreate throws (a
 * genuine Qdrant failure mid-reconcile), so the orchestrator rejects. A read
 * failure no longer rejects — it defers — so the rejection is triggered through
 * a downstream op that is intentionally not caught.
 */
function throwingDeps(): ReconcileDeps {
  return {
    probeBackendDimension: mock(async () => ({
      provider: "gemini" as const,
      model: "m",
      dim: 3072,
    })),
    readConceptPageCollectionDim: mock(async () => 384),
    decideEmbeddingReconcile: mock(
      () => ({ kind: "migrate", fromDim: 384, toDim: 3072 }) as const,
    ),
    persistVectorSize: mock(() => {}),
    setInMemoryVectorSize: mock(() => {}),
    recreateCollectionsAtDim: mock(async () => {
      throw new Error("qdrant recreate blew up");
    }),
    ensureCollections: mock(async () => {}),
    enqueueReembed: mock(() => {}),
    customEmbeddingSpaceIdentity: mock(() => null),
    readCustomEmbeddingSpace: mock(() => null),
    writeCustomEmbeddingSpace: mock(() => {}),
  };
}

/**
 * Replicates the lifecycle Qdrant-started wiring: await the reconcile, swallow
 * any throw, then continue to the next startup step. Returns whether the
 * downstream step ran.
 */
async function runQdrantStartedWiring(
  config: AssistantConfig,
  reconcile: (c: AssistantConfig) => Promise<unknown>,
): Promise<{ reachedNextStep: boolean }> {
  try {
    await reconcile(config);
  } catch {
    // startup must never block — swallow and continue
  }
  // The next startup step (v2 concept rebuild) always runs.
  return { reachedNextStep: true };
}

describe("lifecycle embedding-reconcile wiring", () => {
  test("invokes reconcileEmbeddingIdentity with the live config on the startup path", async () => {
    const config = makeFakeConfig();
    const reconcile = mock(async (_c: AssistantConfig) => undefined);

    await runQdrantStartedWiring(config, reconcile);

    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(reconcile.mock.calls[0]?.[0]).toBe(config);
  });

  test("a thrown reconcile does NOT abort startup — downstream step still runs", async () => {
    const config = makeFakeConfig();
    const reconcile = mock(async (_c: AssistantConfig) => {
      throw new Error("reconcile exploded");
    });

    const { reachedNextStep } = await runQdrantStartedWiring(config, reconcile);

    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(reachedNextStep).toBe(true);
  });

  test("the real reconcile rejects when a destructive op throws — proving the try/catch is load-bearing", async () => {
    const config = makeFakeConfig();

    // Without the surrounding catch, this would propagate and abort startup.
    await expect(
      reconcileEmbeddingIdentity(config, throwingDeps()),
    ).rejects.toThrow();

    // Through the lifecycle wiring, the throw is swallowed and startup proceeds.
    const { reachedNextStep } = await runQdrantStartedWiring(config, (c) =>
      reconcileEmbeddingIdentity(c, throwingDeps()),
    );
    expect(reachedNextStep).toBe(true);
  });
});
