#!/usr/bin/env bun
/**
 * Assistant test entrypoint. All orchestration (process isolation, diff
 * scoping, wall-clock timeout + retry, durations/sharding, coverage merge,
 * fixtures) lives in @mycadet/shared's run-isolated-tests, shared with the
 * gateway and the other package suites. This file only carries the
 * assistant's specifics: the bundled-catalog sync, the known-broken and
 * experimental file lists, and the pre-migrated DB fixture.
 */

import { basename } from "node:path";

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
  // QuickJS asyncify state wedges after an in-flight OOM/interrupt abort,
  // hanging the file until the per-file kill. Reproduces on main outside
  // CI; tracked separately from CI infra.
  "src/workflows/sandbox-escape.test.ts", // The long-await CPU-guard reset tests. They pass by hand (including
  // pinned to 2 cores), but under CI's concurrent per-file workers the
  // asyncify resume can be starved past the per-test cap and the host
  // promise's resumption is lost — the same 0.32.0 asyncify fragility as
  // sandbox-escape above. Split out of sandbox.test.ts so the rest of that
  // file keeps running in CI. To triage: fix the asyncify wedge, then run
  // `bun test src/workflows/sandbox-cpu-guard-asyncify.test.ts` until green
  // and remove this entry.
  "src/workflows/sandbox-cpu-guard-asyncify.test.ts",
  // Local-layout assumption: expects the gateway to be a sibling checkout
  // (reads `<repo>/../gateway/src/auth/scopes.ts` and git-greps across it),
  // but the CI checks out the monorepo where gateway/ lives INSIDE the repo.
  // Pre-existing breakage surfaced by the full-suite dispatch run — the
  // diff-scoped lanes never picked this file up. To triage: rewrite its
  // paths for the monorepo layout, verify the greps still see the gateway,
  // then remove this entry.
  "src/runtime/auth/guard-tests.test.ts",
  // Stale tool names: expects `screen_point_at` / `run_workflow` /
  // `manage_workflows`, but #1200's screen-annotation fold renamed the
  // computer-use tools (now `computer_use_point_at` etc.) and no bundled
  // skill declares the workflow names. Surfaced by the full-suite dispatch
  // run — the diff-scoped lanes never picked this file up. To triage:
  // retarget its tool names at the current manifests, then remove this.
  "src/tools/side-effect-abort-guard.test.ts",
]);

await runIsolatedTests({
  filter: (file) => {
    const base = basename(file);
    // Always exclude benchmark files — run them with `bun run test:bench`.
    if (base.endsWith(".benchmark.test.ts")) {
      return false;
    }
    if (KNOWN_BROKEN_FILES.has(file)) {
      return false;
    }
    return true;
  },
  fixture: {
    script: "scripts/build-test-fixtures.ts",
    envVar: "CADET_TEST_FIXTURES_DIR",
  },
});
