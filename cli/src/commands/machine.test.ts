import * as localMode from "@mycadet/local-mode";
import { resolveLockfilePath } from "@mycadet/local-mode";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeEntry } from "../__tests__/helpers/lockfile-entry.js";

import { machine } from "./machine.js";

const testDir = mkdtempSync(join(tmpdir(), "cli-machine-command-test-"));
const originalArgv = [...process.argv];
const originalConfigHome = process.env.XDG_CONFIG_HOME;

let logs: string[];
let logSpy: ReturnType<typeof spyOn>;
let planSpy: ReturnType<typeof spyOn> | undefined;

beforeEach(() => {
  process.env.XDG_CONFIG_HOME = testDir;
  mkdirSync(join(testDir, "cadet"), { recursive: true });
  writeFileSync(
    resolveLockfilePath(),
    JSON.stringify({ assistants: [] }) + "\n",
  );
  makeEntry({ assistantId: "boxed", cloud: "docker" });
  logs = [];
  logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  process.argv = [...originalArgv];
  logSpy.mockRestore();
  planSpy?.mockRestore();
  planSpy = undefined;
  rmSync(join(testDir, "cadet"), { recursive: true, force: true });
});

afterAll(() => {
  rmSync(testDir, { recursive: true, force: true });
  if (originalConfigHome !== undefined) {
    process.env.XDG_CONFIG_HOME = originalConfigHome;
  } else {
    delete process.env.XDG_CONFIG_HOME;
  }
});

function stubPlan(note: string | undefined): void {
  planSpy = spyOn(localMode, "planMachine").mockResolvedValue({
    ok: true,
    cloud: "docker",
    stored: { max: 1024 ** 3 },
    applied: {},
    changes: [{ field: "memory.max", from: undefined, to: 1024 ** 3 }],
    requiresRecreate: true,
    ...(note ? { note } : {}),
  });
}

async function plan(): Promise<string[]> {
  process.argv = ["bun", "cadet", "machine", "plan", "boxed"];
  await machine();
  return logs;
}

describe("machine plan", () => {
  test("a pending change points at `machine apply` once", async () => {
    stubPlan(
      "apply with `cadet machine apply` — the containers are recreated (sleep, then wake)",
    );
    const output = await plan();
    expect(output.filter((line) => line.includes("machine apply"))).toEqual([
      "  apply with `cadet machine apply` — the containers are recreated (sleep, then wake)",
    ]);
  });

  test("a pending change with no note still points at `machine apply`", async () => {
    stubPlan(undefined);
    const output = await plan();
    expect(output.filter((line) => line.includes("machine apply"))).toEqual([
      "  Recreate required — run `cadet machine apply`.",
    ]);
  });
});
