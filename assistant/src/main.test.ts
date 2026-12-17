import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";

// Startup is the only sweep on installs where the memory worker is disabled.
test("lifecycle sweeps orphaned entries on the DB-ready startup path", () => {
  const source = readFileSync(join(import.meta.dir, "main.ts"), "utf8");

  const sweepIndex = source.indexOf("drainOrphanedWatchTimelineEntries()");
  expect(sweepIndex).toBeGreaterThan(-1);

  // The drain yields between pages, so the call has to be awaited. Without
  // the await the count is a pending promise, which compares false against
  // zero, and the pass reports nothing swept however much it removed.
  expect(source).toContain("await drainOrphanedWatchTimelineEntries()");

  // `startRuntimeHttpServerBackgroundSweeps()` is the point where lifecycle
  // has established that migrations settled, so a call after it runs against
  // a database whose tables exist.
  const migrationsSettledIndex = source.indexOf(
    "startRuntimeHttpServerBackgroundSweeps();",
  );
  expect(migrationsSettledIndex).toBeGreaterThan(-1);
  expect(sweepIndex).toBeGreaterThan(migrationsSettledIndex);

  // The call sits under a `dbReady` guard, so a boot whose DB never opened
  // does not reach it.
  const guardIndex = source.lastIndexOf("if (dbReady) {", sweepIndex);
  expect(guardIndex).toBeGreaterThan(migrationsSettledIndex);
});
