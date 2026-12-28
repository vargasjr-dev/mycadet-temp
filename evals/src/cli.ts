#!/usr/bin/env bun
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Command, InvalidArgumentError, Option } from "commander";

import { profiles, qwen, type CadetProfile } from "./profile.js";
import { trialProgress } from "./progress.js";
import { formatGrade, formatConversation } from "./report.js";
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
  .description("Run matching scenarios with one Cadet profile")
  .option("--filter <value>", "Match part of a scenario ID, ignoring case")
  .option(
    "--profile <name>",
    `Choose one profile: ${profiles.map((p) => p.id).join(", ")} (default: ${qwen.id}). Opus requires ANTHROPIC_API_KEY. With --world baseten the key is sent to the sandbox.`,
    (name: string, previous?: CadetProfile) => {
      if (previous !== undefined)
        throw new InvalidArgumentError("Select only one profile per run.");
      const profile = profiles.find((p) => p.id === name);
      if (!profile)
        throw new InvalidArgumentError(`Unknown profile "${name}".`);
      return profile;
    },
  )
  .addOption(
    new Option("--world <world>", "Where to run each trial")
      .choices(worlds.map((w) => w.name))
      .default(bare.name),
  )
  .action(
    async (options: {
      world: string;
      filter?: string;
      profile?: CadetProfile;
    }) => {
      const world = worlds.find((w) => w.name === options.world)!;
      const profile = options.profile ?? qwen;
      const scenarios = await loadScenarios(
        resolve(import.meta.dir, "../benchmarks/personal-intelligence"),
        options.filter,
      );
      if (!scenarios.length) {
        console.log("No scenarios registered. 0 trials run.");
        return;
      }
      if (profile.provider === "anthropic") {
        if (world === firecracker)
          throw new Error(
            "Firecracker is offline. Use bare or baseten for Opus.",
          );
        if (!process.env.ANTHROPIC_API_KEY?.trim())
          throw new Error("Set ANTHROPIC_API_KEY to run Opus.");
      }
      const directory = resolve(
        import.meta.dir,
        "../runs",
        crypto.randomUUID(),
      );
      await mkdir(directory, { recursive: true, mode: 0o700 });
      console.log(`Running ${profile.id} (${profile.model}) in ${world.name}`);
      console.log(`Trial records: ${directory}`);
      for (const [index, scenario] of scenarios.entries()) {
        console.error(`\n[${index + 1}/${scenarios.length}] ${scenario.id}`);
        const progress = trialProgress();
        let result;
        try {
          result = await runTrial(
            scenario,
            world,
            directory,
            profile,
            progress.start,
          );
        } finally {
          progress.finish(!!result);
        }
        console.log(formatConversation(scenario.prompt, result.reply));
        console.log(formatGrade(scenario.id, result.grade));
      }
      console.log(
        `${scenarios.length} ${scenarios.length === 1 ? "trial" : "trials"} completed.`,
      );
    },
  );

if (process.argv.length === 2) program.help();
program.parseAsync().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
