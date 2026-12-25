import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "bun:test";

function evals(...args: string[]) {
  return spawnSync(
    process.execPath,
    [join(import.meta.dir, "cli.ts"), ...args],
    {
      encoding: "utf8",
      env: { PATH: "" },
    },
  );
}

test("run exits successfully without Cadet or Docker when there are no scenarios", () => {
  const result = evals("run");
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe("No scenarios registered. 0 trials run.");
  expect(result.stderr).toBe("");
});

test("invoking evals without a verb shows help", () => {
  const result = evals();
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("run");
});

test("unsupported verbs and options fail", () => {
  expect(evals("unknown").status).toBe(1);
  expect(evals("run", "--source", ".").status).toBe(1);
  expect(evals("run", "extra").status).toBe(1);
});
