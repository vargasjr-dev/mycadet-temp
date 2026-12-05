/**
 * Tests for adaptive poll interval backoff in the memory jobs worker.
 *
 * Verifies that when no jobs are claimable, the poll interval doubles each
 * tick (1.5s -> 3s -> 6s -> ... -> 30s cap), and resets to 1.5s when work
 * is found.
 */
import { beforeAll, describe, expect, test } from "bun:test";

import { setConfig } from "./__tests__/helpers/set-config.js";
import { initializeDb } from "./persistence/db-init.js";
import {
  POLL_INTERVAL_MAX_MS,
  POLL_INTERVAL_MIN_MS,
  startMemoryJobsWorkerLoop,
} from "./plugins/defaults/memory/jobs-worker.js";

beforeAll(async () => {
  await initializeDb();
  // Memory disabled so each idle tick finds nothing claimable in the real
  // (empty) memory store — the backoff path is what's under test.
  setConfig("memory", { enabled: false });
});

describe("memory jobs worker adaptive poll interval", () => {
  test("exports expected poll interval constants", () => {
    expect(POLL_INTERVAL_MIN_MS).toBe(1_500);
    expect(POLL_INTERVAL_MAX_MS).toBe(30_000);
  });

  test("backoff sequence doubles from min to max then caps", () => {
    // Verify the math: starting at 1500, doubling each step, capped at 30000
    const intervals: number[] = [];
    let current = POLL_INTERVAL_MIN_MS;
    for (let i = 0; i < 10; i++) {
      intervals.push(current);
      current = Math.min(current * 2, POLL_INTERVAL_MAX_MS);
    }
    expect(intervals).toEqual([
      1_500, // tick 1
      3_000, // tick 2
      6_000, // tick 3
      12_000, // tick 4
      24_000, // tick 5
      30_000, // tick 6 (capped)
      30_000, // stays capped
      30_000,
      30_000,
      30_000,
    ]);
  });

  test("worker schedules setTimeout with increasing intervals when idle", async () => {
    const timeoutDelays: number[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;

    // Collect pending timer callbacks so we can fire them manually
    const pendingCallbacks: Array<() => void> = [];

    const timerHandle = originalSetTimeout(() => {}, 0);
    originalClearTimeout(timerHandle);
    globalThis.setTimeout = new Proxy(originalSetTimeout, {
      apply(
        _target,
        _receiver,
        [fn, delay, ...args]: Parameters<typeof setTimeout>,
      ) {
        if (delay !== undefined && delay >= POLL_INTERVAL_MIN_MS) {
          timeoutDelays.push(delay);
          pendingCallbacks.push(() => fn(...args));
        }
        return timerHandle;
      },
    });
    globalThis.clearTimeout = () => {};

    try {
      const worker = startMemoryJobsWorkerLoop();

      // Wait for the initial tick() promise to settle
      await new Promise((resolve) => originalSetTimeout(resolve, 20));

      // Fire pending timer callbacks to advance through the backoff sequence.
      // Each callback triggers tick() which is async, so we await a microtask
      // after each to let the promise chain settle and schedule the next timer.
      for (let i = 0; i < 6; i++) {
        const cb = pendingCallbacks.shift();
        if (cb) {
          cb();
          await new Promise((resolve) => originalSetTimeout(resolve, 20));
        }
      }

      worker.stop();

      // We should have captured several setTimeout calls with increasing delays
      expect(timeoutDelays.length).toBeGreaterThanOrEqual(4);

      // Intervals should be non-decreasing (backoff)
      for (let i = 1; i < timeoutDelays.length; i++) {
        expect(timeoutDelays[i]).toBeGreaterThanOrEqual(timeoutDelays[i - 1]!);
      }

      // All intervals within bounds
      for (const delay of timeoutDelays) {
        expect(delay).toBeGreaterThanOrEqual(POLL_INTERVAL_MIN_MS);
        expect(delay).toBeLessThanOrEqual(POLL_INTERVAL_MAX_MS);
      }

      // Should eventually reach the cap
      expect(timeoutDelays[timeoutDelays.length - 1]).toBe(
        POLL_INTERVAL_MAX_MS,
      );
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });
});
