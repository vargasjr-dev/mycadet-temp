#!/usr/bin/env bun
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Command, Option } from "commander";

import { formatGrade } from "./report.js";
import { loadScenarios } from "./scenarios.js";
import { runTrial } from "./trial.js";
import { bare } from "./worlds/bare.js";
import { firecracker } from "./worlds/firecracker.js";
import { baseten } from "./worlds/baseten.js";

const worlds = [bare, firecracker, baseten];

const program = new Command()
  .name("evals")
  .description("Run Cadet evaluations");

program
  .command("run")
  .argument("[id]", "Run just this scenario, for example greeting")
  .description("Run one scenario by ID or all registered scenarios")
  .addOption(
    new Option("--world <world>", "Where to run each trial")
      .choices(worlds.map((w) => w.name))
      .default(bare.name),
  )
  .action(async (id: string | undefined, options: { world: string }) => {
    const world = worlds.find((w) => w.name === options.world)!;
    const scenarios = await loadScenarios(
      resolve(import.meta.dir, "../benchmarks/personal-intelligence"),
      id,
    );
    if (!scenarios.length) {
      console.log("No scenarios registered. 0 trials run.");
      return;
    }
    const directory = resolve(import.meta.dir, "../runs", crypto.randomUUID());
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (id !== undefined) {
      console.log(`Running ${id} in ${world.name}`);
      console.log(`Evidence: ${resolve(directory, id + ".json")}`);
    } else {
      console.log(`Trial records: ${directory}`);
    }
    for (const scenario of scenarios) {
      const grade = await runTrial(scenario, world, directory);
      if (id !== undefined) {
        console.log(formatGrade(id, grade));
        return;
      }
      console.log(
        `${scenario.id}  ${grade ? grade.score + "/100" : "ungraded"}`,
      );
    }
    console.log(
      `${scenarios.length} ${scenarios.length === 1 ? "trial" : "trials"} completed.`,
    );
  });

if (process.argv.length === 2) program.help();
program.parseAsync().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
