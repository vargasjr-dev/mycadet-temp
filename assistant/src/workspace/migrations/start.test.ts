import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

import {
  getDbMigrationReadiness,
  resetReadinessForTest,
  setDbMigrating,
  setDbMigrationFailed,
} from "../../daemon/daemon-readiness.js";
import { getDb, resetDb } from "../../persistence/db-connection.js";
import { WORKSPACE_MIGRATIONS } from "./registry.js";
import { loadCheckpoints } from "./runner.js";
import { startWorkspaceMigrations } from "./start.js";

const originalWorkspace = process.env.CADET_WORKSPACE_DIR;
let workspace: string;

beforeEach(() => {
  resetDb();
  workspace = mkdtempSync(join(tmpdir(), "workspace-start-"));
  process.env.CADET_WORKSPACE_DIR = workspace;
  mkdirSync(join(workspace, "data"));
  // Exercise the real registry without replaying historical migrations.
  const applied = Object.fromEntries(
    WORKSPACE_MIGRATIONS.map(({ id }) => [id, { status: "completed" }]),
  );
  writeFileSync(
    join(workspace, "data", ".workspace-migrations.json"),
    JSON.stringify({ applied, isNewWorkspace: true }),
  );
  setDbMigrating();
});

afterEach(() => {
  resetDb();
  resetReadinessForTest();
  if (originalWorkspace === undefined) {
    delete process.env.CADET_WORKSPACE_DIR;
  } else {
    process.env.CADET_WORKSPACE_DIR = originalWorkspace;
  }
  rmSync(workspace, { recursive: true, force: true });
});

test("finishes the workspace sweep before releasing database access", async () => {
  getDb();
  await startWorkspaceMigrations();
  expect(loadCheckpoints(workspace).isNewWorkspace).toBe(false);
  expect(getDbMigrationReadiness()).toEqual({ state: "ready" });
});

test("runs with an open degraded database and preserves failure details", async () => {
  getDb();
  setDbMigrationFailed(undefined, { validationError: "schema mismatch" });
  await startWorkspaceMigrations();
  expect(loadCheckpoints(workspace).isNewWorkspace).toBe(false);
  expect(getDbMigrationReadiness()).toMatchObject({
    state: "failed",
    validationError: "schema mismatch",
  });
});

test("leaves checkpoints alone if the database never opened", async () => {
  setDbMigrationFailed(new Error("open failed"));
  await startWorkspaceMigrations();
  expect(loadCheckpoints(workspace).isNewWorkspace).toBe(true);
  expect(getDbMigrationReadiness().state).toBe("failed");
});

test("skips the sweep when initialization throws after opening SQLite", async () => {
  getDb();
  setDbMigrationFailed(new Error("checkpoint ledger unavailable"));
  await startWorkspaceMigrations();
  expect(loadCheckpoints(workspace).isNewWorkspace).toBe(true);
  expect(getDbMigrationReadiness().state).toBe("failed");
});
