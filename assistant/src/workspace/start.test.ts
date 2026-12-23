import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { loadEnv } from "../config/env.js";
import { startPidFile } from "../daemon/daemon-control.js";
import { drainStopTasks } from "../daemon/stop-tasks.js";
import { readDaemonBootTime } from "../monitoring/daemon-boot-time.js";
import { getDb, isDbOpen, resetDb } from "../persistence/db-connection.js";
import { getDbPath, getDotEnvPath, getPidPath } from "../util/layout.js";
import { startWorkspace } from "./start.js";

const originalWorkspace = process.env.CADET_WORKSPACE_DIR;
const originalPort = process.env.RUNTIME_HTTP_PORT;
let root: string;

beforeEach(() => {
  resetDb();
  root = mkdtempSync(join(tmpdir(), "cadet-start-"));
  process.env.CADET_WORKSPACE_DIR = join(root, "workspace");
});

afterEach(() => {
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

test("a fresh workspace owns database cleanup between service drain and PID removal", async () => {
  const started = Date.now();
  const stopPid = startPidFile();
  expect(readDaemonBootTime()).toBeGreaterThanOrEqual(started);
  const stopWorkspace = startWorkspace();
  expect(existsSync(getDbPath())).toBe(false);
  getDb();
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
});

test("stopping an unused workspace does not create SQLite", async () => {
  const stop = startWorkspace();
  await stop();
  expect(existsSync(getDbPath())).toBe(false);
});
