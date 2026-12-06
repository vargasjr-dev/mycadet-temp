// @ts-check
/**
 * `test-sibling-source` — a test file must have a source sibling.
 *
 * `co-located-tests` bans the `__tests__/` directory home; this closes the
 * remaining placement: a test file whose subject is not next to it. The
 * repo's test naming is `<subject>.test.ts`, so a test file's home already
 * names its subject — if `<subject>.ts` is not in the same directory, the
 * test drifted away from the module it covers (or covers a module that has
 * since moved), and nothing in the subject's own directory listing says the
 * behavior is covered.
 *
 * Flagged: a test file (basename matching `*.test.*` or `*.spec.*`, with an
 * optional `.benchmark.` rung) with no same-basename source file beside it.
 *
 * Not flagged:
 * - tests sitting beside their subject (`src/x/foo.test.ts` + `src/x/foo.ts`)
 * - non-test support files (fixtures, helpers, mocks) — they are not test
 *   entries and have no sibling expectation
 *
 * The fix: move the test beside its subject, or merge it into the colocated
 * test that already lives there. Land warn-only with a pin: the drifted
 * files get counted down, not grandfathered in.
 */

import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const TEST_FILE = /^(.*?)(?:\.benchmark)?\.(?:test|spec)\.([cm]?[jt]sx?)$/;

const rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Test files must have a same-basename source file in their own directory.",
    },
    schema: [],
    messages: {
      missing:
        "No sibling '{{sibling}}' beside this test — test files live beside the module they test. Move this test next to its subject, or merge it into the colocated test that already does.",
    },
  },

  create(context) {
    const match = TEST_FILE.exec(basename(context.filename));
    if (!match) return {};

    const sibling = join(dirname(context.filename), `${match[1]}.${match[2]}`);
    if (existsSync(sibling)) return {};

    return {
      // One report per file: the violation is the file's home, not a line
      // in it, so the pin counts drifted FILES, not report sites.
      Program(program) {
        context.report({
          node: program,
          messageId: "missing",
          data: { sibling: `${match[1]}.${match[2]}` },
        });
      },
    };
  },
};

export const testSiblingSource = rule;
export default rule;
