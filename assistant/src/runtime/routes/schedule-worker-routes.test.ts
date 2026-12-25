import { afterEach } from "bun:test";

import {
  isScheduleWorkerAdministrativelyStopped,
  setScheduleWorkerAdministrativelyStopped,
} from "../../schedule/worker-control.js";
afterEach(() => setScheduleWorkerAdministrativelyStopped(false));
import { describe, expect, test } from "bun:test";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { useWorkerProcess } from "../../__tests__/helpers/worker-process.js";
import { getScheduleWorkerPidPath } from "../../util/layout.js";

const worker = useWorkerProcess(getScheduleWorkerPidPath);

const { ROUTES } = await import("./schedule-worker-routes.js");

function handler(operationId: string) {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`route ${operationId} not registered`);
  }
  return async () => jsonObjectSchema.parse(await route.handler({}));
}

describe("schedules_worker_start", () => {
  test("spawns the worker and returns the PID", async () => {
    const res = await handler("schedules_worker_start")();

    expect(worker.launches.map((c) => c.detached)).toEqual([false]);
    expect(res).toEqual({
      pid: worker.pid,
      alreadyRunning: false,
      pidPath: getScheduleWorkerPidPath(),
    });
  });

  test("reports an already-running worker without re-spawning", async () => {
    worker.running();

    const res = await handler("schedules_worker_start")();

    expect(res).toMatchObject({ pid: worker.pid, alreadyRunning: true });
    expect(worker.launches).toHaveLength(0);
  });

  test("throws when the spawn fails", async () => {
    worker.exitEarly();

    await expect(handler("schedules_worker_start")()).rejects.toThrow(
      "exited during startup",
    );
  });

  test("clears the administratively-stopped flag so the watchdog resumes", async () => {
    setScheduleWorkerAdministrativelyStopped(true);
    await handler("schedules_worker_start")();
    expect(isScheduleWorkerAdministrativelyStopped()).toBe(false);
  });
});

describe("schedules_worker_stop", () => {
  test("reports a signalled running worker", async () => {
    worker.running();

    const res = await handler("schedules_worker_stop")();
    expect(worker.signals).toEqual(["SIGTERM"]);

    expect(res).toEqual({ workerWasRunning: true, pid: worker.pid });
  });

  test("succeeds when no worker is running", async () => {
    const res = await handler("schedules_worker_stop")();

    expect(res).toEqual({ workerWasRunning: false });
  });

  test("sets the administratively-stopped flag so the watchdog does not respawn", async () => {
    await handler("schedules_worker_stop")();
    expect(isScheduleWorkerAdministrativelyStopped()).toBe(true);
  });
});

describe("schedules_worker_status", () => {
  test("reports a running worker with its PID", async () => {
    worker.running();

    const res = await handler("schedules_worker_status")();

    expect(res).toEqual({ status: "running", pid: worker.pid });
  });

  test("reports not_running when the worker process is absent", async () => {
    const res = await handler("schedules_worker_status")();

    expect(res).toEqual({ status: "not_running" });
  });
});
