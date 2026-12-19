#!/usr/bin/env bun
/**
 * Assistant test entrypoint. All orchestration (process isolation, diff
 * scoping, wall-clock timeout + retry, durations/sharding, coverage merge,
 * fixtures) lives in @mycadet/shared's run-isolated-tests, shared with the
 * gateway and the other package suites. This file only carries the
 * assistant's specifics: the bundled-catalog sync, the known-broken and
 * experimental file lists, and the pre-migrated DB fixture.
 */

import { runIsolatedTests } from "@mycadet/shared/scripts/run-isolated-tests";

// Tests that exist in the tree but are known-broken when run. Excluded
// unconditionally until triage lands a fix for each. Entries must be
// repo-relative paths (matching by basename would silently exclude every copy
// of ambiguous names like `connect.test.ts` that recur under multiple
// `src/cli/commands/*/__tests__/` directories). To triage: run
// `bun test <path>` and fix until green, then remove it here.
const KNOWN_BROKEN_FILES = new Set<string>([
  // Stale guard: PR #5 (docs trim) removed the .claude/skills/ tree and the
  // README lifecycle section this guard enforces. The rebrand workstream
  // owns rewriting it for the new canonical commands.
  "src/lifecycle-docs-guard.test.ts",
]);

await runIsolatedTests({
  filter: (file) => !KNOWN_BROKEN_FILES.has(file),
  fixture: {
    script: "scripts/build-test-fixtures.ts",
    envVar: "CADET_TEST_FIXTURES_DIR",
  },
});
