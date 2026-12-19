/**
 * Tests for the route host daemon-lifecycle entry points.
 *
 * `startRouteHost` is gated on `userRoutes.host.enabled` (opt-in pre-warm);
 * `stopRouteHost` signals the host if running and never throws. The tests use
 * workspace config and stub worker operations to avoid starting a host.
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";

import { setConfig } from "../__tests__/helpers/set-config.js";
import * as realWorkerProcess from "../util/worker-process.js";

let spawnArgs: Array<{ options?: { terminateOnTimeout?: boolean } }> = [];
let stopStatus: { status: "running" | "not_running"; pid?: number } = {
  status: "not_running",
};
let stopCalls = 0;
let stopThrows: Error | null = null;

mock.module("../util/worker-process.js", () => ({
  ...realWorkerProcess,
  spawnWorkerProcess: async (args: {
    options?: { terminateOnTimeout?: boolean };
  }) => {
    spawnArgs.push(args);
    return { pid: 4242, alreadyRunning: false };
  },
  stopWorkerProcess: () => {
    stopCalls++;
    if (stopThrows) {
      throw stopThrows;
    }
    return stopStatus;
  },
  probeWorkerPidFile: () => stopStatus,
}));

const { startRouteHost, stopRouteHost } = await import("./control.js");

beforeEach(() => {
  spawnArgs = [];
  stopStatus = { status: "not_running" };
  stopCalls = 0;
  stopThrows = null;
});

describe("startRouteHost", () => {
  test("skips pre-warming when disabled but stops a host started later", async () => {
    setConfig("userRoutes", { host: { enabled: false } });
    const stop = await startRouteHost();
    expect(spawnArgs).toHaveLength(0);
    stopStatus = { status: "running", pid: 555 };
    if (stop) {
      await stop();
    }
    expect(stopCalls).toBe(1);
  });

  test("spawns the host as a daemon child when enabled", async () => {
    setConfig("userRoutes", { host: { enabled: true } });
    startRouteHost();
    await Promise.resolve();
    expect(spawnArgs).toHaveLength(1);
  });
});

describe("stopRouteHost", () => {
  test("signals the host when it is running", () => {
    stopStatus = { status: "running", pid: 555 };
    stopRouteHost();
    expect(stopCalls).toBe(1);
  });

  test("is a no-op (never throws) when the host is not running", () => {
    stopStatus = { status: "not_running" };
    expect(() => stopRouteHost()).not.toThrow();
    expect(stopCalls).toBe(1);
  });

  test("swallows errors from the stop call", () => {
    stopThrows = new Error("kill EPERM");
    expect(() => stopRouteHost()).not.toThrow();
  });
});
