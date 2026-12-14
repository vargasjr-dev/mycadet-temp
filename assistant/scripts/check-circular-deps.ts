#!/usr/bin/env bun
/**
 * Detect circular dependencies in the assistant package using madge.
 *
 * Usage:
 *   bun run scripts/check-circular-deps.ts            # human output
 *   bun run scripts/check-circular-deps.ts -- --json  # machine-readable output
 *   bun run scripts/check-circular-deps.ts -- --max-cycles N
 *
 * Also runs as the circular-deps step of `bun run lint` (scripts/lint.ts).
 *
 * `--max-cycles N` is a countdown, not a license: the daemon's import graph
 * carries a long-standing cycle backlog, and the lint script holds the pin
 * so each PR is expected to chip away at it — never to raise it. The count
 * lives only there, enforced, not here in prose.
 */

import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const assistantRoot = resolve(import.meta.dirname, "..");
const tsConfig = resolve(assistantRoot, "tsconfig.json");

const args = process.argv.slice(2);
const jsonMode = args.includes("--json");
const maxCycles = args.includes("--max-cycles")
  ? Number(args[args.indexOf("--max-cycles") + 1])
  : 0;

// Madge always answers in JSON here — the human view is rendered below, and
// the count has to be readable in both modes for the pin to work.
const madgeArgs = [
  "madge",
  "--circular",
  "--extensions",
  "ts,tsx",
  "--ts-config",
  tsConfig,
  "--json",
  resolve(assistantRoot, "src"),
];

/** Madge's JSON cycle list, or null when its output isn't one. */
function parseCycles(output: string): string[][] | null {
  try {
    const parsed = JSON.parse(output);
    return Array.isArray(parsed) &&
      parsed.every(
        (chain) =>
          Array.isArray(chain) &&
          chain.length > 0 &&
          chain.every((item) => typeof item === "string"),
      )
      ? parsed
      : null;
  } catch {
    return null;
  }
}

const report = (count: number): string =>
  count === 0
    ? "✓ No circular dependencies detected"
    : `✓ ${count} circular dependency chain(s) (pinned max ${maxCycles} — chip away, don't raise)`;

const fail = (cycles: string[][]): never => {
  if (jsonMode) {
    console.log(JSON.stringify(cycles, null, 2));
  } else {
    for (const [index, chain] of cycles.entries()) {
      console.log(`${index + 1}) ${chain.join(" > ")}`);
    }
  }
  console.error(`\n✗ Found ${cycles.length} circular dependency chain(s)`);
  process.exit(1);
};

// Madge calls process.exit immediately after printing its report. Write
// directly to a file so large JSON reports cannot be lost in a pipe.
function runMadge() {
  const dir = mkdtempSync(resolve(tmpdir(), "cadet-madge-"));
  const file = resolve(dir, "cycles.json");
  try {
    const fd = openSync(file, "w");
    try {
      const result = spawnSync("bunx", madgeArgs, {
        cwd: assistantRoot,
        stdio: ["ignore", fd, "inherit"],
      });
      if (result.error) {
        throw result.error;
      }
      return { status: result.status, output: readFileSync(file, "utf8") };
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Madge exits 1 when it finds cycles.
const { status, output } = runMadge();
const cycles = parseCycles(output);
if (
  cycles === null ||
  (status !== 0 && status !== 1) ||
  (status === 1 && cycles.length === 0)
) {
  console.error(
    `Madge failed (exit ${status}). Expected a JSON cycle list.`,
    output,
  );
  process.exit(status || 1);
}

if (cycles.length > maxCycles) {
  fail(cycles);
}
console.log(report(cycles.length));
process.exit(0);
