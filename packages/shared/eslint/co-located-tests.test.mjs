/**
 * Unit tests for the co-located-tests ESLint rule.
 *
 * The rule consults the real filesystem for the sibling check, so the
 * sibling-bearing cases pin real files inside this `eslint/` directory —
 * every rule spec here is colocated with its rule module, which makes
 * them valid-case fixtures for free. The `__tests__` cases keep synthetic
 * paths: the misplaced report never consults the filesystem.
 *
 * Run with: `cd packages/shared && bun test eslint/co-located-tests.test.mjs`
 *
 * A passing run prints "Ran 0 tests". That is a reporting artifact, not a
 * skip: bun does not expose `describe` / `it` as globals to `.mjs`, so
 * `RuleTester` falls back to its own inline runner and never registers with
 * bun's reporter. The cases still execute, a wrong expectation still throws,
 * and the process still exits non-zero. Verify by breaking a case on purpose.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";

import { coLocatedTests } from "./co-located-tests.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const beside = (name) => join(here, name);

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tseslint.parser,
    ecmaVersion: "latest",
    sourceType: "module",
  },
});

ruleTester.run("co-located-tests", coLocatedTests, {
  valid: [
    {
      name: "a benchmark beside its subject is colocated",
      filename: beside("co-located-tests.benchmark.test.ts"),
      code: "test('benchmark', () => {});",
    },
    {
      name: "a test file beside its source is fine",
      filename: beside("co-located-tests.test.mjs"),
      code: 'import { t } from "./i18n.js";\n\ntest("resolves", () => {});',
    },
    {
      name: "the subject's extension may differ from the test's",
      filename: join(
        here,
        "../../../clients/web/src/lib/error-reporting/capture-error.test.tsx",
      ),
      code: 'import { t } from "./i18n.js";\n\ntest("resolves", () => {});',
    },
    {
      name: "a non-test support file under __tests__ is not a misplaced test entry",
      filename: "assistant/src/i18n/__tests__/helpers.ts",
      code: "export const fixture = { a: 1 };",
    },
    {
      name: "a fixture under __tests__ is not flagged either",
      filename: "assistant/src/i18n/__tests__/fixtures/catalog.json.ts",
      code: "export const catalog = {};",
    },
    {
      name: "default-filename scenarios (no __tests__) are fine",
      code: 'import { t } from "./i18n.js";\n\ntest("resolves", () => {});',
    },
  ],

  invalid: [
    {
      name: "a benchmark still needs a sibling",
      filename: beside("missing.benchmark.test.ts"),
      code: "test('benchmark', () => {});",
      errors: [{ messageId: "missing", data: { stem: "missing" } }],
    },
    {
      name: "a test file in a __tests__ directory is flagged with its destination",
      filename: "assistant/src/i18n/__tests__/i18n.test.ts",
      code: 'import { t } from "../i18n.js";\n\ntest("resolves", () => {});',
      errors: [
        {
          messageId: "misplaced",
          data: { dest: "assistant/src/i18n/i18n.test.ts" },
        },
      ],
    },
    {
      name: "the closest __tests__ segment is stripped for the destination hint",
      filename:
        "assistant/src/plugins/defaults/memory/v1/__tests__/filing-jobs.test.ts",
      code: 'test("files", () => {});',
      errors: [
        {
          messageId: "misplaced",
          data: {
            dest: "assistant/src/plugins/defaults/memory/v1/filing-jobs.test.ts",
          },
        },
      ],
    },
    {
      name: "spec files are test entries too",
      filename: "src/x/__tests__/widget.spec.ts",
      code: 'test("x", () => {});',
      errors: [
        { messageId: "misplaced", data: { dest: "src/x/widget.spec.ts" } },
      ],
    },
    {
      name: "a tests dir above the file's own subdir still flags",
      filename: "src/x/__tests__/deep/nested.test.tsx",
      code: 'test("x", () => {});',
      errors: [
        {
          messageId: "misplaced",
          data: { dest: "src/x/deep/nested.test.tsx" },
        },
      ],
    },
    {
      name: "a test with no source sibling is flagged",
      filename: beside("no-such-subject.test.mjs"),
      code: 'test("drifted", () => {});',
      errors: [{ messageId: "missing" }],
    },
    {
      name: "a drifted test outside any __tests__ dir still flags",
      filename: beside("no-such-subject.either.test.ts"),
      code: 'test("x", () => {});',
      errors: [{ messageId: "missing" }],
    },
  ],
});
