import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { loadEnv } from "../config/env.js";
import { startPidFile } from "../daemon/daemon-control.js";
import {
  getDbMigrationReadiness,
  resetReadinessForTest,
} from "../daemon/daemon-readiness.js";
import { drainStopTasks } from "../daemon/stop-tasks.js";
import { readDaemonBootTime } from "../monitoring/daemon-boot-time.js";
import { getProvider } from "../oauth/oauth-store.js";
import {
  getDb,
  getSqliteFrom,
  isDbOpen,
  resetDb,
} from "../persistence/db-connection.js";
import { migrationSteps } from "../persistence/steps.js";
import {
  getDbPath,
  getDotEnvPath,
  getPidPath,
  getWorkspacePromptPath,
} from "../util/layout.js";
import { WORKSPACE_MIGRATIONS } from "./migrations/registry.js";
import { loadCheckpoints } from "./migrations/runner.js";
import { startWorkspaceMigrations } from "./start.js";

const originalWorkspace = process.env.CADET_WORKSPACE_DIR;
const originalPort = process.env.RUNTIME_HTTP_PORT;
let root: string;
let workspace: string;

beforeEach(() => {
  resetDb();
  root = mkdtempSync(join(tmpdir(), "cadet-start-"));
  workspace = join(root, "workspace");
  process.env.CADET_WORKSPACE_DIR = workspace;
});

afterEach(() => {
  resetReadinessForTest();
  resetDb();
  if (originalWorkspace === undefined) {
    delete process.env.CADET_WORKSPACE_DIR;
  } else {
    process.env.CADET_WORKSPACE_DIR = originalWorkspace;
  }
  if (originalPort === undefined) {
    delete process.env.RUNTIME_HTTP_PORT;
  } else {
    process.env.RUNTIME_HTTP_PORT = originalPort;
  }
  rmSync(root, { recursive: true, force: true });
});

test("environment loading validates values from the workspace .env", () => {
  delete process.env.RUNTIME_HTTP_PORT;
  writeFileSync(getDotEnvPath(), "RUNTIME_HTTP_PORT=65536\n");
  expect(loadEnv).toThrow("Invalid RUNTIME_HTTP_PORT");
});

function prepareCheckpoints(): void {
  mkdirSync(join(workspace, "data"), { recursive: true });
  // Exercise the real registry without replaying historical migrations.
  const applied = Object.fromEntries(
    WORKSPACE_MIGRATIONS.map(({ id }) => [id, { status: "completed" }]),
  );
  writeFileSync(
    join(workspace, "data", ".workspace-migrations.json"),
    JSON.stringify({ applied, isNewWorkspace: true }),
  );
}

const FRESH_DATABASE_TIMEOUT_MS = 30_000;

test(
  "workspace startup creates prompts and migrates before releasing database access",
  async () => {
    const started = Date.now();
    const stopPid = startPidFile();
    expect(readDaemonBootTime()).toBeGreaterThanOrEqual(started);
    expect(existsSync(getDbPath())).toBe(false);
    const startup = startWorkspaceMigrations();
    expect(getDbMigrationReadiness().state).toBe("running");
    const stopWorkspace = await startup;
    expect(existsSync(getWorkspacePromptPath("IDENTITY.md"))).toBe(true);
    expect(getProvider("google")).toBeDefined();
    expect(
      getSqliteFrom(getDb()).query("SELECT 1 FROM oauth_providers").get(),
    ).toBeNull();
    expect(loadCheckpoints(workspace).isNewWorkspace).toBe(false);
    expect(getDbMigrationReadiness().state).toBe("ready");
    const errors: unknown[] = [];
    await drainStopTasks(
      [
        stopPid,
        async () => {
          await stopWorkspace();
          expect(isDbOpen()).toBe(false);
          expect(existsSync(getPidPath())).toBe(true);
        },
        () => {
          expect(isDbOpen()).toBe(true);
        },
      ],
      "graceful",
      (error) => errors.push(error),
    );
    expect(errors).toEqual([]);
    expect(existsSync(getPidPath())).toBe(false);
  },
  FRESH_DATABASE_TIMEOUT_MS,
);

test(
  "a deferred SQLite step preserves diagnostics while workspace migrations continue",
  async () => {
    prepareCheckpoints();
    const deferred = {
      name: "workspaceDeferredStep",
      dependsOn: ["unavailablePrerequisite"],
      run: () => {
        throw new Error("deferred step must not run");
      },
    };
    migrationSteps.push(deferred);
    try {
      const stop = await startWorkspaceMigrations();
      expect(getProvider("google")).toBeDefined();
      expect(
        getSqliteFrom(getDb()).query("SELECT 1 FROM oauth_providers").get(),
      ).toBeNull();
      expect(loadCheckpoints(workspace).isNewWorkspace).toBe(false);
      expect(getDbMigrationReadiness()).toMatchObject({
        state: "failed",
        deferredMigrations: [
          { name: deferred.name, missing: deferred.dependsOn },
        ],
      });
      await stop();
      expect(isDbOpen()).toBe(false);
    } finally {
      migrationSteps.splice(migrationSteps.indexOf(deferred), 1);
    }
  },
  FRESH_DATABASE_TIMEOUT_MS,
);

test("leaves checkpoints alone if the database cannot open", async () => {
  prepareCheckpoints();
  mkdirSync(getDbPath(), { recursive: true });
  const stop = await startWorkspaceMigrations();
  expect(loadCheckpoints(workspace).isNewWorkspace).toBe(true);
  expect(getDbMigrationReadiness()).toMatchObject({
    state: "failed",
    error: expect.any(String),
  });
  await stop();
  expect(isDbOpen()).toBe(false);
});

test("skips the sweep when initialization throws after opening SQLite", async () => {
  prepareCheckpoints();
  getSqliteFrom(getDb()).exec("CREATE TABLE memory_checkpoints (invalid TEXT)");
  const stop = await startWorkspaceMigrations();
  expect(loadCheckpoints(workspace).isNewWorkspace).toBe(true);
  expect(getDbMigrationReadiness()).toMatchObject({
    state: "failed",
    error: expect.any(String),
  });
  await stop();
  expect(isDbOpen()).toBe(false);
});
