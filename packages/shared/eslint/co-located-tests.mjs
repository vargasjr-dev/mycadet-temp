// @ts-check
/**
 * `co-located-tests` — test files live beside the module they test.
 *
 * The repo's one placement pattern for tests is a co-located `*.test.ts`
 * sitting directly next to the source it covers (`clients/web` and
 * `electron-desktop` already live this way everywhere). The legacy shape —
 * a `__tests__/` directory holding the tests one level down — scatters a
 * module across two homes: the test is invisible from the source file's
 * own directory listing, every import sprouts an extra `../` rung, and
 * renaming or moving a module silently leaves its tests behind in a
 * directory nothing else references.
 *
 * Flagged: a test file (basename matching `*.test.*` or `*.spec.*`) whose
 * path runs through a `__tests__/` directory segment.
 *
 * Not flagged:
 * - co-located tests (`src/x/foo.test.ts` next to `src/x/foo.ts`)
 * - non-test support files under `__tests__/` (fixtures, helpers) — they
 *   are not test entries; they migrate alongside the tests that use them
 * - any file outside a `__tests__/` segment, whatever its name
 *
 * The fix is mechanical: move the file up beside its source (strip the
 * `__tests__/` segment) and drop one `../` from each relative import
 * specifier. Land warn-only with a pin: the legacy flood gets counted
 * down, not grandfathered in.
 */

import { basename, relative } from "node:path";

/** Basenames a test entry can carry. */
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/**
 * Whether the linted file sits inside a `__tests__/` directory.
 * `context.filename` is the absolute path; segment boundaries work for
 * both separators.
 */
function inTestsDirectory(filename) {
  const segments = filename.split(/[/\\]/);
  segments.pop(); // the basename is not a directory segment
  return segments.includes("__tests__");
}

/**
 * The co-located destination: `src/x/__tests__/foo.test.ts` ->
 * `src/x/foo.test.ts` — the last `__tests__` segment removed.
 */
function coLocatedPath(filename) {
  const segments = filename.split(/[/\\]/);
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i] === "__tests__") {
      segments.splice(i, 1);
      break;
    }
  }
  return segments.join("/");
}

const rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Test files must sit beside the module they test, not in __tests__/ directories.",
    },
    schema: [],
    messages: {
      misplaced:
        "Tests live beside their source — move this file out of `__tests__/` to '{{dest}}', directly next to the module it tests (each relative import specifier loses one `../`).",
    },
  },

  create(context) {
    if (!TEST_FILE.test(basename(context.filename))) return {};
    if (!inTestsDirectory(context.filename)) return {};

    return {
      // One report per file: the violation is the file's home, not a line
      // in it, so the pin counts misplaced FILES, not report sites.
      Program(program) {
        context.report({
          node: program,
          messageId: "misplaced",
          data: {
            dest: relative(context.cwd, coLocatedPath(context.filename)),
          },
        });
      },
    };
  },
};

export const coLocatedTests = rule;
export default rule;
