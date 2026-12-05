/**
 * Timing coverage for the schedule-worker MCP reload helper.
 *
 * The worker entrypoint cannot be imported (it calls process.exit), and the
 * bootstrap helper no longer takes an injectable start — its real values
 * (startConfiguredMcpServers and the grace constant) are inlined there, so
 * its deferral behavior is not unit-fakable. The reload path keeps its
 * injectable restart, so the in-flight timing still gets covered here.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { EMPTY_MCP_STARTUP_SNAPSHOT } from "../mcp/tool-caps.js";
import {
  getScheduleToolSurfaceState,
  isScheduleToolSurfaceReady,
  resetScheduleToolSurfaceReadinessForTests,
} from "./tool-surface-readiness.js";
import { reloadScheduleWorkerMcp } from "./worker-mcp.js";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  resetScheduleToolSurfaceReadinessForTests();
});

describe("reloadScheduleWorkerMcp", () => {
  test("is not ready while reload is in flight", async () => {
    const gate = deferred<typeof EMPTY_MCP_STARTUP_SNAPSHOT>();
    const reloading = reloadScheduleWorkerMcp({
      restart: () => gate.promise,
    });

    expect(getScheduleToolSurfaceState()).toBe("reloading");
    expect(isScheduleToolSurfaceReady()).toBe(false);

    gate.resolve({
      ...EMPTY_MCP_STARTUP_SNAPSHOT,
      registeredToolCount: 4,
    });
    await reloading;

    expect(isScheduleToolSurfaceReady()).toBe(true);
  });

  test("failed reload does not stay in reloading", async () => {
    await expect(
      reloadScheduleWorkerMcp({
        restart: async () => {
          throw new Error("reconnect failed");
        },
      }),
    ).rejects.toThrow("reconnect failed");

    expect(getScheduleToolSurfaceState()).toBe("ready");
    expect(isScheduleToolSurfaceReady()).toBe(true);
  });
});
