import { baseEslintConfig } from "@mycadet/shared/eslint/base";
import { defineConfig } from "eslint/config";
import simpleImportSort from "eslint-plugin-simple-import-sort";

import cliNoDaemonInternals from "./eslint-rules/cli-no-daemon-internals.js";

const eslintConfig = defineConfig([
  ...baseEslintConfig(),
  {
    plugins: {
      "simple-import-sort": simpleImportSort,
    },
    rules: {
      // Require braces on every control-statement body (if/else/for/
      // while/do). A braceless body is a maintenance hazard: a second
      // line added under the condition reads as guarded but always runs.
      curly: ["error", "all"],
      "simple-import-sort/imports": [
        "error",
        {
          groups: [
            // Runtime builtins (Node.js and Bun)
            ["^node:", "^bun:"],
            // External packages
            ["^@?\\w"],
            // Internal/relative imports
            ["^\\."],
          ],
        },
      ],
      "simple-import-sort/exports": "error",
      "@typescript-eslint/no-explicit-any": "error",
      // Flag `mock.module` at warning level: the lint script pins
      // --max-warnings to the current count and each PR chips away at it
      // (same countdown the cli uses for `as` casts). Prefer running the
      // test on the real backend behind a seam — e.g. the memory-backed
      // helpers in src/__tests__/helpers/secure-keys.ts — instead of
      // masking module state.
      //
      // Also flag namespace imports (`import * as ns`) in the same countdown:
      // a namespace hides which members the consumer actually uses, and knip
      // cannot attribute members through every namespace shape. Import the
      // named members instead. Test files are exempt (the block below) — the
      // mock.module seam idiom spreads namespaces by design. The embedded
      // plugin-api wrapper is exempt too (the block below) — the namespace
      // object itself is the published value.      "no-restricted-syntax": [
        "warn",
        {
          selector:
            "CallExpression[callee.object.name='mock'][callee.property.name='module']",
          message:
            "mock.module masks module state across tests; run on the real backend behind a seam instead. Remaining uses are being counted down — do not add new ones.",
        },
        {
          selector:
            "ImportDeclaration[importKind!='type'] > ImportNamespaceSpecifier",
          message:
            "Namespace imports hide the used surface — import the named members instead. Counted down like mock.module; do not add new ones.",
        },
      ],
    },
  },
  {
    files: ["**/__tests__/**/*.ts", "**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      // Restated without the namespace-import rule: the test mock idiom
      // (`import * as ns` + mock.module) legitimately holds a namespace.
      // Flat config replaces rule options rather than merging, so this
      // override must restate every rule it wants to keep.
      "no-restricted-syntax": [
        "warn",
        {
          selector:
            "CallExpression[callee.object.name='mock'][callee.property.name='module']",
          message:
            "mock.module masks module state across tests; run on the real backend behind a seam instead. Remaining uses are being counted down — do not add new ones.",
        },
      ],
    },
  },
  {
    // The embedded plugin-api wrapper loads the whole plugin-api module
    // graph and publishes the module namespace on `globalThis` for the
    // workspace shim to re-bind. The namespace object IS the published
    // value, so named imports cannot express it. Restated without the
    // namespace-import selector; flat config replaces rule options rather
    // than merging, so the mock.module rule is restated to keep it.
    files: ["src/embedded/plugin-api.ts"],
    rules: {
      "no-restricted-syntax": [
        "warn",
        {
          selector:
            "CallExpression[callee.object.name='mock'][callee.property.name='module']",
          message:
            "mock.module masks module state across tests; run on the real backend behind a seam instead. Remaining uses are being counted down — do not add new ones.",
        },
      ],
    },
  },
  {
    files: ["src/config/*-schema.ts", "src/config/schema.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  // Two unrelated import bans share one `no-restricted-imports` entry on
  // purpose: flat config replaces rule options rather than merging them, so a
  // second block setting the same rule over overlapping files would silently
  // drop the first one's patterns.
  //
  // 1. Managed-column profile resolution (`getEffectiveProfile(s)`) resolves
  //    default profiles against the cadet column only, ignoring
  //    `llm.defaultProvider`; on a BYO install that is not the body that
  //    dispatches. Runtime code must use `resolveDefaultProfileForProvider` /
  //    `getEffectiveProfilesForProvider` instead. The allowlist below is the
  //    full set of intentional managed-column consumers: the catalog itself,
  //    hatch-time seeding (writes managed stubs by design), and write-path
  //    validation.
  //
  // 2. `cli/logger` is the plain-stdout writer for short-lived `assistant …`
  //    invocations. It has no level filtering and no log-file routing, so a
  //    daemon-side module reaching for it writes debug output straight to a
  //    stdout the daemon may not own. Daemon code uses `getLogger()` from
  //    `util/logger.js`. The pattern matches on the import specifier, so
  //    CLI-internal files (which reach their logger relatively, as
  //    `../logger.js`) are unaffected. The companion guard test
  //    `src/__tests__/cli-logger-boundary-guard.test.ts` enforces the same
  //    boundary by resolved path, independent of how a specifier is spelled.
  {
    files: ["src/**/*.ts"],
    ignores: [
      "src/config/default-profile-catalog.ts",
      "src/config/seed-inference-profiles.ts",
      "src/config/inference-profile-validation.ts",
      "**/__tests__/**",
      "**/*.test.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/default-profile-catalog.js"],
              importNames: ["getEffectiveProfile", "getEffectiveProfiles"],
              message:
                "Managed-column resolution ignores llm.defaultProvider. Use resolveDefaultProfileForProvider / getEffectiveProfilesForProvider with the parsed config's llm.defaultProvider ?? null.",
            },
            {
              group: ["**/cli/logger.js"],
              message:
                "cli/logger writes unfiltered plain text to stdout and is for src/cli/ only. Daemon and shared modules must use getLogger() from util/logger.js so output is level-filtered and routed to the log file. Within src/cli/, import the logger relatively (../logger.js).",
            },
          ],
        },
      ],
    },
  },
  // `cli/no-daemon-internals` keeps daemon-internal modules out of the CLI's
  // static import graph, so `assistant …` invocations (including the bash-tool
  // fast path) don't pay the memory cost of loading daemon subsystems. Keep at
  // `"error"`: a soft rule would let hoisted daemon imports creep back in.
  {
    files: ["src/cli/commands/**/*.ts"],
    // Tests are free to statically import daemon internals — the rule exists
    // to keep production command files' graphs lean.
    ignores: [
      "src/cli/commands/**/__tests__/**",
      "src/cli/commands/**/*.test.ts",
    ],
    plugins: {
      cli: { rules: { "no-daemon-internals": cliNoDaemonInternals } },
    },
    rules: { "cli/no-daemon-internals": "error" },
  },
  {
    // The plugin ships from baseEslintConfig; here the daemon opts into the
    // empty-import ban alongside the repo-wide re-export ban.
    rules: {
      "@mycadet/no-re-exports": "error",
      "@mycadet/no-empty-imports": "error",
    },
  },
]);

export default eslintConfig;
