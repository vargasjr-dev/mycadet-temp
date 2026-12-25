#!/usr/bin/env bun
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Command } from "commander";

import { qwen } from "./profile.js";
import { loadScenarios } from "./scenarios.js";
import { runTrial } from "./trial.js";

const program = new Command()
  .name("evals")
  .description("Run Cadet evaluations");

program
  .command("run")
  .description("Run all registered scenarios")
  .action(async () => {
    const scenarios = await loadScenarios(
      resolve(import.meta.dir, "../benchmarks/personal-intelligence"),
    );
    if (!scenarios.length) {
      console.log("No scenarios registered. 0 trials run.");
      return;
    }
    const directory = resolve(import.meta.dir, "../runs", crypto.randomUUID());
    await mkdir(directory, { recursive: true, mode: 0o700 });
    console.log(`Trial records: ${directory}`);
    for (const scenario of scenarios) {
      await runTrial(scenario, qwen, directory);
    }
    console.log(
      `${scenarios.length} ${scenarios.length === 1 ? "trial" : "trials"} completed (ungraded).`,
    );
  });

if (process.argv.length === 2) program.help();
program.parseAsync().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
