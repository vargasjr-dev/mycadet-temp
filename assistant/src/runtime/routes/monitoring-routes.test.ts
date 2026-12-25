import { beforeEach, describe, expect, test } from "bun:test";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { useWorkerProcess } from "../../__tests__/helpers/worker-process.js";
import type { ResourceSample } from "../../monitoring/resource-sample-types.js";
import { getMonitoringPidPath } from "../../util/layout.js";

const worker = useWorkerProcess(getMonitoringPidPath);
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { getMonitoringDataDir } from "../../util/layout.js";
function persist(sample: Partial<ResourceSample>) {
  mkdirSync(getMonitoringDataDir(), { recursive: true });
  writeFileSync(
    join(getMonitoringDataDir(), "samples.jsonl"),
    JSON.stringify(sample) + "\n",
  );
}

const { ROUTES } = await import("./monitoring-routes.js");

function handler(operationId: string) {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`route ${operationId} not registered`);
  }
  return async () => jsonObjectSchema.parse(await route.handler({}));
}

beforeEach(() => {
  rmSync(join(getMonitoringDataDir(), "samples.jsonl"), { force: true });
});

describe("monitoring_start", () => {
  test("spawns as a daemon child", async () => {
    const res = await handler("monitoring_start")();

    expect(worker.launches.map((c) => c.detached)).toEqual([false]);
    expect(res).toEqual({
      pid: worker.pid,
      alreadyRunning: false,
      pidPath: getMonitoringPidPath(),
    });
  });

  test("reports an already-running monitor without re-spawning", async () => {
    worker.running();

    const res = await handler("monitoring_start")();

    expect(res).toMatchObject({ pid: worker.pid, alreadyRunning: true });
    expect(worker.launches).toHaveLength(0);
  });

  test("throws when the spawn fails", async () => {
    worker.exitEarly();

    await expect(handler("monitoring_start")()).rejects.toThrow(
      "exited during startup",
    );
  });
});

describe("monitoring_stop", () => {
  test("reports a signalled running monitor", async () => {
    worker.running();

    const res = await handler("monitoring_stop")();
    expect(worker.signals).toEqual(["SIGTERM"]);

    expect(res).toEqual({
      monitoringWasRunning: true,
      pid: worker.pid,
    });
  });

  test("succeeds when no monitor is running", async () => {
    const res = await handler("monitoring_stop")();

    expect(res).toEqual({
      monitoringWasRunning: false,
    });
  });
});

describe("monitoring_status", () => {
  test("reports a running monitor with no sample yet", async () => {
    worker.running();
    rmSync(join(getMonitoringDataDir(), "samples.jsonl"), { force: true });

    const res = await handler("monitoring_status")();

    expect(res).toMatchObject({
      status: "running",
      pid: worker.pid,
      latestSample: null,
    });
  });

  test("surfaces the most recent persisted sample", async () => {
    worker.running();
    persist({
      ts: 1000,
      memory: {
        currentBytes: 6 * 1024 * 1024 * 1024,
        limitBytes: 8 * 1024 * 1024 * 1024,
        peakBytes: 7 * 1024 * 1024 * 1024,
        ratio: 0.75,
      },
      memoryStat: {
        anonBytes: 4 * 1024 * 1024 * 1024,
        fileBytes: 1024 * 1024 * 1024,
        inactiveFileBytes: 768 * 1024 * 1024,
        kernelBytes: 512 * 1024 * 1024,
        slabReclaimableBytes: 400 * 1024 * 1024,
        slabUnreclaimableBytes: 100 * 1024 * 1024,
        unevictableBytes: 4 * 1024 * 1024 * 1024 + 100 * 1024 * 1024,
        reclaimableBytes: 1024 * 1024 * 1024 + 400 * 1024 * 1024,
      },
      reclaim: {
        pgscanDirect: 7_000_000,
        pgstealDirect: 6_500_000,
        workingsetRefaultFile: 123_456,
      },
      cpu: {
        usageUsec: 4_500_000_000,
        userUsec: 3_000_000_000,
        systemUsec: 1_500_000_000,
        nrPeriods: 120_000,
        nrThrottled: 350,
        throttledUsec: 21_000_000,
      },
      events: { low: 0, high: 0, max: 2, oom: 0, oomKill: 0 },
      deltas: {
        events: { low: 0, high: 0, max: 1, oom: 0, oomKill: 0 },
        reclaim: {
          pgscanDirect: 40_000,
          pgstealDirect: 35_000,
          workingsetRefaultFile: 300,
        },
        cpu: {
          usageUsec: 250_000,
          userUsec: 100_000,
          systemUsec: 150_000,
          nrPeriods: 1,
          nrThrottled: 1,
          throttledUsec: 250_000,
        },
      },
      disk: { path: "/workspace", usedMb: 100, totalMb: 1000, freeMb: 900 },
      activeConversations: [
        {
          conversationId: "conv-xyz",
          title: "Memory consolidation",
          originChannel: null,
          originInterface: null,
          processingStartedAt: 900,
        },
      ],
    });

    const res = await handler("monitoring_status")();

    expect(res).toMatchObject({
      latestSample: { ts: 1000, memory: { ratio: 0.75 } },
    });
  });

  test("normalizes a legacy sample that predates newer fields", async () => {
    worker.running();
    // A record persisted by an older monitor: only the original fields.
    persist({
      ts: 500,
      memory: {
        currentBytes: 1024,
        limitBytes: 2048,
        peakBytes: null,
        ratio: 0.5,
      },
      events: null,
      disk: null,
    });

    const res = await handler("monitoring_status")();

    expect(res.latestSample).toEqual({
      ts: 500,
      memory: {
        currentBytes: 1024,
        limitBytes: 2048,
        peakBytes: null,
        ratio: 0.5,
      },
      memoryStat: null,
      reclaim: null,
      cpu: null,
      events: null,
      deltas: null,
      disk: null,
      activeConversations: null,
    });
  });

  test("reports not_running when the monitor is down", async () => {
    const res = await handler("monitoring_status")();

    expect(res).toMatchObject({
      status: "not_running",
    });
    expect(res.pid).toBeUndefined();
  });
});
