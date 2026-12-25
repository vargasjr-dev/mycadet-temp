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

test("world selection defaults to bare and rejects unknown worlds", () => {
  const help = evals("run", "--help");
  expect(help.stdout).toContain("--world");
  expect(help.stdout).toContain('default: "bare"');
  for (const world of ["bare", "firecracker", "baseten"]) {
    expect(evals("run", "--world", world, "--help").status).toBe(0);
  }
  expect(evals("run", "--world", "other").status).toBe(1);
});
