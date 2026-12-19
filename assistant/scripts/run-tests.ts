#!/usr/bin/env bun
import { runIsolatedTests } from "@mycadet/shared/scripts/run-isolated-tests";

await runIsolatedTests({
  fixture: {
    script: "scripts/build-test-fixtures.ts",
    envVar: "CADET_TEST_FIXTURES_DIR",
  },
});
