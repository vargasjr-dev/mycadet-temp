import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { captureLogs } from "../../__tests__/helpers/capture-logs.js";
import {
  applyWorkspaceMigrations,
  loadCheckpoints,
  rollbackWorkspaceMigrations,
} from "./runner.js";
import type { WorkspaceMigration } from "./types.js";

const fs = await import("node:fs");
const logWarnFn = mock((..._args: unknown[]) => {});
const logInfoFn = mock((..._args: unknown[]) => {});
captureLogs((level, args) => {
  if (level === "warn") {
    logWarnFn(...args);
  }
  if (level === "info") {
    logInfoFn(...args);
  }
});
let workspaceDir: string;
let checkpointPath: string;
const saved: string[] = [];
let restore: () => void;
beforeEach(() => {
  workspaceDir = fs.mkdtempSync(join(tmpdir(), "workspace-migrations-"));
  checkpointPath = join(workspaceDir, "data", ".workspace-migrations.json");
  saved.length = 0;
  logWarnFn.mockClear();
  logInfoFn.mockClear();
  const rename = fs.renameSync;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    rename(from, to);
    if (to === checkpointPath) {
      saved.push(fs.readFileSync(checkpointPath, "utf8"));
    }
  });
  restore = () => spy.mockRestore();
});
afterEach(() => {
  restore();
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});
function seedCheckpoint(contents: string) {
  fs.mkdirSync(join(workspaceDir, "data"), { recursive: true });
  fs.writeFileSync(checkpointPath, contents);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMigration(id: string, retryFailedCheckpoint = false) {
  return {
    id,
    description: `Migration ${id}`,
    retryFailedCheckpoint,
    run: mock<WorkspaceMigration["run"]>(() => {}),
    down: mock<NonNullable<WorkspaceMigration["down"]>>(() => {}),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("applyWorkspaceMigrations", () => {
  test("runs migrations in order", async () => {
    const m1 = makeMigration("001");
    const m2 = makeMigration("002");
    const callOrder: string[] = [];
    m1.run.mockImplementation(() => {
      callOrder.push("001");
    });
    m2.run.mockImplementation(() => {
      callOrder.push("002");
    });

    await applyWorkspaceMigrations(workspaceDir, [m1, m2]);

    expect(m1.run).toHaveBeenCalledTimes(1);
    expect(m2.run).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(["001", "002"]);
  });

  test("skips already-applied migrations", async () => {
    seedCheckpoint(
      JSON.stringify({
        applied: {
          "001": { appliedAt: "2025-01-01T00:00:00.000Z" },
        },
      }),
    );

    const m1 = makeMigration("001");
    const m2 = makeMigration("002");

    await applyWorkspaceMigrations(workspaceDir, [m1, m2]);

    expect(m1.run).not.toHaveBeenCalled();
    expect(m2.run).toHaveBeenCalledTimes(1);
  });

  test("logs a start line and returns applied/skipped/failed counts", async () => {
    // One already applied, one new — exercises both applied and skipped counts.
    seedCheckpoint(
      JSON.stringify({
        applied: {
          "001": { appliedAt: "2025-01-01T00:00:00.000Z", status: "completed" },
        },
      }),
    );

    const m1 = makeMigration("001");
    const m2 = makeMigration("002");

    const summary = await applyWorkspaceMigrations(workspaceDir, [m1, m2]);

    // One info log before all migrations, naming how many are registered.
    expect(logInfoFn).toHaveBeenCalledWith(
      "Running workspace migrations (2 registered)",
    );

    // One info log for the new migration that actually ran.
    expect(logInfoFn).toHaveBeenCalledWith(
      expect.stringContaining("Running workspace migration: 002"),
    );

    // Counts are returned for the caller to fold into its own startup log —
    // the runner no longer emits a standalone summary line.
    expect(summary).toEqual({ applied: 1, skipped: 1, failed: 0 });
  });

  test("counts a migration that throws as failed, not applied", async () => {
    const m1 = makeMigration("001");
    const m2 = makeMigration("002");
    m2.run.mockImplementation(() => {
      throw new Error("boom");
    });

    const summary = await applyWorkspaceMigrations(workspaceDir, [m1, m2]);

    expect(summary).toEqual({ applied: 1, skipped: 0, failed: 1 });
  });

  test("counts a pre-existing failed checkpoint as failed, not skipped", async () => {
    seedCheckpoint(
      JSON.stringify({
        applied: {
          "001": { appliedAt: "2025-01-01T00:00:00.000Z", status: "failed" },
        },
      }),
    );

    const m1 = makeMigration("001");
    const summary = await applyWorkspaceMigrations(workspaceDir, [m1]);

    // Non-retryable failed checkpoint: not re-run, surfaced as failed.
    expect(m1.run).not.toHaveBeenCalled();
    expect(summary).toEqual({ applied: 0, skipped: 0, failed: 1 });
  });

  test("writes checkpoint after each migration", async () => {
    const m1 = makeMigration("001");
    const m2 = makeMigration("002");
    m2.run.mockImplementation(() => {
      throw new Error("migration 002 failed");
    });

    // Runner no longer throws — it marks failed migrations and continues
    await applyWorkspaceMigrations(workspaceDir, [m1, m2]);

    // m1 ran successfully, m2 was attempted
    expect(m1.run).toHaveBeenCalledTimes(1);
    expect(m2.run).toHaveBeenCalledTimes(1);

    // Checkpoints saved: started m1, completed m1, started m2, failed m2,
    // then the post-loop flip clearing isNewWorkspace = 5 writes.
    expect(saved).toHaveLength(5);

    // Verify the completed checkpoint contains m1
    // The second write is the "completed" marker for m1
    const completedWrite = saved[1]!;
    const parsed = JSON.parse(completedWrite);
    expect(parsed.applied["001"]).toBeDefined();
    expect(parsed.applied["001"].status).toBe("completed");

    // Verify m2 is marked as failed
    const failedWrite = saved[3]!;
    const failedParsed = JSON.parse(failedWrite);
    expect(failedParsed.applied["002"]).toBeDefined();
    expect(failedParsed.applied["002"].status).toBe("failed");
  });

  test("idempotent on re-run", async () => {
    const m1 = makeMigration("001");
    const m2 = makeMigration("002");

    // First run — no checkpoint file exists
    await applyWorkspaceMigrations(workspaceDir, [m1, m2]);

    expect(m1.run).toHaveBeenCalledTimes(1);
    expect(m2.run).toHaveBeenCalledTimes(1);

    // Reset mocks for second run
    m1.run.mockClear();
    m2.run.mockClear();

    await applyWorkspaceMigrations(workspaceDir, [m1, m2]);

    expect(m1.run).not.toHaveBeenCalled();
    expect(m2.run).not.toHaveBeenCalled();
  });

  test("handles missing checkpoint file gracefully", async () => {
    const m1 = makeMigration("001");
    const m2 = makeMigration("002");

    await applyWorkspaceMigrations(workspaceDir, [m1, m2]);

    expect(m1.run).toHaveBeenCalledTimes(1);
    expect(m2.run).toHaveBeenCalledTimes(1);
  });

  test("handles malformed checkpoint file", async () => {
    seedCheckpoint("this is not valid JSON {{{}}}");

    const m1 = makeMigration("001");
    const m2 = makeMigration("002");

    await applyWorkspaceMigrations(workspaceDir, [m1, m2]);

    // Malformed checkpoint is treated as fresh state — all migrations run
    expect(m1.run).toHaveBeenCalledTimes(1);
    expect(m2.run).toHaveBeenCalledTimes(1);
  });

  test("throws on duplicate migration IDs", async () => {
    const m1 = makeMigration("001");
    const m2 = makeMigration("001"); // duplicate
    await expect(
      applyWorkspaceMigrations(workspaceDir, [m1, m2]),
    ).rejects.toThrow('Duplicate workspace migration id: "001"');
    expect(m1.run).not.toHaveBeenCalled();
  });

  test("re-runs migration that was interrupted (started marker)", async () => {
    seedCheckpoint(
      JSON.stringify({
        applied: {
          "001": { appliedAt: "2025-01-01T00:00:00.000Z", status: "started" },
        },
      }),
    );

    const m1 = makeMigration("001");
    await applyWorkspaceMigrations(workspaceDir, [m1]);

    // Migration should re-run because "started" status means it was interrupted
    expect(m1.run).toHaveBeenCalledTimes(1);
  });

  test("skips completed migration with explicit status", async () => {
    seedCheckpoint(
      JSON.stringify({
        applied: {
          "001": { appliedAt: "2025-01-01T00:00:00.000Z", status: "completed" },
        },
      }),
    );

    const m1 = makeMigration("001");
    await applyWorkspaceMigrations(workspaceDir, [m1]);

    expect(m1.run).not.toHaveBeenCalled();
  });

  test("skips failed migrations by default", async () => {
    seedCheckpoint(
      JSON.stringify({
        applied: {
          "001": { appliedAt: "2025-01-01T00:00:00.000Z", status: "failed" },
        },
      }),
    );

    const m1 = makeMigration("001");
    await applyWorkspaceMigrations(workspaceDir, [m1]);

    expect(m1.run).not.toHaveBeenCalled();
  });

  test("retries failed migrations that opt in", async () => {
    seedCheckpoint(
      JSON.stringify({
        applied: {
          "001": { appliedAt: "2025-01-01T00:00:00.000Z", status: "failed" },
        },
      }),
    );

    const m1 = makeMigration("001", true);
    await applyWorkspaceMigrations(workspaceDir, [m1]);

    expect(m1.run).toHaveBeenCalledTimes(1);
  });

  test("supports async migrations", async () => {
    const asyncMigration: WorkspaceMigration = {
      id: "001",
      description: "Async migration",
      run: mock(async () => {
        // Simulate async work
        await Promise.resolve();
      }),
      down: mock<NonNullable<WorkspaceMigration["down"]>>(() => {}),
    };

    await applyWorkspaceMigrations(workspaceDir, [asyncMigration]);

    expect(asyncMigration.run).toHaveBeenCalledTimes(1);
  });

  test("propagates saveCheckpoints failure", async () => {
    const m1 = makeMigration("001");

    // Make writeFileSync throw (simulating disk full)
    const write = spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw new Error("ENOSPC: no space left on device");
    });

    try {
      await expect(
        applyWorkspaceMigrations(workspaceDir, [m1]),
      ).rejects.toThrow("ENOSPC");
    } finally {
      write.mockRestore();
    }

    // The migration itself did not run because the "started" checkpoint failed
    expect(m1.run).not.toHaveBeenCalled();
  });

  test("persists isNewWorkspace=true on first creation, then flips to false after sweep", async () => {
    // No checkpoint file → fresh workspace.
    const m1 = makeMigration("001");
    let observed: boolean | undefined;
    m1.run.mockImplementation(
      (_dir: string, ctx?: { isNewWorkspace: boolean }) => {
        observed = ctx?.isNewWorkspace;
      },
    );

    await applyWorkspaceMigrations(workspaceDir, [m1]);

    // The migration saw the new-workspace flag.
    expect(observed).toBe(true);

    // The first persisted checkpoint (m1's "started" save) carries the flag.
    const firstSave = JSON.parse(saved[0]!);
    expect(firstSave.isNewWorkspace).toBe(true);

    // The final persisted checkpoint clears the flag so subsequent boots
    // treat this workspace as an upgrade.
    const finalSave = JSON.parse(saved.at(-1)!);
    expect(finalSave.isNewWorkspace).toBe(false);
  });

  test("preserves isNewWorkspace=true across a crash before seeding migrations run", async () => {
    // Simulate a crash mid-first-boot: an earlier migration recorded its
    // "started" marker (writing the checkpoint file) and the daemon then
    // died before reaching the seeding migration. The persisted flag must
    // survive the reboot so the seeding migration still observes the
    // brand-new workspace.
    seedCheckpoint(
      JSON.stringify({
        isNewWorkspace: true,
        applied: {
          "001": { appliedAt: "2025-01-01T00:00:00.000Z", status: "started" },
        },
      }),
    );

    const seedingMigration = makeMigration("seed");
    let observed: boolean | undefined;
    seedingMigration.run.mockImplementation(
      (_dir: string, ctx?: { isNewWorkspace: boolean }) => {
        observed = ctx?.isNewWorkspace;
      },
    );

    const m1 = makeMigration("001");
    await applyWorkspaceMigrations(workspaceDir, [m1, seedingMigration]);

    expect(m1.run).toHaveBeenCalledTimes(1);
    expect(seedingMigration.run).toHaveBeenCalledTimes(1);
    expect(observed).toBe(true);
  });

  test("treats pre-existing checkpoint without isNewWorkspace field as upgrade", async () => {
    // Workspaces created before this field was introduced have a checkpoint
    // file with only `applied`. They must not be re-seeded.
    seedCheckpoint(
      JSON.stringify({
        applied: {
          "001": { appliedAt: "2025-01-01T00:00:00.000Z", status: "completed" },
        },
      }),
    );

    const seedingMigration = makeMigration("seed");
    let observed: boolean | undefined;
    seedingMigration.run.mockImplementation(
      (_dir: string, ctx?: { isNewWorkspace: boolean }) => {
        observed = ctx?.isNewWorkspace;
      },
    );

    await applyWorkspaceMigrations(workspaceDir, [seedingMigration]);

    expect(observed).toBe(false);
  });

  test("warns on malformed checkpoint file", async () => {
    seedCheckpoint("not valid json");

    // loadCheckpoints handles the malformed file and returns fresh state
    const checkpoints = loadCheckpoints(workspaceDir);
    expect(checkpoints).toEqual({ applied: {} });

    // Verify the warn log was emitted for the malformed checkpoint
    expect(logWarnFn).toHaveBeenCalledWith(
      expect.stringContaining("malformed"),
    );

    // Also verify the full runner handles it gracefully (migrations run)
    logWarnFn.mockClear();
    const m1 = makeMigration("001");
    await applyWorkspaceMigrations(workspaceDir, [m1]);
    expect(m1.run).toHaveBeenCalledTimes(1);

    // The runner calls loadCheckpoints internally, which should warn again
    expect(logWarnFn).toHaveBeenCalledWith(
      expect.stringContaining("malformed"),
    );
  });
});

describe("rollbackWorkspaceMigrations", () => {
  test("rolls back migrations in reverse order", async () => {
    const m1 = makeMigration("001");
    const m2 = makeMigration("002");
    const m3 = makeMigration("003");

    // All three migrations are marked as completed in checkpoints
    seedCheckpoint(
      JSON.stringify({
        applied: {
          "001": { appliedAt: "2025-01-01T00:00:00.000Z", status: "completed" },
          "002": { appliedAt: "2025-01-02T00:00:00.000Z", status: "completed" },
          "003": { appliedAt: "2025-01-03T00:00:00.000Z", status: "completed" },
        },
      }),
    );

    const callOrder: string[] = [];
    m2.down.mockImplementation(() => {
      callOrder.push("002");
    });
    m3.down.mockImplementation(() => {
      callOrder.push("003");
    });

    // Roll back to m1 — should reverse m3 then m2, but not m1
    await rollbackWorkspaceMigrations(workspaceDir, [m1, m2, m3], "001");

    expect(m3.down).toHaveBeenCalledTimes(1);
    expect(m2.down).toHaveBeenCalledTimes(1);
    expect(m1.down).not.toHaveBeenCalled();
    expect(callOrder).toEqual(["003", "002"]);
  });

  test("handles crash during rollback (rolling_back status)", async () => {
    const m1 = makeMigration("001");

    // Simulate a crash during a previous rollback — m1 is left in rolling_back state
    seedCheckpoint(
      JSON.stringify({
        applied: {
          "001": {
            appliedAt: "2025-01-01T00:00:00.000Z",
            status: "rolling_back",
          },
        },
      }),
    );

    // applyWorkspaceMigrations should clear the rolling_back status and re-run forward
    await applyWorkspaceMigrations(workspaceDir, [m1]);

    // The runner treats "rolling_back" like "started" — it clears the entry and re-runs
    expect(m1.run).toHaveBeenCalledTimes(1);
  });

  test("removes checkpoints for rolled-back migrations", async () => {
    const m1 = makeMigration("001");
    const m2 = makeMigration("002");
    const m3 = makeMigration("003");

    seedCheckpoint(
      JSON.stringify({
        applied: {
          "001": { appliedAt: "2025-01-01T00:00:00.000Z", status: "completed" },
          "002": { appliedAt: "2025-01-02T00:00:00.000Z", status: "completed" },
          "003": { appliedAt: "2025-01-03T00:00:00.000Z", status: "completed" },
        },
      }),
    );

    await rollbackWorkspaceMigrations(workspaceDir, [m1, m2, m3], "001");

    // The last checkpoint write should only contain m1 (002 and 003 were rolled back)
    const finalCheckpoint = loadCheckpoints(workspaceDir);
    expect(finalCheckpoint.applied["001"]).toBeDefined();
    expect(finalCheckpoint.applied["002"]).toBeUndefined();
    expect(finalCheckpoint.applied["003"]).toBeUndefined();
  });

  test("no-op when already at target", async () => {
    const m1 = makeMigration("001");
    const m2 = makeMigration("002");
    const m3 = makeMigration("003");

    seedCheckpoint(
      JSON.stringify({
        applied: {
          "001": { appliedAt: "2025-01-01T00:00:00.000Z", status: "completed" },
          "002": { appliedAt: "2025-01-02T00:00:00.000Z", status: "completed" },
          "003": { appliedAt: "2025-01-03T00:00:00.000Z", status: "completed" },
        },
      }),
    );

    // Target is the last migration — nothing to roll back
    await rollbackWorkspaceMigrations(workspaceDir, [m1, m2, m3], "003");

    expect(m1.down).not.toHaveBeenCalled();
    expect(m2.down).not.toHaveBeenCalled();
    expect(m3.down).not.toHaveBeenCalled();

    // No checkpoint writes should have occurred (no rollback happened)
    expect(saved).toHaveLength(0);
  });
});
