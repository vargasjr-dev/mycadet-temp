import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "evals-cli-test-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function smoke(fail = "", ...args: string[]) {
  // Exercise the executable boundary without Docker or a real Cadet installation.
  const log = join(root, "calls");
  writeFileSync(
    join(root, "cadet"),
    `#!/usr/bin/env bun
import { appendFileSync, mkdirSync } from "node:fs";
const args = process.argv.slice(2);
const { CADET_ENVIRONMENT, XDG_CONFIG_HOME, XDG_DATA_HOME, ANTHROPIC_API_KEY } = process.env;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  args, environment: CADET_ENVIRONMENT, config: XDG_CONFIG_HOME, data: XDG_DATA_HOME, key: ANTHROPIC_API_KEY
}) + "\\n");
const failure = ${JSON.stringify(fail)};
if (args[0] === "hatch" && failure === "partial") {
  mkdirSync(XDG_CONFIG_HOME);
  process.exit(9);
}
if (args[0] === "exec" && failure === "interrupt") {
  process.kill(process.ppid, "SIGINT");
  await Bun.sleep(80);
}
if (args[0] === failure) process.exit(9);
`,
    { mode: 0o755 },
  );
  const result = spawnSync(
    process.execPath,
    [join(import.meta.dir, "cli.ts"), "smoke", ...args],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: root + delimiter + process.env.PATH,
        ANTHROPIC_API_KEY: "host-only",
      },
    },
  );
  const calls = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  return { ...result, calls };
}

test("hatches, probes and retires one explicitly named assistant in isolated state", () => {
  const { status, calls } = smoke();
  expect(status).toBe(0);
  const name = calls[0].args[4];
  expect(name).toStartWith("eval-");
  expect(calls.map((c) => c.args)).toEqual([
    ["hatch", "--remote", "docker", "--name", name],
    ["exec", name, "--", "assistant", "--version"],
    ["retire", name, "--yes"],
  ]);
  const state = dirname(calls[0].config);
  for (const call of calls) {
    expect(call.environment).toBe("test");
    expect(call.config).toBe(join(state, "config"));
    expect(call.data).toBe(join(state, "data"));
    expect(call.key).toBeUndefined();
  }
  expect(existsSync(state)).toBe(false);
});

test("passes a checkout as one absolute argument and cleans up a failed probe", () => {
  const { status, calls, stderr } = smoke("exec", "--source", "some checkout");
  expect(status).toBe(1);
  expect(stderr).toContain("cadet exec failed");
  expect(calls[0].args.slice(-2)).toEqual([
    "--source",
    resolve("some checkout"),
  ]);
  expect(calls.at(-1).args).toEqual(["retire", calls[0].args[4], "--yes"]);
  expect(existsSync(dirname(calls[0].config))).toBe(false);
});

test("a failed hatch never runs the probe", () => {
  const { status, calls } = smoke("hatch");
  expect(status).toBe(1);
  expect(calls.some((c) => c.args[0] === "exec")).toBe(false);
});

test("retirement failure fails the trial and retains recovery state", () => {
  const { status, calls, stderr } = smoke("retire");
  const state = dirname(calls[0].config);
  expect(status).toBe(1);
  expect(stderr).toContain(state);
  expect(existsSync(state)).toBe(true);
  rmSync(state, { recursive: true });
});

test("attempts retirement after a partial hatch", () => {
  const { status, calls } = smoke("partial");
  expect(status).toBe(1);
  expect(calls.map((c) => c.args[0])).toEqual(["hatch", "retire"]);
  expect(existsSync(dirname(calls[0].config))).toBe(false);
});

test("interrupting a probe still retires the assistant", () => {
  const { status, calls } = smoke("interrupt");
  expect(status).toBe(1);
  expect(calls.at(-1).args).toEqual(["retire", calls[0].args[4], "--yes"]);
  expect(existsSync(dirname(calls[0].config))).toBe(false);
});
