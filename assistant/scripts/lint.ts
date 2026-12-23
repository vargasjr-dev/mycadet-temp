#!/usr/bin/env bun
/**
 * The assistant's lint gates in one pass — the single `bun run lint`.
 *
 * Steps run in order and the first failure stops the pass, so a red run's
 * output starts at the step that failed. Each step streams its own output.
 *
 * The ESLint warning cap tracks remaining module mocks and CLI IPC calls.
 * Lower it as warnings are removed. Never raise it.
 */

import { resolve } from "node:path";

const packageRoot = resolve(import.meta.dirname, "..");

type Step = { name: string; command: string[] };

const steps: Step[] = [
  {
    name: "skill specs",
    command: [
      "bun",
      "../scripts/skills/lint-skill-spec.mjs",
      "--dir",
      "src/config/bundled-skills",
      "--allow-tools-json",
    ],
  },
  {
    name: "plugin skill specs",
    command: ["bun", "../scripts/skills/lint-skill-spec.mjs"],
  },
  {
    name: "eslint",
    command: ["bunx", "eslint", ".", "--max-warnings", "1277"],
  },
  {
    name: "knip",
    command: [
      "bunx",
      "knip",
      "--include",
      "files,dependencies,unlisted,exports",
    ],
  },
  {
    name: "circular dependencies",
    command: [
      "bun",
      "scripts/check-circular-deps.ts",
      "--",
      "--max-cycles",
      "166",
    ],
  },
];

for (const step of steps) {
  console.log(`==> ${step.name}`);
  const proc = Bun.spawnSync(step.command, {
    cwd: packageRoot,
    stdio: ["inherit", "inherit", "inherit"],
  });
  if (proc.exitCode !== 0) {
    console.error(`✗ ${step.name}`);
    process.exit(proc.exitCode ?? 1);
  }
  console.log(`✓ ${step.name}`);
}

console.log("lint: all gates clear");
