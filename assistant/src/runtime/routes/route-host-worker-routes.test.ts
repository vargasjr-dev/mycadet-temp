import { describe, expect, test } from "bun:test";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { useWorkerProcess } from "../../__tests__/helpers/worker-process.js";
import { getProcPidPath } from "../../util/layout.js";

const worker = useWorkerProcess(() => getProcPidPath("routes"));

const { ROUTES } = await import("./route-host-worker-routes.js");

function handler(operationId: string) {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`route ${operationId} not registered`);
  }
  return async () => jsonObjectSchema.parse(await route.handler({}));
}

describe("routes_worker_start", () => {
  test("spawns as a daemon child and returns the PID", async () => {
    const res = await handler("routes_worker_start")();

    expect(worker.launches.map((c) => c.detached)).toEqual([false]);
    expect(res).toEqual({
      pid: worker.pid,
      alreadyRunning: false,
      pidPath: getProcPidPath("routes"),
    });
  });

  test("reports an already-running host without re-spawning", async () => {
    worker.running();

    const res = await handler("routes_worker_start")();

    expect(res).toMatchObject({ pid: worker.pid, alreadyRunning: true });
    expect(worker.launches).toHaveLength(0);
  });

  test("throws when the spawn fails", async () => {
    worker.exitEarly();

    await expect(handler("routes_worker_start")()).rejects.toThrow(
      "exited during startup",
    );
  });
});

describe("routes_worker_stop", () => {
  test("reports the host was running and its PID", async () => {
    worker.running();

    const res = await handler("routes_worker_stop")();
    expect(worker.signals).toEqual(["SIGTERM"]);

    expect(res).toEqual({ workerWasRunning: true, pid: worker.pid });
  });

  test("reports not-running when no host is up", async () => {
    const res = await handler("routes_worker_stop")();

    expect(res).toEqual({ workerWasRunning: false });
  });
});

describe("routes_worker_status", () => {
  test("reports a running host with its PID", async () => {
    worker.running();

    const res = await handler("routes_worker_status")();

    expect(res).toEqual({ status: "running", pid: worker.pid });
  });

  test("reports not-running", async () => {
    const res = await handler("routes_worker_status")();

    expect(res).toEqual({ status: "not_running" });
  });
});
