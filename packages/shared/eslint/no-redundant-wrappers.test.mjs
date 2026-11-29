/**
 * Unit tests for the no-redundant-wrappers ESLint rule.
 *
 * Run with: `bun test packages/shared/eslint/no-redundant-wrappers.test.mjs`
 *
 * A passing run prints "Ran 0 tests". That is a reporting artifact, not a
 * skip: bun does not expose `describe` / `it` as globals to `.mjs`, so
 * `RuleTester` falls back to its own inline runner and never registers with
 * bun's reporter. The cases still execute, a wrong expectation still throws,
 * and the process still exits non-zero. Verify by breaking a case on purpose.
 */
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";

import { noRedundantWrappers } from "./no-redundant-wrappers.mjs";

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tseslint.parser,
    ecmaVersion: "latest",
    sourceType: "module",
  },
});

ruleTester.run("no-redundant-wrappers", noRedundantWrappers, {
  valid: [
    {
      name: "a function that does more than forward is fine",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local(x) {",
        "  if (x) return helper(x);",
        "  return 0;",
        "}",
      ].join("\n"),
    },
    {
      name: "a function that transforms its arguments is fine",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local(x) {",
        "  return helper(x + 1);",
        "}",
      ].join("\n"),
    },
    {
      name: "a function that reorders its arguments is fine",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local(x, y) {",
        "  return helper(y, x);",
        "}",
      ].join("\n"),
    },
    {
      name: "a void side-effect naming layer is fine",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local(x) {",
        "  helper(x);",
        "}",
      ].join("\n"),
    },
    {
      name: "an async wrapper forwarding without await changes the return type",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export async function local(x) {",
        "  return helper(x);",
        "}",
      ].join("\n"),
    },
    {
      name: "destructured parameters are not provably passed through",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local({ x }) {",
        "  return helper({ x });",
        "}",
      ].join("\n"),
    },
    {
      name: "rest parameters are not provably passed through",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local(...args) {",
        "  return helper(...args);",
        "}",
      ].join("\n"),
    },
    {
      name: "parameters with defaults are not provably passed through",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local(x = 1) {",
        "  return helper(x);",
        "}",
      ].join("\n"),
    },
    {
      name: "a call with a member-access argument is not a passthrough",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local(x) {",
        "  return helper(x.value);",
        "}",
      ].join("\n"),
    },
    {
      name: "a plain function declaration forwarding to this is call-site dependent",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local(x) {",
        "  return this.helper(x);",
        "}",
      ].join("\n"),
    },
    {
      name: "a class method with real logic is fine",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export class Thing {",
        "  local(x) {",
        "    const doubled = x * 2;",
        "    return helper(doubled);",
        "  }",
        "}",
      ].join("\n"),
    },
    {
      name: "a local wrapper around a locally-defined function is fine when args differ",
      code: [
        "function inner(x, y) {",
        "  return x + y;",
        "}",
        "",
        "export function outer(x) {",
        "  return inner(x, x);",
        "}",
      ].join("\n"),
    },
    {
      name: "a wrapper with a different argument count is fine",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local(x) {",
        "  return helper(x, x);",
        "}",
      ].join("\n"),
    },
    {
      name: "an empty function is fine",
      code: "export function local() {}",
    },
    {
      name: "a class method overload signature is fine",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export class Thing {",
        "  local(x: string): number;",
        "  local(x: number): number;",
        "}",
      ].join("\n"),
    },
    {
      name: "forwarding to a let-bound callee is a real late-binding seam",
      code: [
        "let listener = () => {};",
        "",
        "export const emit = (url: string) => listener(url);",
      ].join("\n"),
    },
    {
      name: "forwarding to a var-bound callee stays allowed",
      code: [
        "var handler = () => 0;",
        "",
        "export const emit = () => handler();",
      ].join("\n"),
    },
    {
      name: "forwarding to a parameter stays allowed",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function run(task: (n: number) => number) {",
        "  const runIt = (n: number) => task(n);",
        "  return runIt(1);",
        "}",
      ].join("\n"),
    },
  ],

  invalid: [
    {
      name: "overload signatures are skipped but a forwarding implementation flags",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local(x: string): number;",
        "export function local(x: number): number;",
        "export function local(x: string | number): number {",
        "  return helper(x);",
        "}",
      ].join("\n"),
      errors: [{ messageId: "wrapper", data: { name: "helper" } }],
    },
    {
      name: "a function declaration that only forwards",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local(x, y) {",
        "  return helper(x, y);",
        "}",
      ].join("\n"),
      errors: [{ messageId: "wrapper", data: { name: "helper" } }],
    },
    {
      name: "a zero-argument forward",
      code: [
        'import { getLog } from "./log.js";',
        "",
        "export function getLogger() {",
        "  return getLog();",
        "}",
      ].join("\n"),
      errors: [{ messageId: "wrapper", data: { name: "getLog" } }],
    },
    {
      name: "an arrow with a block body that only forwards",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export const local = (x) => {",
        "  return helper(x);",
        "};",
      ].join("\n"),
      errors: [{ messageId: "wrapper", data: { name: "helper" } }],
    },
    {
      name: "an expression-body arrow that only forwards",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export const local = (x) => helper(x);",
      ].join("\n"),
      errors: [{ messageId: "wrapper", data: { name: "helper" } }],
    },
    {
      name: "a function expression assigned to a const",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export const local = function (x) {",
        "  return helper(x);",
        "};",
      ].join("\n"),
      errors: [{ messageId: "wrapper", data: { name: "helper" } }],
    },
    {
      name: "an async wrapper forwarding with await",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export async function local(x) {",
        "  return await helper(x);",
        "}",
      ].join("\n"),
      errors: [{ messageId: "wrapper", data: { name: "helper" } }],
    },
    {
      name: "a class method forwarding to this.member",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export class Thing {",
        "  local(x) {",
        "    return this.helper(x);",
        "  }",
        "",
        "  helper(x) {",
        "    return x;",
        "  }",
        "}",
      ].join("\n"),
      errors: [{ messageId: "wrapper", data: { name: "this.helper" } }],
    },
    {
      name: "a class method forwarding to a free function",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export class Thing {",
        "  local(x) {",
        "    return helper(x);",
        "  }",
        "}",
      ].join("\n"),
      errors: [{ messageId: "wrapper", data: { name: "helper" } }],
    },
    {
      name: "an object method that only forwards",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export const thing = {",
        "  local(x) {",
        "    return helper(x);",
        "  },",
        "};",
      ].join("\n"),
      errors: [{ messageId: "wrapper", data: { name: "helper" } }],
    },
    {
      name: "a property holding a forwarding arrow",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export const thing = {",
        "  local: (x) => helper(x),",
        "};",
      ].join("\n"),
      errors: [{ messageId: "wrapper", data: { name: "helper" } }],
    },
    {
      name: "type-annotated parameters still pass through provably",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local(x: number, y: string) {",
        "  return helper(x, y);",
        "}",
      ].join("\n"),
      errors: [{ messageId: "wrapper", data: { name: "helper" } }],
    },
    {
      name: "a wrapper with a leading comment still only forwards",
      code: [
        'import { helper } from "./helper.js";',
        "",
        "export function local(x) {",
        "  // Returns the helper.",
        "  return helper(x);",
        "}",
      ].join("\n"),
      errors: [{ messageId: "wrapper", data: { name: "helper" } }],
    },
  ],
});
