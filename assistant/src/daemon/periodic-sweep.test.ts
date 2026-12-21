import { afterEach, expect, test } from "bun:test";

import type { StopTask } from "@mycadet/shared/lifecycle";

import { waitFor } from "../__tests__/helpers/wait-for.js";
import { startAppPinReconcileSweep } from "../apps/app-pin-reconciler.js";
import { getDb } from "../persistence/db-connection.js";
import { startChannelRetrySweep } from "../runtime/channel-retry-sweep.js";
import { startGuardianExpirySweep } from "../runtime/routes/guardian-expiry-sweep.js";
import { startInferenceProfileSessionReaper } from "../runtime/routes/inference-profile-session-reaper.js";
import { startPluginScheduleReconcileSweep } from "../schedule/plugin-schedule-reconciler.js";
import { startTelegramWebhookHealthSweep } from "../telegram/webhook-health.js";
import {
  finishMigrations,
  resetReadinessForTest,
  setDbMigrating,
  setDbMigrationFailed,
} from "./daemon-readiness.js";
import { startPeriodicSweep } from "./periodic-sweep.js";

const stops: StopTask[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) {
    await stop();
  }
  resetReadinessForTest();
});

test("a slow pass skips intervening ticks and stopping prevents new passes", async () => {
  const pending = Promise.withResolvers<void>();
  let calls = 0;
  const stop = startPeriodicSweep(1, () => {
    calls++;
    return pending.promise;
  });
  stops.push(stop);
  await waitFor(() => calls > 0);
  await Bun.sleep(10);
  expect(calls).toBe(1);
  pending.resolve();
  await waitFor(() => calls > 1);
  await stop();
  const stoppedAt = calls;
  await Bun.sleep(10);
  expect(calls).toBe(stoppedAt);
});

const maintenance = [
  startGuardianExpirySweep,
  startInferenceProfileSessionReaper,
];
const readyOnly = [
  startChannelRetrySweep,
  startTelegramWebhookHealthSweep,
  startPluginScheduleReconcileSweep,
];

function started(tasks: Array<() => StopTask | void>) {
  for (const start of tasks) {
    const stop = start();
    if (stop) {
      stops.push(stop);
    }
  }
  return stops.length;
}

test("all five sweeps start after migrations without an HTTP listener", () => {
  getDb();
  expect(started([...maintenance, ...readyOnly])).toBe(0);
  setDbMigrating();
  finishMigrations();
  expect(started([...maintenance, ...readyOnly])).toBe(5);
});

test("a failed migration step allows only expiry and cleanup", () => {
  getDb();
  setDbMigrationFailed(undefined, {
    failedMigrations: [{ name: "failed step" }],
  });
  expect(started(readyOnly)).toBe(0);
  expect(started(maintenance)).toBe(2);
});

test("a fatal database initialization error skips all five sweeps", () => {
  getDb();
  setDbMigrationFailed(new Error("initialization failed"));
  expect(started([...maintenance, ...readyOnly])).toBe(0);
});

test("app pin startup waits for migrations before its first cleanup", () => {
  getDb();
  setDbMigrating();
  expect(startAppPinReconcileSweep()).toBeUndefined();
  setDbMigrationFailed(new Error("initialization failed"));
  expect(startAppPinReconcileSweep()).toBeUndefined();
});
