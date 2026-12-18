import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { eq } from "drizzle-orm";

import { jsonObjectSchema } from "../../../__tests__/helpers/json-object-schema.js";
import { setConfig } from "../../../__tests__/helpers/set-config.js";
import {
  type AssistantConfig,
  AssistantConfigSchema,
} from "../../../config/schema.js";
import { _resetQdrantBreaker } from "../../../persistence/embeddings/qdrant-circuit-breaker.js";
import {
  claimMemoryJobs,
  enqueueMemoryJob,
} from "../../../persistence/jobs-store.js";
import {
  clearLifecycleQuiesce,
  setLifecycleQuiesce,
} from "../../../persistence/lifecycle-quiesce.js";

/**
 * Tests for v1/v2 mutual exclusion in `maybeEnqueueGraphMaintenanceJobs`.
 *
 * The schedule is mutually exclusive: when `memory.v2.enabled` is true,
 * only `memory_v2_consolidate` is scheduled; otherwise the four v1
 * entries (decay, consolidate, pattern_scan, narrative) fire and the v2
 * entry does not.
 *
 * Coverage:
 *   - Config off → only v1 entries fire (no `memory_v2_consolidate`).
 *   - Config on, no prior checkpoint → only the v2 entry fires.
 *   - Config on, recent checkpoint → no v2 row (interval not yet elapsed).
 *   - Config on, stale checkpoint → v2 row enqueued, checkpoint refreshed.
 *
 * The sweep job is intentionally NOT scheduled here: it is wired into the
 * `graph_extract` debounce in `indexer.ts`. Those triggers are covered by
 * the separate trigger-path tests; this file owns only the cron entries.
 *
 * Tests use a temp workspace pinned via `CADET_WORKSPACE_DIR` so the DB
 * lives under `tmpdir()` and `~/.cadet/` is never touched.
 */

let tmpWorkspace: string;
let previousWorkspaceEnv: string | undefined;

beforeAll(() => {
  tmpWorkspace = mkdtempSync(join(tmpdir(), "memory-v2-schedule-test-"));
  previousWorkspaceEnv = process.env.CADET_WORKSPACE_DIR;
  process.env.CADET_WORKSPACE_DIR = tmpWorkspace;
});

afterAll(() => {
  if (previousWorkspaceEnv === undefined) {
    delete process.env.CADET_WORKSPACE_DIR;
  } else {
    process.env.CADET_WORKSPACE_DIR = previousWorkspaceEnv;
  }
  rmSync(tmpWorkspace, { recursive: true, force: true });
});

const { getMemoryDb } = await import("../../../persistence/db-connection.js");
const { initializeDb } = await import("../../../persistence/db-init.js");
const { resetTestTables } = await import("../../../persistence/raw-query.js");
const { memoryJobs } = (await import("../../../persistence/schema/index.js"))
  .schema;
const { applyNestedDefaults } = await import("../../../config/loader.js");
const { getMemoryCheckpoint, setMemoryCheckpoint, deleteMemoryCheckpoint } =
  await import("../../../persistence/checkpoints.js");
const {
  GRAPH_MAINTENANCE_CHECKPOINTS,
  maybeEnqueueRetrospectiveSweepJob,
  RETROSPECTIVE_SWEEP_CHECKPOINT,
  maybeEnqueueGraphMaintenanceJobs,
  consolidationFailureBackoffMs,
} = await import("./jobs-worker.js");
const { CONSOLIDATION_FAILURE_CHECKPOINT_KEY } =
  await import("./substrate/consolidation-job.js");
const CONSOLIDATE_CHECKPOINT_KEY = "memory_v2_consolidate_last_run";

function buildConfig(overrides: {
  memoryEnabled?: boolean;
  v2Enabled?: boolean;
  intervalHours?: number;
  maxBufferLines?: number | null;
  substrateIntervalHours?: number;
}) {
  const partial = applyNestedDefaults({});
  if (overrides.memoryEnabled !== undefined) {
    partial.memory.enabled = overrides.memoryEnabled;
  }
  if (overrides.v2Enabled !== undefined) {
    partial.memory.v2.enabled = overrides.v2Enabled;
  }
  if (overrides.intervalHours !== undefined) {
    partial.memory.v2.consolidation_interval_hours = overrides.intervalHours;
  }
  if (overrides.maxBufferLines !== undefined) {
    partial.memory.v2.consolidation_max_buffer_lines = overrides.maxBufferLines;
  }
  if (overrides.substrateIntervalHours !== undefined) {
    partial.memory.substrate.consolidation_interval_hours =
      overrides.substrateIntervalHours;
  }
  return partial;
}

function writeBuffer(lineCount: number): void {
  const memoryDir = join(tmpWorkspace, "memory");
  mkdirSync(memoryDir, { recursive: true });
  const entries = Array.from(
    { length: lineCount },
    (_, i) => `- [Jan 15, 2:${String(i).padStart(2, "0")} PM] note ${i}`,
  );
  writeFileSync(join(memoryDir, "buffer.md"), entries.join("\n") + "\n");
}

function removeBuffer(): void {
  rmSync(join(tmpWorkspace, "memory", "buffer.md"), { force: true });
}

/** Backdate the buffer's mtime so tests can exercise the staleness override. */
function backdateBuffer(mtimeMs: number): void {
  const when = new Date(mtimeMs);
  utimesSync(join(tmpWorkspace, "memory", "buffer.md"), when, when);
}

function countPendingJobs(
  type: (typeof memoryJobs.$inferSelect)["type"],
): number {
  return getMemoryDb()!
    .select()
    .from(memoryJobs)
    .where(eq(memoryJobs.type, type))
    .all().length;
}

function consolidationJobPayloads(): Record<string, unknown>[] {
  return getMemoryDb()!
    .select({ payload: memoryJobs.payload })
    .from(memoryJobs)
    .where(eq(memoryJobs.type, "memory_v2_consolidate"))
    .all()
    .map((row) => jsonObjectSchema.parse(JSON.parse(row.payload)));
}

// Initialize the DB once for the file; clear per-test tables in beforeEach
// rather than tearing down the singleton, which is slow because it re-runs
// every migration on the next access.
await initializeDb();

// Open the memory connection now, while CADET_WORKSPACE_DIR still points at the
// migrated per-process workspace. beforeAll swaps it to a fresh dir; without
// pinning here, the first getMemoryDb() below would lazily open
// assistant-memory.db in the swapped (empty) workspace and fail with
// "no such table: memory_jobs".
getMemoryDb();

beforeEach(() => {
  // Clear job + checkpoint state so each test starts from zero rows. Other
  // tables stay intact — the worker only inspects these two. memory_jobs lives
  // in the dedicated memory connection; memory_checkpoints in main.
  getMemoryDb()!.run("DELETE FROM memory_jobs");
  resetTestTables("memory_checkpoints");
});

// ---------------------------------------------------------------------------

describe("maybeEnqueueGraphMaintenanceJobs — memory v2 consolidation", () => {
  test("does not enqueue consolidate when config.memory.v2.enabled is off", () => {
    const config = buildConfig({ v2Enabled: false, intervalHours: 1 });

    maybeEnqueueGraphMaintenanceJobs(config, Date.now());

    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
  });

  test("enqueues consolidate when v2 is on and no checkpoint exists", () => {
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });
    writeBuffer(15);

    maybeEnqueueGraphMaintenanceJobs(config, Date.now());

    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
    expect(consolidationJobPayloads()).toEqual([{ trigger: "automatic" }]);
    // v1 entries are suppressed when v2 is active.
    expect(countPendingJobs("graph_decay")).toBe(0);
    expect(countPendingJobs("graph_consolidate")).toBe(0);
    expect(countPendingJobs("graph_pattern_scan")).toBe(0);
    expect(countPendingJobs("graph_narrative_refine")).toBe(0);
  });

  test("does not enqueue consolidate when global memory is disabled", () => {
    const config = buildConfig({
      memoryEnabled: false,
      v2Enabled: true,
      intervalHours: 1,
    });
    writeBuffer(15);

    maybeEnqueueGraphMaintenanceJobs(config, Date.now());

    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
    expect(countPendingJobs("graph_consolidate")).toBe(0);
  });

  test("does not enqueue consolidate before the interval has elapsed", () => {
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });

    const now = Date.now();
    // Stamp checkpoint to "1 minute ago"; interval is 1h, so elapsed << interval.
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, String(now - 60_000));

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
  });

  test("enqueues consolidate again once the interval elapses", () => {
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });
    writeBuffer(15);

    const now = Date.now();
    // Stamp checkpoint to >1h ago.
    setMemoryCheckpoint(
      CONSOLIDATE_CHECKPOINT_KEY,
      String(now - 2 * 60 * 60 * 1000),
    );

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
    expect(consolidationJobPayloads()).toEqual([{ trigger: "automatic" }]);
  });

  test("respects a custom consolidation_interval_hours value", () => {
    const config = buildConfig({ v2Enabled: true, intervalHours: 6 });
    writeBuffer(15);

    const now = Date.now();
    // 4h elapsed — under the configured 6h interval.
    setMemoryCheckpoint(
      CONSOLIDATE_CHECKPOINT_KEY,
      String(now - 4 * 60 * 60 * 1000),
    );

    maybeEnqueueGraphMaintenanceJobs(config, now);
    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);

    // 7h elapsed — over the configured 6h interval.
    setMemoryCheckpoint(
      CONSOLIDATE_CHECKPOINT_KEY,
      String(now - 7 * 60 * 60 * 1000),
    );

    maybeEnqueueGraphMaintenanceJobs(config, now);
    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("memory.substrate.consolidation_interval_hours overrides the memory.v2 value", () => {
    // v2 says every hour; substrate says every 6 hours. The substrate key
    // wins, so a 4h-old checkpoint (over the v2 interval, under the
    // substrate one) must not enqueue.
    const config = buildConfig({
      v2Enabled: true,
      intervalHours: 1,
      substrateIntervalHours: 6,
    });
    writeBuffer(15);

    const now = Date.now();
    setMemoryCheckpoint(
      CONSOLIDATE_CHECKPOINT_KEY,
      String(now - 4 * 60 * 60 * 1000),
    );

    maybeEnqueueGraphMaintenanceJobs(config, now);
    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);

    // 7h elapsed — over the substrate's 6h interval.
    setMemoryCheckpoint(
      CONSOLIDATE_CHECKPOINT_KEY,
      String(now - 7 * 60 * 60 * 1000),
    );

    maybeEnqueueGraphMaintenanceJobs(config, now);
    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("v1 maintenance entries are suppressed when v2 is active", () => {
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });
    writeBuffer(15);

    // No checkpoints set — every entry would be due if it were scheduled.
    deleteMemoryCheckpoint("graph_maintenance:decay:last_run");
    deleteMemoryCheckpoint("graph_maintenance:consolidate:last_run");
    deleteMemoryCheckpoint("graph_maintenance:pattern_scan:last_run");
    deleteMemoryCheckpoint("graph_maintenance:narrative:last_run");
    deleteMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY);

    maybeEnqueueGraphMaintenanceJobs(config, Date.now());

    expect(countPendingJobs("graph_decay")).toBe(0);
    expect(countPendingJobs("graph_consolidate")).toBe(0);
    expect(countPendingJobs("graph_pattern_scan")).toBe(0);
    expect(countPendingJobs("graph_narrative_refine")).toBe(0);
    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("v2-off path fires v1 entries and does not enqueue v2", () => {
    const config = buildConfig({ v2Enabled: false, intervalHours: 1 });

    deleteMemoryCheckpoint("graph_maintenance:decay:last_run");
    deleteMemoryCheckpoint("graph_maintenance:consolidate:last_run");
    deleteMemoryCheckpoint("graph_maintenance:pattern_scan:last_run");
    deleteMemoryCheckpoint("graph_maintenance:narrative:last_run");
    deleteMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY);

    maybeEnqueueGraphMaintenanceJobs(config, Date.now());

    expect(countPendingJobs("graph_decay")).toBe(1);
    expect(countPendingJobs("graph_consolidate")).toBe(1);
    expect(countPendingJobs("graph_pattern_scan")).toBe(1);
    expect(countPendingJobs("graph_narrative_refine")).toBe(1);
    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
  });
});

describe("maybeEnqueueGraphMaintenanceJobs — buffer-size trigger", () => {
  test("default threshold (100 lines) fires once the buffer reaches it", () => {
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });

    const now = Date.now();
    // Recent checkpoint so the time-based trigger does not fire.
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, String(now - 60_000));
    writeBuffer(100);

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("explicit null disables the size trigger", () => {
    const config = buildConfig({
      v2Enabled: true,
      intervalHours: 1,
      maxBufferLines: null,
    });

    const now = Date.now();
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, String(now - 60_000));
    writeBuffer(500);

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
  });

  test("enqueues when buffer reaches the threshold even if interval not elapsed", () => {
    const config = buildConfig({
      v2Enabled: true,
      intervalHours: 1,
      maxBufferLines: 5,
    });

    const now = Date.now();
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, String(now - 60_000));
    writeBuffer(10);

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
    // Checkpoint refreshed so the time-based branch doesn't re-fire.
    expect(getMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY)).toBe(String(now));
  });

  test("does not re-fire on every tick while buffer stays over threshold", () => {
    const config = buildConfig({
      v2Enabled: true,
      intervalHours: 1,
      maxBufferLines: 5,
    });

    const now = Date.now();
    // Recent checkpoint so the time-based branch never fires across ticks —
    // the only thing that could re-enqueue is the size branch.
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, String(now - 60_000));
    writeBuffer(10);

    // Simulate several worker ticks with the buffer still over threshold and
    // the first-tick job still pending (nothing has drained it yet).
    maybeEnqueueGraphMaintenanceJobs(config, now);
    maybeEnqueueGraphMaintenanceJobs(config, now + 1_000);
    maybeEnqueueGraphMaintenanceJobs(config, now + 2_000);

    // A pending consolidate job dedupes the later ticks — only one enqueue.
    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("does not enqueue when buffer is under the threshold", () => {
    const config = buildConfig({
      v2Enabled: true,
      intervalHours: 1,
      maxBufferLines: 5,
    });

    const now = Date.now();
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, String(now - 60_000));
    writeBuffer(3);

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
  });

  test("treats missing buffer file as zero lines", () => {
    const config = buildConfig({
      v2Enabled: true,
      intervalHours: 1,
      maxBufferLines: 1,
    });

    const now = Date.now();
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, String(now - 60_000));
    removeBuffer();

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
  });

  test("does not double-enqueue when both triggers would fire", () => {
    const config = buildConfig({
      v2Enabled: true,
      intervalHours: 1,
      maxBufferLines: 5,
    });

    const now = Date.now();
    // Stale checkpoint so time-based fires, AND buffer over threshold.
    setMemoryCheckpoint(
      CONSOLIDATE_CHECKPOINT_KEY,
      String(now - 2 * 60 * 60 * 1000),
    );
    writeBuffer(10);

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("size trigger inert when v2 is disabled", () => {
    const config = buildConfig({
      v2Enabled: false,
      intervalHours: 1,
      maxBufferLines: 1,
    });

    writeBuffer(100);

    maybeEnqueueGraphMaintenanceJobs(config, Date.now());

    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
  });

  test("size trigger inert when global memory is disabled", () => {
    const config = buildConfig({
      memoryEnabled: false,
      v2Enabled: true,
      intervalHours: 1,
      maxBufferLines: 1,
    });

    writeBuffer(100);

    maybeEnqueueGraphMaintenanceJobs(config, Date.now());

    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
  });
});

describe("maybeEnqueueGraphMaintenanceJobs — consolidation failure backoff", () => {
  const MINUTE_MS = 60 * 1000;
  const HOUR_MS = 60 * MINUTE_MS;

  function seedFailureState(
    consecutiveFailures: number,
    lastFailureAt: number,
    kind: "billing" | "transient" = "transient",
  ): void {
    setMemoryCheckpoint(
      CONSOLIDATION_FAILURE_CHECKPOINT_KEY,
      JSON.stringify({ consecutiveFailures, lastFailureAt, kind }),
    );
  }

  test("interval trigger is skipped inside the backoff window and the checkpoint does not advance", () => {
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });
    const now = Date.now();
    const staleCheckpoint = String(now - 2 * HOUR_MS);
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, staleCheckpoint);
    writeBuffer(15);
    // One failure a minute ago → 5min backoff, 4min remaining.
    seedFailureState(1, now - MINUTE_MS);

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
    expect(getMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY)).toBe(
      staleCheckpoint,
    );
  });

  test("size trigger is skipped inside the backoff window and the checkpoint does not advance", () => {
    const config = buildConfig({
      v2Enabled: true,
      intervalHours: 1,
      maxBufferLines: 5,
    });
    const now = Date.now();
    const recentCheckpoint = String(now - MINUTE_MS);
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, recentCheckpoint);
    writeBuffer(10);
    seedFailureState(1, now - MINUTE_MS);

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
    expect(getMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY)).toBe(
      recentCheckpoint,
    );
  });

  test("enqueue resumes on the first tick after the backoff elapses", () => {
    const config = buildConfig({
      v2Enabled: true,
      intervalHours: 1,
      maxBufferLines: 5,
    });
    const now = Date.now();
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, String(now - MINUTE_MS));
    writeBuffer(10);
    seedFailureState(1, now - MINUTE_MS);

    // Inside the 5min window: skipped.
    maybeEnqueueGraphMaintenanceJobs(config, now);
    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);

    // Past the window: the size trigger fires.
    maybeEnqueueGraphMaintenanceJobs(config, now + 6 * MINUTE_MS);
    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("interval trigger resumes after the backoff elapses without waiting a full interval", () => {
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });
    const now = Date.now();
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, String(now - 2 * HOUR_MS));
    writeBuffer(15);
    // 5min backoff already elapsed.
    seedFailureState(1, now - 6 * MINUTE_MS);

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("transient backoff grows with the failure count", () => {
    const config = buildConfig({
      v2Enabled: true,
      intervalHours: 1,
      maxBufferLines: 5,
    });
    const now = Date.now();
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, String(now - MINUTE_MS));
    writeBuffer(10);
    // Three transient failures → 20min backoff; 6min elapsed (past the
    // single-failure 5min window) must still skip.
    seedFailureState(3, now - 6 * MINUTE_MS);

    maybeEnqueueGraphMaintenanceJobs(config, now);
    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);

    // 21min elapsed → the 20min window is over.
    seedFailureState(3, now - 21 * MINUTE_MS);
    maybeEnqueueGraphMaintenanceJobs(config, now);
    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("transient backoff never delays more than 30 minutes", () => {
    const config = buildConfig({
      v2Enabled: true,
      intervalHours: 1,
      maxBufferLines: 5,
    });
    const now = Date.now();
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, String(now - MINUTE_MS));
    writeBuffer(10);
    // Ten transient failures — uncapped doubling would be days, the 30min
    // cap keeps 31min elapsed enough to resume.
    seedFailureState(10, now - 31 * MINUTE_MS);

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("a single billing failure already waits the 1-hour base", () => {
    const config = buildConfig({
      v2Enabled: true,
      intervalHours: 1,
      maxBufferLines: 5,
    });
    const now = Date.now();
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, String(now - MINUTE_MS));
    writeBuffer(10);
    // 30min elapsed — a transient failure would have resumed at 5min, but a
    // billing failure holds for the full hour.
    seedFailureState(1, now - 30 * MINUTE_MS, "billing");

    maybeEnqueueGraphMaintenanceJobs(config, now);
    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);

    // 61min elapsed → the 1h window is over.
    seedFailureState(1, now - 61 * MINUTE_MS, "billing");
    maybeEnqueueGraphMaintenanceJobs(config, now);
    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("a corrupt failure-state payload does not gate enqueues", () => {
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });
    const now = Date.now();
    setMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY, String(now - 2 * HOUR_MS));
    writeBuffer(15);
    setMemoryCheckpoint(CONSOLIDATION_FAILURE_CHECKPOINT_KEY, "not-json");

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });
});

describe("consolidationFailureBackoffMs", () => {
  const MINUTE_MS = 60 * 1000;
  const HOUR_MS = 60 * MINUTE_MS;

  test("transient: doubles from a 5-minute base per consecutive failure", () => {
    expect(consolidationFailureBackoffMs("transient", 1, HOUR_MS)).toBe(
      5 * MINUTE_MS,
    );
    expect(consolidationFailureBackoffMs("transient", 2, HOUR_MS)).toBe(
      10 * MINUTE_MS,
    );
    expect(consolidationFailureBackoffMs("transient", 3, HOUR_MS)).toBe(
      20 * MINUTE_MS,
    );
  });

  test("transient: caps at 30 minutes regardless of the configured interval", () => {
    expect(consolidationFailureBackoffMs("transient", 4, HOUR_MS)).toBe(
      30 * MINUTE_MS,
    );
    expect(consolidationFailureBackoffMs("transient", 1000, 12 * HOUR_MS)).toBe(
      30 * MINUTE_MS,
    );
  });

  test("billing: doubles from a 1-hour base per consecutive failure", () => {
    expect(consolidationFailureBackoffMs("billing", 1, HOUR_MS)).toBe(HOUR_MS);
    expect(consolidationFailureBackoffMs("billing", 2, HOUR_MS)).toBe(
      2 * HOUR_MS,
    );
    expect(consolidationFailureBackoffMs("billing", 3, HOUR_MS)).toBe(
      4 * HOUR_MS,
    );
  });

  test("billing: caps at 6 hours for a shorter configured interval", () => {
    expect(consolidationFailureBackoffMs("billing", 4, HOUR_MS)).toBe(
      6 * HOUR_MS,
    );
    expect(consolidationFailureBackoffMs("billing", 1000, HOUR_MS)).toBe(
      6 * HOUR_MS,
    );
  });

  test("billing: cap rises to the configured interval when it exceeds 6 hours", () => {
    expect(consolidationFailureBackoffMs("billing", 10, 12 * HOUR_MS)).toBe(
      12 * HOUR_MS,
    );
  });
});

describe("maybeEnqueueGraphMaintenanceJobs — min buffer lines noop", () => {
  test("skips scheduled consolidation when buffer is under 10 lines", () => {
    // GIVEN v2 consolidation is enabled and the interval has elapsed
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });
    const now = Date.now();
    setMemoryCheckpoint(
      CONSOLIDATE_CHECKPOINT_KEY,
      String(now - 2 * 60 * 60 * 1000),
    );
    // AND the buffer has fewer than 10 lines
    writeBuffer(5);

    // WHEN the schedule runs
    maybeEnqueueGraphMaintenanceJobs(config, now);

    // THEN no consolidation job is enqueued
    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
    // AND the checkpoint advances so the skip doesn't re-fire next tick
    expect(getMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY)).toBe(String(now));
  });

  test("allows scheduled consolidation when buffer has exactly 10 lines", () => {
    // GIVEN v2 consolidation is enabled and the interval has elapsed
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });
    const now = Date.now();
    setMemoryCheckpoint(
      CONSOLIDATE_CHECKPOINT_KEY,
      String(now - 2 * 60 * 60 * 1000),
    );
    // AND the buffer has exactly 10 lines
    writeBuffer(10);

    // WHEN the schedule runs
    maybeEnqueueGraphMaintenanceJobs(config, now);

    // THEN consolidation is enqueued
    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("skips scheduled consolidation when buffer file is missing", () => {
    // GIVEN v2 consolidation is enabled and the interval has elapsed
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });
    const now = Date.now();
    setMemoryCheckpoint(
      CONSOLIDATE_CHECKPOINT_KEY,
      String(now - 2 * 60 * 60 * 1000),
    );
    // AND no buffer file exists (0 lines)
    removeBuffer();

    // WHEN the schedule runs
    maybeEnqueueGraphMaintenanceJobs(config, now);

    // THEN no consolidation job is enqueued
    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
    // AND the checkpoint advances
    expect(getMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY)).toBe(String(now));
  });

  test("size-based trigger is independent of the min-lines noop", () => {
    // GIVEN the time-based interval has elapsed but the buffer has fewer
    // than 10 lines, while exceeding the configured maxBufferLines threshold
    const config = buildConfig({
      v2Enabled: true,
      intervalHours: 1,
      maxBufferLines: 5,
    });
    const now = Date.now();
    setMemoryCheckpoint(
      CONSOLIDATE_CHECKPOINT_KEY,
      String(now - 2 * 60 * 60 * 1000),
    );
    writeBuffer(8);

    // WHEN the schedule runs
    maybeEnqueueGraphMaintenanceJobs(config, now);

    // THEN consolidation is enqueued via the size trigger despite the
    // time-based schedule being nooped (8 < 10 min lines, but 8 >= 5 max)
    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("staleness override: a small buffer unwritten for a full interval drains anyway", () => {
    // GIVEN v2 consolidation is enabled and the interval has elapsed
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });
    const now = Date.now();
    setMemoryCheckpoint(
      CONSOLIDATE_CHECKPOINT_KEY,
      String(now - 2 * 60 * 60 * 1000),
    );
    // AND the buffer has fewer than 10 lines but was last written over a
    // full interval ago (nothing new is arriving)
    writeBuffer(3);
    backdateBuffer(now - 2 * 60 * 60 * 1000);

    // WHEN the schedule runs
    maybeEnqueueGraphMaintenanceJobs(config, now);

    // THEN consolidation is enqueued despite the min-lines threshold —
    // without the override these 3 facts would re-skip every interval forever
    expect(countPendingJobs("memory_v2_consolidate")).toBe(1);
  });

  test("staleness override does not fire while the buffer is still being written", () => {
    // GIVEN the interval has elapsed and a small buffer written just now
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });
    const now = Date.now();
    setMemoryCheckpoint(
      CONSOLIDATE_CHECKPOINT_KEY,
      String(now - 2 * 60 * 60 * 1000),
    );
    writeBuffer(3);

    // WHEN the schedule runs
    maybeEnqueueGraphMaintenanceJobs(config, now);

    // THEN the min-lines noop still applies (fresh mtime = entries arriving)
    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
    expect(getMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY)).toBe(String(now));
  });

  test("staleness override never drains an empty buffer", () => {
    // GIVEN the interval has elapsed and an empty-but-present, stale buffer
    const config = buildConfig({ v2Enabled: true, intervalHours: 1 });
    const now = Date.now();
    setMemoryCheckpoint(
      CONSOLIDATE_CHECKPOINT_KEY,
      String(now - 2 * 60 * 60 * 1000),
    );
    writeBuffer(0);
    backdateBuffer(now - 2 * 60 * 60 * 1000);

    // WHEN the schedule runs
    maybeEnqueueGraphMaintenanceJobs(config, now);

    // THEN nothing is enqueued (no work) and the checkpoint advances
    expect(countPendingJobs("memory_v2_consolidate")).toBe(0);
    expect(getMemoryCheckpoint(CONSOLIDATE_CHECKPOINT_KEY)).toBe(String(now));
  });
});

const { registerJobHandler, runMemoryJobsOnce } =
  await import("./jobs-worker.js");
const { WorkspaceHeartbeatService } =
  await import("../../../workspace/heartbeat-service.js");

const jobsStore = await import("../../../persistence/jobs-store.js");
const maintenance = await import("../../../persistence/db-maintenance.js");
const diskGuard = await import("../../../daemon/disk-pressure-guard.js");
const firstMessage = await import("../../../runtime/pre-first-message-gate.js");

describe("background workers disk pressure gate", () => {
  beforeEach(() => {
    spyOn(firstMessage, "hasReceivedUserMessage").mockReturnValue(true);
    const status = diskGuard.getDiskPressureStatus();
    spyOn(diskGuard, "getDiskPressureStatus").mockReturnValue({
      ...status,
      enabled: true,
      state: "critical",
      locked: true,
      acknowledged: true,
      overrideActive: false,
      effectivelyLocked: true,
      lockId: "disk-pressure-test",
      usagePercent: 98,
      thresholdPercent: 95,
      blockedCapabilities: ["agent-turns", "background-work", "remote-ingress"],
    });
  });

  afterEach(() => {
    mock.restore();
  });

  test("memory jobs worker skips before claiming or maintenance writes", async () => {
    const stalled = spyOn(jobsStore, "failStalledJobs");
    const claim = spyOn(jobsStore, "claimMemoryJobs");
    const maintain = spyOn(maintenance, "maybeRunDbMaintenance");
    const checkpoint = spyOn(maintenance, "maybeRunPassiveWalCheckpoint");

    const processed = await runMemoryJobsOnce({ enableScheduledCleanup: true });

    expect(processed).toBe(0);
    expect(stalled).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(maintain).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
  });

  test("workspace heartbeat skips auto-commit checks while locked", async () => {
    const getServices = mock(() => new Map());
    const heartbeat = new WorkspaceHeartbeatService({ getServices });

    const result = await heartbeat.check();

    expect(result).toEqual({ checked: 0, committed: 0, skipped: 0, failed: 0 });
    expect(getServices).not.toHaveBeenCalled();
  });
});

type CompletionRecord = {
  type: string;
  conversationId: string;
  completedAt: number;
};
const completions: CompletionRecord[] = [];

// Slow-lane handler: blocks for SLOW_DELAY_MS. The test asserts every fast
// job completes before any slow job — a single 200ms window is plenty.
const SLOW_DELAY_MS = 200;

describe("memory jobs worker lane scheduling", () => {
  beforeAll(() => {
    setConfig("memory", {
      v2: { enabled: false },
      jobs: {
        slowLlmConcurrency: 1,
        fastConcurrency: 5,
        embedConcurrency: 1,
        workerConcurrency: 2,
      },
    });
    registerJobHandler("graph_consolidate", async (job) => {
      await new Promise((resolve) => setTimeout(resolve, SLOW_DELAY_MS));
      completions.push({
        type: "graph_consolidate",
        conversationId:
          typeof job.payload.scopeId === "string" ? job.payload.scopeId : "",
        completedAt: Date.now(),
      });
      return 0;
    });
    // Fake handlers for the types this test instruments — the registry is the
    // injection seam, so no `mock.module` of the handler modules.
    registerJobHandler("memory_v2_activation_recompute", async (job) => {
      completions.push({
        type: "memory_v2_activation_recompute",
        conversationId:
          typeof job.payload.scopeId === "string" ? job.payload.scopeId : "",
        completedAt: Date.now(),
      });
      return 0;
    });
    registerJobHandler("memory_v2_migrate", async () => {});
    registerJobHandler("memory_v2_reembed", async () => {});
  });

  beforeEach(() => {
    completions.length = 0;
    _resetQdrantBreaker();
  });

  test("fast lane completes before slow lane releases its slot", async () => {
    // 5 slow `graph_consolidate` jobs across distinct scopes (so they would
    // serialize behind a single shared pool) plus 5 fast
    // `memory_v2_activation_recompute` jobs across distinct scopes.
    for (let i = 0; i < 5; i++) {
      enqueueMemoryJob("graph_consolidate", { scopeId: `slow-${i}` });
    }
    for (let i = 0; i < 5; i++) {
      enqueueMemoryJob("memory_v2_activation_recompute", {
        scopeId: `fast-${i}`,
      });
    }

    await runMemoryJobsOnce();

    const fastDone = completions.filter(
      (c) => c.type === "memory_v2_activation_recompute",
    );
    const slowDone = completions.filter((c) => c.type === "graph_consolidate");

    // Slow lane is capped at 1 in this test, so only 1 slow job ran in this
    // tick. Fast lane has cap 2, but with 5 fast jobs it runs all 5 because
    // each handler resolves on the next microtask.
    expect(fastDone).toHaveLength(5);
    expect(slowDone).toHaveLength(1);

    // Head-of-line guarantee: every fast completion timestamp must precede
    // the (single) slow completion timestamp. Under the old shared pool with
    // workerConcurrency=2 and 1 slow slot occupied, this still held only if
    // a fast slot freed up first — but with 2 slow jobs in flight (the old
    // claim path would have claimed multiple slow jobs into the shared pool)
    // both slots would be pinned for SLOW_DELAY_MS and fast work would queue
    // behind. With the lane scheduler, fast work has its own pool.
    const earliestSlow = Math.min(...slowDone.map((c) => c.completedAt));
    for (const fast of fastDone) {
      expect(fast.completedAt).toBeLessThan(earliestSlow);
    }

    // Sanity: exactly 1 of the 5 enqueued slow jobs reached `completed` (the
    // slow lane's per-tick budget). The other 4 are still pending and will be
    // picked up on subsequent ticks. (FIFO ordering inside the slow lane is
    // covered separately in jobs-store-qdrant-breaker.test.ts.)
    //
    // Note: a sixth `graph_consolidate` row may also appear here — the
    // `maybeEnqueueGraphMaintenanceJobs` tail of `runMemoryJobsOnce` enqueues
    // its own maintenance job whose checkpoint is missing in this fresh DB.
    // That row is irrelevant; we only care about the completed-vs-pending
    // counts of jobs we explicitly seeded.
    const completedSlow = countSlowByStatus("completed");
    expect(completedSlow).toBe(1);
  });
});

function countSlowByStatus(
  status: "pending" | "running" | "completed",
): number {
  const db = getMemoryDb()!;
  return db
    .select()
    .from(memoryJobs)
    .where(eq(memoryJobs.type, "graph_consolidate"))
    .all()
    .filter((row) => row.status === status).length;
}

describe("maybeEnqueueGraphMaintenanceJobs — PKB filing/compaction", () => {
  const FILING_KEY = GRAPH_MAINTENANCE_CHECKPOINTS.pkbFiling;
  const COMPACTION_KEY = GRAPH_MAINTENANCE_CHECKPOINTS.pkbCompaction;

  /** A checkpoint value far older than any PKB interval, so the job is due. */
  function staleCheckpoint(nowMs: number): string {
    return String(nowMs - 1000 * 60 * 60 * 1000);
  }

  function buildConfig(overrides: {
    v2Enabled?: boolean;
    filingEnabled?: boolean;
    compactionEnabled?: boolean;
    activeHoursStart?: number | null;
    activeHoursEnd?: number | null;
  }) {
    const partial = applyNestedDefaults({});
    if (overrides.v2Enabled !== undefined) {
      partial.memory.v2.enabled = overrides.v2Enabled;
    }
    if (overrides.filingEnabled !== undefined) {
      partial.filing.enabled = overrides.filingEnabled;
    }
    if (overrides.compactionEnabled !== undefined) {
      partial.filing.compactionEnabled = overrides.compactionEnabled;
    }
    if (overrides.activeHoursStart !== undefined) {
      partial.filing.activeHoursStart = overrides.activeHoursStart;
    }
    if (overrides.activeHoursEnd !== undefined) {
      partial.filing.activeHoursEnd = overrides.activeHoursEnd;
    }
    return partial;
  }

  function writePkbBuffer(content: string): void {
    const pkbDir = join(tmpWorkspace, "pkb");
    mkdirSync(pkbDir, { recursive: true });
    writeFileSync(join(pkbDir, "buffer.md"), content);
  }

  function removePkbBuffer(): void {
    rmSync(join(tmpWorkspace, "pkb", "buffer.md"), { force: true });
  }

  beforeEach(removePkbBuffer);
  test("first tick with no checkpoints: seeds both without enqueuing", () => {
    const config = buildConfig({ v2Enabled: false });
    writePkbBuffer("- a filable fact\n");

    const now = Date.now();
    maybeEnqueueGraphMaintenanceJobs(config, now);

    // Nothing runs at boot — the first run lands a full interval after the
    // schedule's first sighting of the job.
    expect(countPendingJobs("pkb_filing")).toBe(0);
    expect(countPendingJobs("pkb_compaction")).toBe(0);
    expect(getMemoryCheckpoint(FILING_KEY)).toBe(String(now));
    expect(getMemoryCheckpoint(COMPACTION_KEY)).toBe(String(now));
  });

  test("enqueues filing and compaction on stale checkpoints when v1 is active", () => {
    const config = buildConfig({ v2Enabled: false });
    writePkbBuffer("- a filable fact\n");

    const now = Date.now();
    setMemoryCheckpoint(FILING_KEY, staleCheckpoint(now));
    setMemoryCheckpoint(COMPACTION_KEY, staleCheckpoint(now));
    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("pkb_filing")).toBe(1);
    // Compaction is skipped this tick — filing was just enqueued and both
    // jobs rewrite the PKB tree, so the exclusion gate defers it. Its
    // checkpoint is untouched, so the next tick picks it up.
    expect(countPendingJobs("pkb_compaction")).toBe(0);
    expect(getMemoryCheckpoint(FILING_KEY)).toBe(String(now));
    expect(getMemoryCheckpoint(COMPACTION_KEY)).toBe(staleCheckpoint(now));
  });

  test("does not enqueue PKB jobs when memory v2 is active", () => {
    const config = buildConfig({ v2Enabled: true });
    writePkbBuffer("- a filable fact\n");

    const now = Date.now();
    setMemoryCheckpoint(FILING_KEY, staleCheckpoint(now));
    setMemoryCheckpoint(COMPACTION_KEY, staleCheckpoint(now));
    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("pkb_filing")).toBe(0);
    expect(countPendingJobs("pkb_compaction")).toBe(0);
  });

  test("does not enqueue before the interval has elapsed", () => {
    const config = buildConfig({ v2Enabled: false });
    writePkbBuffer("- a filable fact\n");

    const now = Date.now();
    // Default filing interval is 4h; stamp the checkpoint one minute ago.
    setMemoryCheckpoint(FILING_KEY, String(now - 60_000));
    setMemoryCheckpoint(COMPACTION_KEY, String(now - 60_000));

    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("pkb_filing")).toBe(0);
    expect(countPendingJobs("pkb_compaction")).toBe(0);
  });

  test("respects the enabled flags independently", () => {
    const config = buildConfig({
      v2Enabled: false,
      filingEnabled: false,
      compactionEnabled: true,
    });
    writePkbBuffer("- a filable fact\n");

    const now = Date.now();
    setMemoryCheckpoint(FILING_KEY, staleCheckpoint(now));
    setMemoryCheckpoint(COMPACTION_KEY, staleCheckpoint(now));
    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("pkb_filing")).toBe(0);
    expect(countPendingJobs("pkb_compaction")).toBe(1);
    expect(getMemoryCheckpoint(COMPACTION_KEY)).toBe(String(now));
  });

  test("outside active hours: skips but advances the checkpoint", () => {
    const now = Date.now();
    const hour = new Date(now).getHours();
    const config = buildConfig({
      v2Enabled: false,
      // A two-hour window that does not include the current hour.
      activeHoursStart: (hour + 2) % 24,
      activeHoursEnd: (hour + 4) % 24,
    });
    writePkbBuffer("- a filable fact\n");

    setMemoryCheckpoint(FILING_KEY, staleCheckpoint(now));
    setMemoryCheckpoint(COMPACTION_KEY, staleCheckpoint(now));
    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("pkb_filing")).toBe(0);
    expect(countPendingJobs("pkb_compaction")).toBe(0);
    // Checkpoints advance so the next attempt lands a full interval later —
    // the interval cadence, not a busy-retry against a closed window.
    expect(getMemoryCheckpoint(FILING_KEY)).toBe(String(now));
    expect(getMemoryCheckpoint(COMPACTION_KEY)).toBe(String(now));
  });

  test("filing with an empty buffer: skips but advances the checkpoint", () => {
    const config = buildConfig({ v2Enabled: false, compactionEnabled: false });
    // Comment-only buffer counts as empty (`_`-prefixed lines are the
    // comment convention stripCommentLines removes).
    writePkbBuffer("_ nothing filable here\n\n");

    const now = Date.now();
    setMemoryCheckpoint(FILING_KEY, staleCheckpoint(now));
    maybeEnqueueGraphMaintenanceJobs(config, now);

    expect(countPendingJobs("pkb_filing")).toBe(0);
    expect(getMemoryCheckpoint(FILING_KEY)).toBe(String(now));
  });

  test("an active PKB job defers both types without advancing checkpoints", () => {
    const config = buildConfig({ v2Enabled: false });
    writePkbBuffer("- a filable fact\n");
    enqueueMemoryJob("pkb_compaction", {});

    const now = Date.now();
    setMemoryCheckpoint(FILING_KEY, staleCheckpoint(now));
    setMemoryCheckpoint(COMPACTION_KEY, staleCheckpoint(now));
    maybeEnqueueGraphMaintenanceJobs(config, now);

    // Nothing new enqueued while the pending compaction holds the PKB tree.
    expect(countPendingJobs("pkb_filing")).toBe(0);
    expect(countPendingJobs("pkb_compaction")).toBe(1);
    // Checkpoints untouched — the next worker tick retries.
    expect(getMemoryCheckpoint(FILING_KEY)).toBe(staleCheckpoint(now));
    expect(getMemoryCheckpoint(COMPACTION_KEY)).toBe(staleCheckpoint(now));
  });
});

describe("maybeEnqueueRetrospectiveSweepJob", () => {
  const SWEEP_INTERVAL_MS = 8 * 60 * 60 * 1000; // 8h default

  function buildConfig(
    overrides: { memoryEnabled?: boolean; retrospectiveEnabled?: boolean } = {},
  ): AssistantConfig {
    const config = AssistantConfigSchema.parse(applyNestedDefaults({}));
    if (overrides.memoryEnabled !== undefined) {
      config.memory.enabled = overrides.memoryEnabled;
    }
    if (overrides.retrospectiveEnabled !== undefined) {
      config.memory.retrospective.enabled = overrides.retrospectiveEnabled;
    }
    return config;
  }

  function countSweepJobs(): number {
    return getMemoryDb()!
      .select()
      .from(memoryJobs)
      .where(eq(memoryJobs.type, "memory_retrospective_sweep"))
      .all().length;
  }

  /** A checkpoint value older than the sweep interval, so the sweep is due. */
  function staleCheckpoint(nowMs: number): string {
    return String(nowMs - SWEEP_INTERVAL_MS - 60_000);
  }

  test("first tick with no checkpoint: seeds to now WITHOUT enqueuing", () => {
    const now = Date.now();

    const enqueued = maybeEnqueueRetrospectiveSweepJob(buildConfig(), now);

    expect(enqueued).toBe(false);
    expect(countSweepJobs()).toBe(0);
    expect(getMemoryCheckpoint(RETROSPECTIVE_SWEEP_CHECKPOINT)).toBe(
      String(now),
    );
  });

  test("enqueues once the interval has elapsed and advances the checkpoint", () => {
    const now = Date.now();
    setMemoryCheckpoint(RETROSPECTIVE_SWEEP_CHECKPOINT, staleCheckpoint(now));

    const enqueued = maybeEnqueueRetrospectiveSweepJob(buildConfig(), now);

    expect(enqueued).toBe(true);
    expect(countSweepJobs()).toBe(1);
    expect(getMemoryCheckpoint(RETROSPECTIVE_SWEEP_CHECKPOINT)).toBe(
      String(now),
    );
  });

  test("does not enqueue before the interval has elapsed", () => {
    const now = Date.now();
    setMemoryCheckpoint(
      RETROSPECTIVE_SWEEP_CHECKPOINT,
      String(now - SWEEP_INTERVAL_MS / 2),
    );

    const enqueued = maybeEnqueueRetrospectiveSweepJob(buildConfig(), now);

    expect(enqueued).toBe(false);
    expect(countSweepJobs()).toBe(0);
  });

  test("does not enqueue when memory is disabled", () => {
    const now = Date.now();
    setMemoryCheckpoint(RETROSPECTIVE_SWEEP_CHECKPOINT, staleCheckpoint(now));

    const enqueued = maybeEnqueueRetrospectiveSweepJob(
      buildConfig({ memoryEnabled: false }),
      now,
    );

    expect(enqueued).toBe(false);
    expect(countSweepJobs()).toBe(0);
  });

  test("does not enqueue when retrospectives are disabled, and leaves the checkpoint alone", () => {
    const now = Date.now();
    const stale = staleCheckpoint(now);
    setMemoryCheckpoint(RETROSPECTIVE_SWEEP_CHECKPOINT, stale);

    const enqueued = maybeEnqueueRetrospectiveSweepJob(
      buildConfig({ retrospectiveEnabled: false }),
      now,
    );

    expect(enqueued).toBe(false);
    expect(countSweepJobs()).toBe(0);
    // Checkpoint untouched, so re-enabling sweeps on the next tick rather
    // than waiting out another full interval.
    expect(getMemoryCheckpoint(RETROSPECTIVE_SWEEP_CHECKPOINT)).toBe(stale);

    expect(maybeEnqueueRetrospectiveSweepJob(buildConfig(), now)).toBe(true);
    expect(countSweepJobs()).toBe(1);
  });

  test("does not stack a second sweep while one is still in flight, but advances the checkpoint", () => {
    const now = Date.now();
    // A prior sweep is already pending.
    enqueueMemoryJob("memory_retrospective_sweep", {});
    setMemoryCheckpoint(RETROSPECTIVE_SWEEP_CHECKPOINT, staleCheckpoint(now));

    const enqueued = maybeEnqueueRetrospectiveSweepJob(buildConfig(), now);

    expect(enqueued).toBe(false);
    expect(countSweepJobs()).toBe(1); // no second copy
    expect(getMemoryCheckpoint(RETROSPECTIVE_SWEEP_CHECKPOINT)).toBe(
      String(now),
    );
  });
});

describe("memory job claim quiesce gate", () => {
  const QUIESCE_KEY = "lifecycle:quiesce_until";
  const ALL_LANES = { slowLlm: 1, fast: 1, embed: 1 };

  function jobStatus(id: string): string | undefined {
    return getMemoryDb()!
      .select({ status: memoryJobs.status })
      .from(memoryJobs)
      .where(eq(memoryJobs.id, id))
      .get()?.status;
  }

  beforeEach(() => {
    clearLifecycleQuiesce();
  });
  afterEach(() => {
    clearLifecycleQuiesce();
  });
  test("active lease: claimMemoryJobs claims nothing", () => {
    const jobId = enqueueMemoryJob("index_message_lexical", {});
    setLifecycleQuiesce(60_000);

    const claimed = claimMemoryJobs(ALL_LANES);

    expect(claimed).toHaveLength(0);
    expect(jobStatus(jobId)).toBe("pending");
  });

  test("no lease: claiming is fully open (fail-open default)", () => {
    const jobId = enqueueMemoryJob("index_message_lexical", {});

    const claimed = claimMemoryJobs(ALL_LANES);

    expect(claimed).toHaveLength(1);
    expect(jobStatus(jobId)).toBe("running");
  });

  test("expired lease: claiming is open again (TTL fail-open)", () => {
    setMemoryCheckpoint(QUIESCE_KEY, String(Date.now() - 1));
    const jobId = enqueueMemoryJob("index_message_lexical", {});

    const claimed = claimMemoryJobs(ALL_LANES);

    expect(claimed).toHaveLength(1);
    expect(jobStatus(jobId)).toBe("running");
  });

  test("worker tick under an active lease leaves the queue untouched", async () => {
    const jobId = enqueueMemoryJob("index_message_lexical", {});
    setLifecycleQuiesce(60_000);

    const processed = await runMemoryJobsOnce();

    expect(processed).toBe(0);
    expect(jobStatus(jobId)).toBe("pending");
  });
});

describe("runMemoryJobsOnce with memory disabled", () => {
  function seedMemoryEnabled(enabled: boolean): void {
    setConfig("memory", { enabled });
  }

  const processed: string[] = [];
  beforeAll(() => {
    registerJobHandler("index_message_lexical", async (job) => {
      processed.push(job.type);
    });
    registerJobHandler("memory_v2_activation_recompute", async (job) => {
      processed.push(job.type);
    });
  });
  function jobStatuses(
    type: (typeof memoryJobs.$inferSelect)["type"],
  ): string[] {
    return getMemoryDb()!
      .select({ status: memoryJobs.status })
      .from(memoryJobs)
      .where(eq(memoryJobs.type, type))
      .all()
      .map((row) => row.status);
  }

  beforeEach(() => {
    getMemoryDb()!.delete(memoryJobs).run();
    processed.length = 0;
    seedMemoryEnabled(false);
  });

  test("drains lexical jobs while leaving memory jobs pending", async () => {
    enqueueMemoryJob("index_message_lexical", { messageId: "msg-1" });
    // A fast-lane MEMORY job type: proves the restriction is by type, not
    // just by zeroing the slow/embed lane budgets.
    enqueueMemoryJob("memory_v2_activation_recompute", {});

    const ran = await runMemoryJobsOnce();

    expect(ran).toBe(1);
    expect(processed).toEqual(["index_message_lexical"]);
    expect(jobStatuses("index_message_lexical")).toEqual(["completed"]);
    expect(jobStatuses("memory_v2_activation_recompute")).toEqual(["pending"]);
  });

  test("drains both once memory is re-enabled", async () => {
    enqueueMemoryJob("index_message_lexical", { messageId: "msg-2" });
    enqueueMemoryJob("memory_v2_activation_recompute", {});

    seedMemoryEnabled(true);
    const ran = await runMemoryJobsOnce();

    expect(ran).toBe(2);
    expect(jobStatuses("index_message_lexical")).toEqual(["completed"]);
    expect(jobStatuses("memory_v2_activation_recompute")).toEqual([
      "completed",
    ]);
  });
});
