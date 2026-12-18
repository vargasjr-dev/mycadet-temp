/**
 * Outcome-truthfulness contract between job handlers and the jobs worker.
 *
 * Handlers that report failure through a RETURNED domain outcome (the
 * retrospective's `wake_failed` / `no_usable_output` / `source_processing`,
 * the consolidation's `run_failed`) must not leave their job rows reading
 * `completed` with a null `last_error`. The registration-site adapters in
 * `job-handlers.ts` translate domain outcomes into `JobQueueResolution`s and
 * the worker applies them, so the persisted `memory_jobs.status` reflects the
 * handler's actual outcome.
 *
 * Also covers the store-level late-transition guards: once the stalled-job
 * watchdog fails a row, a late `completeMemoryJob` from the abandoned
 * execution must not flip it back to `completed`.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { eq } from "drizzle-orm";

import { setConfig } from "../../../__tests__/helpers/set-config.js";
import { applyNestedDefaults } from "../../../config/loader.js";
import type { AssistantConfig } from "../../../config/schema.js";
import { getMemoryDb } from "../../../persistence/db-connection.js";
import { initializeDb } from "../../../persistence/db-init.js";
import { _resetQdrantBreaker } from "../../../persistence/embeddings/qdrant-circuit-breaker.js";
import type { MemoryJob } from "../../../persistence/jobs-store.js";
import {
  completeMemoryJob,
  enqueueMemoryJob,
  failStalledJobs,
} from "../../../persistence/jobs-store.js";
import { memoryJobs } from "../../../persistence/schema/memory-core.js";
import { registerMemoryPluginJobHandlers } from "./job-handler-registration.js";
import { memoryJobHandlers } from "./job-handlers.js";
import { registerJobHandler, runMemoryJobsOnce } from "./jobs-worker.js";
import type { MemoryRetrospectiveOutcome } from "./memory-retrospective-job.js";
import * as retrospective from "./memory-retrospective-job.js";
import type { ConsolidationOutcome } from "./substrate/consolidation-job.js";
import * as consolidation from "./substrate/consolidation-job.js";
import * as bootstrapFromHistoryModule from "./v1/graph/bootstrap.js";
import * as runConsolidationModule from "./v1/graph/consolidation.js";
import * as runDecayTickModule from "./v1/graph/decay.js";
import * as graphExtractJobModule from "./v1/graph/extraction-job.js";
import * as runNarrativeRefinementModule from "./v1/graph/narrative.js";
import * as runPatternScanModule from "./v1/graph/pattern-scan.js";

// Scripted handler outcomes, set per-test.
let retrospectiveOutcome: MemoryRetrospectiveOutcome = {
  kind: "no_new_messages",
};
let consolidationOutcome: ConsolidationOutcome = { kind: "empty_buffer" };

function jobRow(jobId: string) {
  return getMemoryDb()!
    .select()
    .from(memoryJobs)
    .where(eq(memoryJobs.id, jobId))
    .get();
}

describe("job outcome truthfulness", () => {
  beforeAll(async () => {
    spyOn(retrospective, "memoryRetrospectiveJob").mockImplementation(
      async () => retrospectiveOutcome,
    );
    spyOn(consolidation, "memoryV2ConsolidateJob").mockImplementation(
      async () => consolidationOutcome,
    );
    registerMemoryPluginJobHandlers();
    registerJobHandler("embed_graph_node", async () => {});
    registerJobHandler("graph_trigger_embed", async () => {});
    await initializeDb();
  });

  afterAll(() => {
    mock.restore();
  });
  beforeEach(() => {
    getMemoryDb()!.run("DELETE FROM memory_jobs");
    _resetQdrantBreaker();
    retrospectiveOutcome = { kind: "no_new_messages" };
    consolidationOutcome = { kind: "empty_buffer" };
  });

  test("retrospective wake_failed dead-letters the row with an honest last_error", async () => {
    retrospectiveOutcome = { kind: "wake_failed", reason: "run_error" };
    const jobId = enqueueMemoryJob("memory_retrospective", {
      conversationId: "conv-1",
    });

    await runMemoryJobsOnce();

    const row = jobRow(jobId);
    expect(row?.status).toBe("failed");
    expect(row?.lastError).toContain("retrospective wake failed");
    expect(row?.lastError).toContain("run_error");
  });

  test("retrospective no_usable_output dead-letters the row with the failure detail", async () => {
    retrospectiveOutcome = {
      kind: "no_usable_output",
      reason: "run persisted no memory-writing tool call",
    };
    const jobId = enqueueMemoryJob("memory_retrospective", {
      conversationId: "conv-1",
    });

    await runMemoryJobsOnce();

    const row = jobRow(jobId);
    expect(row?.status).toBe("failed");
    expect(row?.lastError).toContain("no usable output");
  });

  test("retrospective source_processing defers the SAME row on the deferral counter", async () => {
    retrospectiveOutcome = { kind: "source_processing" };
    const jobId = enqueueMemoryJob("memory_retrospective", {
      conversationId: "conv-1",
    });

    const before = Date.now();
    await runMemoryJobsOnce();

    const row = jobRow(jobId);
    expect(row?.status).toBe("pending");
    expect(row?.deferrals).toBe(1);
    expect(row?.attempts).toBe(0);
    expect(row!.runAfter).toBeGreaterThan(before);
    // Exactly one row for the conversation: no fresh row minted per attempt.
    const rows = getMemoryDb()!
      .select()
      .from(memoryJobs)
      .where(eq(memoryJobs.type, "memory_retrospective"))
      .all();
    expect(rows).toHaveLength(1);
  });

  test("source_processing deferral budget exhausts into an honest terminal failure", async () => {
    retrospectiveOutcome = { kind: "source_processing" };
    const jobId = enqueueMemoryJob("memory_retrospective", {
      conversationId: "conv-1",
    });
    // Spend 49 of the 50 deferrals up front; the next pass is the last one.
    getMemoryDb()!
      .update(memoryJobs)
      .set({ deferrals: 49 })
      .where(eq(memoryJobs.id, jobId))
      .run();

    await runMemoryJobsOnce();

    const row = jobRow(jobId);
    expect(row?.status).toBe("failed");
    expect(row?.lastError).toContain("mid-turn");
  });

  test("retrospective success and benign no-ops still complete", async () => {
    retrospectiveOutcome = { kind: "no_new_messages" };
    const jobId = enqueueMemoryJob("memory_retrospective", {
      conversationId: "conv-1",
    });

    await runMemoryJobsOnce();

    expect(jobRow(jobId)?.status).toBe("completed");
  });

  test("consolidation run_failed dead-letters the row with the failure reason", async () => {
    consolidationOutcome = { kind: "run_failed", reason: "timeout" };
    const jobId = enqueueMemoryJob("memory_v2_consolidate", {});

    await runMemoryJobsOnce();

    const row = jobRow(jobId);
    expect(row?.status).toBe("failed");
    expect(row?.lastError).toContain("consolidation run failed");
    expect(row?.lastError).toContain("timeout");
  });

  test("consolidation skips (locked/empty) still complete", async () => {
    consolidationOutcome = { kind: "locked", holder: "1234 0 consolidation" };
    const jobId = enqueueMemoryJob("memory_v2_consolidate", {});

    await runMemoryJobsOnce();

    expect(jobRow(jobId)?.status).toBe("completed");
  });

  test("late completion cannot overwrite a watchdog-failed row", async () => {
    const jobId = enqueueMemoryJob("memory_retrospective", {
      conversationId: "conv-1",
    });
    // Simulate a claimed row whose execution went silent long enough for the
    // stalled-job watchdog to fail it.
    getMemoryDb()!
      .update(memoryJobs)
      .set({ status: "running", startedAt: Date.now() - 60 * 60 * 1000 })
      .where(eq(memoryJobs.id, jobId))
      .run();
    expect(failStalledJobs(30 * 60 * 1000)).toBe(1);
    expect(jobRow(jobId)?.status).toBe("failed");

    // The abandoned execution finally returns and reports success.
    completeMemoryJob(jobId);

    const row = jobRow(jobId);
    expect(row?.status).toBe("failed");
    expect(row?.lastError).toContain("timed out");
  });
});

let triggerHandlerCalls = 0;
describe("graph_trigger_embed under memory v2", () => {
  beforeAll(async () => {
    registerMemoryPluginJobHandlers();
    // Recorder + defensive no-op, registered straight into the worker
    // registry (later registrations overwrite earlier ones).
    registerJobHandler("graph_trigger_embed", async () => {
      triggerHandlerCalls += 1;
    });
    registerJobHandler("embed_graph_node", async () => {});
    await initializeDb();
  });

  beforeEach(() => {
    getMemoryDb()!.run("DELETE FROM memory_jobs");
    triggerHandlerCalls = 0;
    _resetQdrantBreaker();
  });

  test("handler runs (is not short-circuited) when v2 is enabled", async () => {
    const jobId = enqueueMemoryJob("graph_trigger_embed", {
      triggerId: "trigger-123",
    });

    await runMemoryJobsOnce();

    expect(triggerHandlerCalls).toBe(1);

    expect(jobRow(jobId)?.status).toBe("completed");
  });

  test("the dispatch table wires graph_trigger_embed to the substrate trigger embedder", async () => {
    const graphSearch = await import("./graph/graph-search.js");
    const entry = memoryJobHandlers.find(
      (candidate) => candidate.type === "graph_trigger_embed",
    );
    expect(entry?.handler).toBe(graphSearch.embedGraphTriggerJob);
  });
});

const ONE_HOUR_MS = 60 * 60 * 1000;
describe("V1 Qdrant job dispatch under memory v2", () => {
  beforeAll(async () => {
    registerMemoryPluginJobHandlers();
    // Defensive no-ops for the handler entry points the deleted graph-search
    // module mock used to stub — registered straight into the worker registry
    // (later registrations overwrite earlier ones).
    registerJobHandler("embed_graph_node", async () => {});
    registerJobHandler("graph_trigger_embed", async () => {});
    await initializeDb();
  });

  beforeEach(() => {
    getMemoryDb()!.run("DELETE FROM memory_jobs");
    _resetQdrantBreaker();
  });

  test("holds the cacheless graph-node sweep pending, spending no attempt or deferral", async () => {
    const jobId = enqueueMemoryJob("sweep_orphaned_graph_node_points", {});

    await runMemoryJobsOnce();

    const row = jobRow(jobId);
    expect(row?.status).toBe("pending");
    // Rescheduled a generous window out — not a hot loop, and not dead-lettered.
    expect(row!.runAfter).toBeGreaterThan(Date.now() + ONE_HOUR_MS);
    // The postpone must not burn the retry/deferral budgets that would
    // eventually fail the job if v2 stays enabled for months.
    expect(row!.attempts).toBe(0);
    expect(row!.deferrals).toBe(0);
  });

  test("still completes other v1 Qdrant job types as a no-op", async () => {
    const jobId = enqueueMemoryJob("delete_qdrant_vectors", {
      targetType: "graph_node",
      targetId: "node-1",
    });

    await runMemoryJobsOnce();

    expect(jobRow(jobId)?.status).toBe("completed");
  });
});

/**
 * V1 graph rows (`graph_bootstrap`, `graph_decay`, `graph_consolidate`,
 * `graph_pattern_scan`, `graph_narrative_refine`, `graph_extract`) must
 * complete as no-ops whenever v1 is not the live memory tier: their handlers
 * mutate the legacy v1 graph — the bootstrap and the extraction run LLM work
 * into it — which only the v1 tier reads, so a stale or hand-enqueued row must
 * not consume LLM budget or write the dormant store. On a v1 config the same
 * handlers run their real implementations.
 *
 * "Not the live tier" is one condition, `isMemoryV1Active`, and it covers TWO
 * states: concept-page memory active, and memory switched off entirely. Both
 * are asserted per handler here — the guard used to be spelled three different
 * ways that agreed on the substrate case and disagreed on memory-off.
 *
 * `memory.enabled` and `memory.v2.enabled` both default true, so the real
 * loader reading this file's (empty) workspace config already yields the
 * substrate-active state the worker-level tests need. The handler-level
 * tests pass explicit configs instead.
 */
let bootstrapCalls = 0;
let decayCalls = 0;
let consolidateCalls = 0;
let patternScanCalls = 0;
let narrativeCalls = 0;
let extractCalls = 0;

function resetCallCounts(): void {
  bootstrapCalls = 0;
  decayCalls = 0;
  consolidateCalls = 0;
  patternScanCalls = 0;
  narrativeCalls = 0;
  extractCalls = 0;
}

function handlerFor(type: string) {
  const entry = memoryJobHandlers.find((candidate) => candidate.type === type);
  if (!entry) {
    throw new Error(`No handler registered for job type: ${type}`);
  }
  return entry.handler;
}

function fakeJob(type: MemoryJob["type"]): MemoryJob {
  return {
    id: `job-${type}`,
    type,
    payload: {},
    status: "running",
    attempts: 0,
    deferrals: 0,
    runAfter: 0,
    lastError: null,
    startedAt: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

function v1Config(): AssistantConfig {
  const config = applyNestedDefaults({});
  config.memory.v2.enabled = false;
  return config;
}

function memoryDisabledConfig(): AssistantConfig {
  const config = applyNestedDefaults({});
  config.memory.enabled = false;
  return config;
}

function v3LiveConfig(): AssistantConfig {
  const config = applyNestedDefaults({});
  config.memory.v3.live = true;
  return config;
}

describe("v1 graph jobs under concept-page memory", () => {
  beforeAll(async () => {
    spyOn(
      bootstrapFromHistoryModule,
      "bootstrapFromHistory",
    ).mockImplementation(async () => {
      bootstrapCalls += 1;
      return {
        conversationsProcessed: 0,
        conversationsSkipped: 0,
        totalNodesCreated: 0,
        totalNodesUpdated: 0,
        totalNodesReinforced: 0,
        totalEdgesCreated: 0,
        totalTriggersCreated: 0,
        errors: [],
        elapsedMs: 0,
      };
    });
    spyOn(runDecayTickModule, "runDecayTick").mockImplementation(() => {
      decayCalls += 1;
      return { nodesProcessed: 0, emotionalDecays: 0, fidelityDowngrades: 0 };
    });
    spyOn(runConsolidationModule, "runConsolidation").mockImplementation(
      async () => {
        consolidateCalls += 1;
        return {
          totalUpdated: 0,
          totalDeleted: 0,
          totalMergeEdges: 0,
          partitions: {},
          latencyMs: 0,
        };
      },
    );
    spyOn(runPatternScanModule, "runPatternScan").mockImplementation(
      async () => {
        patternScanCalls += 1;
        return { patternsDetected: 0, edgesCreated: 0, latencyMs: 0 };
      },
    );
    spyOn(
      runNarrativeRefinementModule,
      "runNarrativeRefinement",
    ).mockImplementation(async () => {
      narrativeCalls += 1;
      return { nodesUpdated: 0, arcsIdentified: 0, latencyMs: 0, arcs: [] };
    });
    spyOn(graphExtractJobModule, "graphExtractJob").mockImplementation(
      async () => {
        extractCalls += 1;
      },
    );
    // Generous lane caps so a single `runMemoryJobsOnce` tick claims every seeded
    // row (the default slow-LLM cap is 1). `memory.v2.enabled` keeps its default
    // (true), so concept-page memory is active.
    setConfig("memory", {
      jobs: { slowLlmConcurrency: 8, fastConcurrency: 8 },
    });

    registerMemoryPluginJobHandlers();
    await initializeDb();
  }, 30_000);

  afterAll(() => mock.restore());
  beforeEach(() => {
    getMemoryDb()!.run("DELETE FROM memory_jobs");
    resetCallCounts();
    _resetQdrantBreaker();
  });

  test("a graph_bootstrap row completes as a no-op without running the bootstrap", async () => {
    const jobId = enqueueMemoryJob("graph_bootstrap", {});

    await runMemoryJobsOnce();

    expect(bootstrapCalls).toBe(0);
    expect(jobRow(jobId)?.status).toBe("completed");
  });

  test("v1 maintenance rows complete as no-ops without running their implementations", async () => {
    const jobIds = {
      decay: enqueueMemoryJob("graph_decay", {}),
      consolidate: enqueueMemoryJob("graph_consolidate", {}),
      patternScan: enqueueMemoryJob("graph_pattern_scan", {}),
      narrative: enqueueMemoryJob("graph_narrative_refine", {}),
    };

    await runMemoryJobsOnce();

    expect(decayCalls).toBe(0);
    expect(consolidateCalls).toBe(0);
    expect(patternScanCalls).toBe(0);
    expect(narrativeCalls).toBe(0);
    expect(jobRow(jobIds.decay)?.status).toBe("completed");
    expect(jobRow(jobIds.consolidate)?.status).toBe("completed");
    expect(jobRow(jobIds.patternScan)?.status).toBe("completed");
    expect(jobRow(jobIds.narrative)?.status).toBe("completed");
  });

  test("the graph_bootstrap handler no-ops on a v3-live config", async () => {
    await handlerFor("graph_bootstrap")(
      fakeJob("graph_bootstrap"),
      v3LiveConfig(),
    );

    expect(bootstrapCalls).toBe(0);
  });

  test("the graph_bootstrap handler runs the bootstrap on a v1 config", async () => {
    await handlerFor("graph_bootstrap")(fakeJob("graph_bootstrap"), v1Config());

    expect(bootstrapCalls).toBe(1);
  });

  test("the graph_decay handler no-ops on a v3-live config", async () => {
    await handlerFor("graph_decay")(fakeJob("graph_decay"), v3LiveConfig());

    expect(decayCalls).toBe(0);
  });

  test("the graph_decay handler runs the decay tick on a v1 config", async () => {
    await handlerFor("graph_decay")(fakeJob("graph_decay"), v1Config());

    expect(decayCalls).toBe(1);
  });

  // ── The unified guard: memory-off behaves exactly like the substrate ──

  test("every v1 graph handler no-ops on a memory-disabled config", async () => {
    const config = memoryDisabledConfig();

    await handlerFor("graph_bootstrap")(fakeJob("graph_bootstrap"), config);
    await handlerFor("graph_decay")(fakeJob("graph_decay"), config);
    await handlerFor("graph_consolidate")(fakeJob("graph_consolidate"), config);
    await handlerFor("graph_pattern_scan")(
      fakeJob("graph_pattern_scan"),
      config,
    );
    await handlerFor("graph_narrative_refine")(
      fakeJob("graph_narrative_refine"),
      config,
    );
    await handlerFor("graph_extract")(fakeJob("graph_extract"), config);

    expect(bootstrapCalls).toBe(0);
    expect(decayCalls).toBe(0);
    expect(consolidateCalls).toBe(0);
    expect(patternScanCalls).toBe(0);
    expect(narrativeCalls).toBe(0);
    expect(extractCalls).toBe(0);
  });

  test("the graph_extract handler no-ops off v1 and runs on v1", async () => {
    // `graph_extract` re-inlined its own substrate check instead of sharing the
    // lifecycle handlers' guard; it now answers to the same condition, so it
    // must skip on BOTH off-v1 states and still run on v1.
    await handlerFor("graph_extract")(fakeJob("graph_extract"), v3LiveConfig());
    expect(extractCalls).toBe(0);

    await handlerFor("graph_extract")(
      fakeJob("graph_extract"),
      memoryDisabledConfig(),
    );
    expect(extractCalls).toBe(0);

    await handlerFor("graph_extract")(fakeJob("graph_extract"), v1Config());
    expect(extractCalls).toBe(1);
  });

  test("memory-off leaves v1 Qdrant rows unclaimed, matching the dispatch guard", async () => {
    // The dispatch-level half of the guard (`V1_QDRANT_JOB_TYPES` in
    // `processJob`) reads the same predicate as the handlers, so a v1 embed row
    // is dead work while memory is off. `runMemoryJobsOnce` never even claims
    // it in that state — only the message-lexical types are claimable — so the
    // row stays pending for a later return to v1 rather than being drained.
    const jobId = enqueueMemoryJob("embed_segment", {});
    setConfig("memory", {
      enabled: false,
      jobs: { slowLlmConcurrency: 8, fastConcurrency: 8 },
    });
    try {
      await runMemoryJobsOnce();
      expect(jobRow(jobId)?.status).toBe("pending");
    } finally {
      setConfig("memory", {
        jobs: { slowLlmConcurrency: 8, fastConcurrency: 8 },
      });
    }

    // Back on the substrate the same row IS claimed, and the dispatch guard
    // completes it as a no-op (the v1 Qdrant client is not initialized).
    await runMemoryJobsOnce();
    expect(jobRow(jobId)?.status).toBe("completed");
  });
});
