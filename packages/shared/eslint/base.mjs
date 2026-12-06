// @ts-check
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

import { coLocatedTests } from "./co-located-tests.mjs";
import { importsFirst } from "./imports-first.mjs";
import { noEmptyImports } from "./no-empty-imports.mjs";
import { noRedundantWrappers } from "./no-redundant-wrappers.mjs";
import { noReExports } from "./no-re-exports.mjs";
import { testSiblingSource } from "./test-sibling-source.mjs";

export const mycadetPlugin = {
  rules: {
    "co-located-tests": coLocatedTests,
    "imports-first": importsFirst,
    "no-empty-imports": noEmptyImports,
    "no-redundant-wrappers": noRedundantWrappers,
    "no-re-exports": noReExports,
    "test-sibling-source": testSiblingSource,
  },
};

export function baseEslintConfig() {
  return defineConfig([
    ...tseslint.configs.recommended,
    globalIgnores([
      "dist/**",
      "node_modules/**",
      ".next/**",
      "next-env.d.ts",
      "out/**",
      "src/generated/**",
      "storybook-static/**",
      "drizzle/**",
    ]),
    {
      plugins: { "@mycadet": mycadetPlugin },
      languageOptions: {
        parserOptions: {
          tsconfigRootDir: process.cwd(),
        },
      },
      rules: {
        "@typescript-eslint/no-unused-vars": [
          "error",
          { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
        ],
        "@typescript-eslint/consistent-type-assertions": [
          "warn",
          { assertionStyle: "never" },
        ],
        "no-useless-assignment": "warn",
        "@mycadet/co-located-tests": "warn",
        "@mycadet/test-sibling-source": "warn",
        "@mycadet/no-re-exports": "error",
        "@mycadet/no-redundant-wrappers": "error",
      },
    },
  ]);
}
