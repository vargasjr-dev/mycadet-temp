#!/usr/bin/env bun
import { Command } from "commander";

const program = new Command()
  .name("evals")
  .description("Run Cadet evaluations");

program
  .command("run")
  .description("Run all registered scenarios")
  .action(() => {
    console.log("No scenarios registered. 0 trials run.");
  });

if (process.argv.length === 2) program.help();
program.parse();
