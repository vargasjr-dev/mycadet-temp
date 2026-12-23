import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

import {
  getDbMigrationReadiness,
  resetReadinessForTest,
} from "../../daemon/daemon-readiness.js";
import { getProvider } from "../../oauth/oauth-store.js";
import {
  getDb,
  getSqliteFrom,
  resetDb,
} from "../../persistence/db-connection.js";
import { migrationSteps } from "../../persistence/steps.js";
import { getDbPath } from "../../util/layout.js";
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

// Both success paths run the entire SQLite migration history on an empty database.
const FRESH_DATABASE_TIMEOUT_MS = 30_000;

test(
  "finishes the workspace sweep before releasing database access",
  async () => {
    const startup = startWorkspaceMigrations();
    expect(getDbMigrationReadiness().state).toBe("running");
    await startup;
    expect(getProvider("google")).toBeDefined();
    expect(loadCheckpoints(workspace).isNewWorkspace).toBe(false);
    expect(getDbMigrationReadiness()).toEqual({ state: "ready" });
  },
  FRESH_DATABASE_TIMEOUT_MS,
);

test(
  "a deferred SQLite step preserves diagnostics while workspace migrations continue",
  async () => {
    const deferred = {
      name: "workspaceDeferredStep",
      dependsOn: ["unavailablePrerequisite"],
      run: () => {
        throw new Error("deferred step must not run");
      },
    };
    migrationSteps.push(deferred);
    try {
      await startWorkspaceMigrations();
      expect(getProvider("google")).toBeDefined();
      expect(loadCheckpoints(workspace).isNewWorkspace).toBe(false);
      expect(getDbMigrationReadiness()).toMatchObject({
        state: "failed",
        deferredMigrations: [
          { name: deferred.name, missing: deferred.dependsOn },
        ],
      });
    } finally {
      migrationSteps.splice(migrationSteps.indexOf(deferred), 1);
    }
  },
  FRESH_DATABASE_TIMEOUT_MS,
);

test("leaves checkpoints alone if the database cannot open", async () => {
  mkdirSync(getDbPath(), { recursive: true });
  await startWorkspaceMigrations();
  expect(loadCheckpoints(workspace).isNewWorkspace).toBe(true);
  expect(getDbMigrationReadiness()).toMatchObject({
    state: "failed",
    error: expect.any(String),
  });
});

test("skips the sweep when initialization throws after opening SQLite", async () => {
  getSqliteFrom(getDb()).exec("CREATE TABLE memory_checkpoints (invalid TEXT)");
  await startWorkspaceMigrations();
  expect(loadCheckpoints(workspace).isNewWorkspace).toBe(true);
  expect(getDbMigrationReadiness()).toMatchObject({
    state: "failed",
    error: expect.any(String),
  });
});
