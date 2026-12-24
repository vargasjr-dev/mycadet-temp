#!/usr/bin/env bun
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { runTrial } from "./trial.js";

const usage = `Usage: evals smoke [--source <checkout>]

Hatch a disposable Docker assistant, check its CLI version and retire it.
By default Cadet resolves the images. Use --source to build from a checkout.`;

async function main() {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      source: { type: "string" },
    },
  });
  if (values.help || process.argv.length === 2) {
    console.log(usage);
    return;
  }
  if (
    positionals.length !== 1 ||
    positionals[0] !== "smoke" ||
    values.source === ""
  ) {
    throw new Error(usage);
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    await runTrial((cadet) => cadet.exec("assistant", "--version"), {
      source: values.source && resolve(values.source),
      signal: controller.signal,
    });
    console.log("Cadet lifecycle smoke check passed.");
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
