#!/usr/bin/env bun
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Command, InvalidArgumentError, Option } from "commander";

import { compare } from "./comparison.js";
import { profiles } from "./profile.js";
import { loadScenarios } from "./scenarios.js";
import { bare } from "./worlds/bare.js";
import { firecracker } from "./worlds/firecracker.js";
import { baseten } from "./worlds/baseten.js";

const worlds = [bare, firecracker, baseten];

const program = new Command()
  .name("evals")
  .description("Run Cadet evaluations");

program
  .command("run")
  .description("Run all registered scenarios")
  .addOption(
    new Option("--world <world>", "Where to run each trial")
      .choices(worlds.map((w) => w.name))
      .default(bare.name),
  )
  .addOption(
    new Option("--profile <ids...>", "Profiles to compare")
      .choices(profiles.map((p) => p.id))
      .default([profiles[0].id]),
  )
  .option(
    "--trials <count>",
    "Fresh trials per scenario and profile",
    (value) => {
      if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
        throw new InvalidArgumentError("Expected a positive integer");
      return Number(value);
    },
    1,
  )
  .action(
    async (options: { world: string; profile: string[]; trials: number }) => {
      if (new Set(options.profile).size !== options.profile.length)
        throw new Error("Duplicate profile. Use --trials to repeat a profile.");
      const selected = options.profile.map(
        (id) => profiles.find((p) => p.id === id)!,
      );
      const world = worlds.find((w) => w.name === options.world)!;
      const scenarios = await loadScenarios(
        resolve(import.meta.dir, "../benchmarks/personal-intelligence"),
      );
      if (!scenarios.length) {
        console.log("No scenarios registered. 0 trials run.");
        return;
      }
      const directory = resolve(
        import.meta.dir,
        "../runs",
        crypto.randomUUID(),
      );
      await mkdir(directory, { recursive: true, mode: 0o700 });
      console.log(`Trial records: ${directory}`);
      const summary = await compare(
        scenarios,
        selected,
        world,
        options.trials,
        directory,
      );
      const baseline = summary.profiles[0];
      for (const profile of summary.profiles) {
        const score = profile.invalid
          ? `incomplete (${profile.invalid} invalid)`
          : profile.score === null
            ? "ungraded"
            : `${Number(profile.score.toFixed(2))}/100`;
        let comparison = "";
        if (
          profile !== baseline &&
          baseline.score !== null &&
          profile.score !== null
        ) {
          const difference = Number(
            (profile.score - baseline.score).toFixed(2),
          );
          comparison = `  (${difference > 0 ? "+" : ""}${difference} points vs ${baseline.id})`;
        }
        console.log(`${profile.id}  ${score}${comparison}`);
        if (profile.invalid) process.exitCode = 1;
      }
    },
  );

if (process.argv.length === 2) program.help();
program.parseAsync().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
