// @ts-check
/**
 * `co-located-tests` — test files live beside the module they test.
 *
 * The repo's one placement pattern for tests is a co-located `*.test.ts`
 * sitting directly next to the source it covers (`clients/web` and
 * `electron-desktop` already live this way everywhere). Two legacy shapes
 * scatter a module across two homes:
 *
 * - a `__tests__/` directory holding the tests one level down — the test is
 *   invisible from the source file's own directory listing, every import
 *   sprouts an extra `../` rung, and renaming or moving a module silently
 *   leaves its tests behind in a directory nothing else references
 * - a test file whose basename names a module that is not beside it — the
 *   test drifted away from its subject (or covers a module that has since
 *   moved), and nothing in the subject's own directory listing says the
 *   behavior is covered
 *
 * Flagged: a test file (basename matching `*.test.*` or `*.spec.*`) either
 * running through a `__tests__/` directory segment or lacking a same-stem
 * source file in its own directory.
 *
 * Not flagged:
 * - co-located tests (`src/x/foo.test.tsx` next to `src/x/foo.ts` — the
 *   extension of the subject does not have to match the test's)
 * - non-test support files under `__tests__/` (fixtures, helpers) — they
 *   are not test entries; they migrate alongside the tests that use them
 *
 * The fix is mechanical: move the file up beside its source (strip the
 * `__tests__/` segment) and drop one `../` from each relative import
 * specifier, or merge it into the colocated test that already lives there.
 * Land warn-only with a pin: the legacy flood gets counted down, not
 * grandfathered in.
 */

import { existsSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

/** The benchmark runner uses .benchmark.test.ts for opt-in suites. */
const TEST_STEM = /^(.*?)(?:\.benchmark)?\.(?:test|spec)\.([cm]?[jt]sx?)$/;

/** What a subject module can sit next to a test as. */
const SOURCE_EXTENSIONS = ["ts", "tsx", "js", "jsx", "mjs", "cjs"];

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
        "Test files must sit beside the module they test — colocated, with a source sibling.",
    },
    schema: [],
    messages: {
      misplaced:
        "Tests live beside their source — move this file out of `__tests__/` to '{{dest}}', directly next to the module it tests (each relative import specifier loses one `../`).",
      missing:
        "No sibling '{{stem}}' beside this test — test files live beside the module they test. Move this test next to its subject, or merge it into the colocated test that already does.",
    },
  },

  create(context) {
    const match = TEST_STEM.exec(basename(context.filename));
    if (!match) return {};

    const misplaced = inTestsDirectory(context.filename);
    const siblingExists = SOURCE_EXTENSIONS.some((ext) =>
      existsSync(join(dirname(context.filename), `${match[1]}.${ext}`)),
    );
    if (!misplaced && siblingExists) return {};

    return {
      // One report per file: the violation is the file's home, not a line
      // in it, so the pin counts drifted FILES, not report sites.
      Program(program) {
        context.report({
          node: program,
          messageId: misplaced ? "misplaced" : "missing",
          data: misplaced
            ? { dest: relative(context.cwd, coLocatedPath(context.filename)) }
            : { stem: match[1] },
        });
      },
    };
  },
};

export const coLocatedTests = rule;
