#!/usr/bin/env bun
import { Command } from "commander";

import { firstHour } from "../benchmarks/personal-intelligence/first-hour.js";
import { runTrial } from "./trial.js";

const program = new Command()
  .name("evals")
  .description("Run Cadet evaluations");

program
  .command("run")
  .description("Run all registered scenarios")
  .action(async () => {
    const scenarios = [firstHour];
    if (!scenarios.length) {
      console.log("No scenarios registered. 0 trials run.");
      return;
    }
    for (const scenario of scenarios) {
      console.log(`[${scenario.id}] Guardian: ${scenario.prompt}`);
      const answer = await runTrial(scenario);
      console.log(`Cadet: ${answer}`);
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
