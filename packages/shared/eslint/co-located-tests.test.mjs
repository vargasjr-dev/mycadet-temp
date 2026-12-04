/**
 * Unit tests for the co-located-tests ESLint rule.
 *
 * Run with: `bun test packages/shared/eslint/co-located-tests.test.mjs`
 *
 * A passing run prints "Ran 0 tests". That is a reporting artifact, not a
 * skip: bun does not expose `describe` / `it` as globals to `.mjs`, so
 * `RuleTester` falls back to its own inline runner and never registers with
 * bun's reporter. The cases still execute, a wrong expectation still throws,
 * and the process still exits non-zero. Verify by breaking a case on purpose.
 */
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";

import { coLocatedTests } from "./co-located-tests.mjs";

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
      name: "a test file beside its source is fine",
      filename: "assistant/src/i18n/i18n.test.ts",
      code: 'import { t } from "./i18n.js";\n\ntest("resolves", () => {});',
    },
    {
      name: "a test file with no __tests__ segment anywhere is fine",
      filename: "clients/web/src/domains/chat/hooks/use-chat.test.tsx",
      code: 'test("renders", () => {});',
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
      name: "a directory merely NAMED like a test is fine outside __tests__",
      filename: "src/latest.test.ts",
      code: "export const x = 1;",
    },
    {
      name: "default-filename scenarios (no __tests__) are fine",
      code: 'import { t } from "./i18n.js";\n\ntest("resolves", () => {});',
    },
  ],

  invalid: [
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
  ],
});
