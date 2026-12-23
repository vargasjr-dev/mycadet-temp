import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { afterEach, expect, test } from "bun:test";

import {
  readDaemonBootTime,
  recordDaemonBootTime,
} from "../monitoring/daemon-boot-time.js";
import { getPidPath } from "../util/layout.js";
import { startPidFile } from "./daemon-control.js";
import { drainStopTasks } from "./stop-tasks.js";

const path = getPidPath();

afterEach(() => {
  if (existsSync(path)) {
    unlinkSync(path);
  }
});

test("startup preserves another live process's PID before IPC binds", () => {
  writeFileSync(path, String(process.ppid));
  recordDaemonBootTime(1234);
  expect(startPidFile).toThrow(/already owned/);
  expect(readDaemonBootTime()).toBe(1234);
  expect(readFileSync(path, "utf8")).toBe(String(process.ppid));
});

test("startup accepts our PID published by the launcher", () => {
  writeFileSync(path, String(process.pid));
  const stop = startPidFile();
  expect(readFileSync(path, "utf8")).toBe(String(process.pid));
  stop();
  expect(existsSync(path)).toBe(false);
});

test("startup replaces a stale PID", () => {
  writeFileSync(path, "2147483647");
  const stop = startPidFile();
  expect(readFileSync(path, "utf8")).toBe(String(process.pid));
  stop();
});

test("PID remains published until database cleanup completes", async () => {
  const closed = Promise.withResolvers<void>();
  const tasks = [startPidFile(), () => closed.promise];
  const errors: unknown[] = [];
  const drain = drainStopTasks(tasks, "graceful", (err) => errors.push(err));
  expect(readFileSync(path, "utf8")).toBe(String(process.pid));
  closed.resolve();
  await drain;
  expect(errors).toEqual([]);
  expect(existsSync(path)).toBe(false);
});

test("PID cleanup preserves a successor's PID", () => {
  const stop = startPidFile();
  writeFileSync(path, String(process.pid + 1));
  stop();
  expect(readFileSync(path, "utf8")).toBe(String(process.pid + 1));
});

test("forced shutdown reaches PID cleanup without waiting or repeating a pending stop", async () => {
  const stalled = Promise.withResolvers<void>();
  const calls: string[] = [];
  const errors: unknown[] = [];
  const onError = (error: unknown) => {
    errors.push(error);
  };
  const tasks = [
    startPidFile(),
    () => {
      calls.push("database");
    },
    () => {
      throw new Error("failed stop");
    },
    () => {
      calls.push("service");
      return stalled.promise;
    },
    () => {
      calls.push("worker");
      return stalled.promise;
    },
  ];
  const graceful = drainStopTasks(tasks, "graceful", onError);
  expect(calls).toEqual(["worker"]);
  const forced = drainStopTasks(tasks, "forced", onError);
  expect(existsSync(path)).toBe(false);
  expect(calls).toEqual(["worker", "service", "database"]);
  expect(errors).toHaveLength(1);
  stalled.resolve();
  await Promise.all([graceful, forced]);
  expect(calls).toHaveLength(3);
});

test("a rejected graceful stop does not skip PID cleanup", async () => {
  const error = new Error("failed stop");
  const errors: unknown[] = [];
  await drainStopTasks(
    [startPidFile(), () => Promise.reject(error)],
    "graceful",
    (err) => errors.push(err),
  );
  expect(errors).toEqual([error]);
  expect(existsSync(path)).toBe(false);
});
