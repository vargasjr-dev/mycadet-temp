/**
 * Tests for the route host daemon-lifecycle entry points.
 *
 * `startRouteHost` is gated on `userRoutes.host.enabled` (opt-in pre-warm);
 * `stopRouteHost` signals the host if running and never throws. The tests use
 * workspace config and PID files with stubbed process creation and signals.
 */
import { describe, expect, test } from "bun:test";

import { setConfig } from "../__tests__/helpers/set-config.js";
import { useWorkerProcess } from "../__tests__/helpers/worker-process.js";
import { getProcPidPath } from "../util/layout.js";
const worker = useWorkerProcess(() => getProcPidPath("routes"));
const { startRouteHost, stopRouteHost } = await import("./control.js");

describe("startRouteHost", () => {
  test("skips pre-warming when disabled but stops a host started later", async () => {
    setConfig("userRoutes", { host: { enabled: false } });
    const stop = await startRouteHost();
    expect(worker.launches).toHaveLength(0);
    worker.running();
    if (stop) {
      await stop();
    }
    expect(worker.signals).toEqual(["SIGTERM"]);
  });

  test("spawns the host as a daemon child when enabled", async () => {
    setConfig("userRoutes", { host: { enabled: true } });
    startRouteHost();
    await Promise.resolve();
    expect(worker.launches).toHaveLength(1);
  });
});

describe("stopRouteHost", () => {
  test("signals the host when it is running", () => {
    worker.running();
    stopRouteHost();
    expect(worker.signals).toEqual(["SIGTERM"]);
  });

  test("is a no-op (never throws) when the host is not running", () => {
    expect(() => stopRouteHost()).not.toThrow();
    expect(worker.signals).toEqual([]);
  });

  test("swallows errors from the stop call", () => {
    worker.running();
    worker.rejectStop();
    expect(() => stopRouteHost()).not.toThrow();
  });
});
