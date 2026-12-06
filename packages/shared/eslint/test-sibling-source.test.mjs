/**
 * Unit tests for the test-sibling-source ESLint rule.
 *
 * The rule consults the real filesystem, so the cases pin files that
 * actually exist (or provably don't) inside this `eslint/` directory —
 * every `*.test.mjs` rule spec here is colocated with its rule module,
 * which makes them valid-case fixtures for free.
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

import { testSiblingSource } from "./test-sibling-source.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const beside = (name) => join(here, name);

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tseslint.parser,
    ecmaVersion: "latest",
    sourceType: "module",
  },
});

ruleTester.run("test-sibling-source", testSiblingSource, {
  valid: [
    {
      name: "a test file beside its rule module is fine",
      filename: beside("co-located-tests.test.mjs"),
      code: 'test("resolves", () => {});',
    },
    {
      name: "the .benchmark. rung strips too",
      filename: beside("test-sibling-source.benchmark.test.mjs"),
      code: 'test("bench", () => {});',
    },
    {
      name: "non-test files are never flagged",
      filename: beside("no-re-exports.mjs"),
      code: "export const x = 1;",
    },
    {
      name: "a helper without a test basename is not a test entry",
      filename: beside("helpers.ts"),
      code: "export const x = 1;",
    },
  ],

  invalid: [
    {
      name: "a test with no source sibling is flagged",
      filename: beside("no-such-subject.test.mjs"),
      code: 'test("drifted", () => {});',
      errors: [{ messageId: "missing" }],
    },
    {
      name: "a drifted benchmark test resolves to the bare subject",
      filename: beside("no-such-subject.benchmark.test.mjs"),
      code: 'test("drifted", () => {});',
      errors: [{ messageId: "missing" }],
    },
    {
      name: "a spec basename counts as a test entry",
      filename: beside("no-such-subject.spec.mjs"),
      code: 'test("drifted", () => {});',
      errors: [{ messageId: "missing" }],
    },
  ],
});
