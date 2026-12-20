import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";

import { pino } from "pino";

import { LogFileConfigSchema } from "../config/schemas/logging.js";
import {
  getLogger,
  initLogger,
  LOG_FILE_PATTERN,
  setRootLoggerForTests,
} from "./logger.js";

const LOG_FILE_WAIT_MS = 2_000;

function hasDailyLogFile(dir: string): boolean {
  return readdirSync(dir).some((f) => LOG_FILE_PATTERN.test(f));
}

async function waitForDailyLogFile(dir: string): Promise<void> {
  const deadline = Date.now() + LOG_FILE_WAIT_MS;
  while (Date.now() < deadline) {
    if (hasDailyLogFile(dir)) {
      return;
    }
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for a daily log file in ${dir}`);
}

const dirA = mkdtempSync(join(tmpdir(), "logger-rebind-A-"));
const dirB = mkdtempSync(join(tmpdir(), "logger-rebind-B-"));

afterAll(() => {
  // Detach the module-level rootLogger from the temp dirs we're about to
  // delete. Without this, a later flush (or the test runner's shutdown)
  // could try to write into a removed directory.
  initLogger(LogFileConfigSchema.parse({}));
  rmSync(dirA, { recursive: true, force: true });
  rmSync(dirB, { recursive: true, force: true });
});

describe("getLogger() proxy rebind", () => {
  test("restores the previous sink for an existing logger after capture", () => {
    const log = getLogger("capture-test");
    const outer: string[] = [];
    const inner: string[] = [];
    const sink = (lines: string[]) =>
      pino(
        { base: null },
        {
          write(line: string) {
            lines.push(line);
          },
        },
      );
    const restore = setRootLoggerForTests(sink(outer));
    try {
      const stopCapture = setRootLoggerForTests(sink(inner));
      try {
        log.child({ id: 1 }).info("during capture");
      } finally {
        stopCapture();
      }
      log.info("after capture");
      expect(inner).toHaveLength(1);
      expect(inner[0]).toContain("during capture");
      expect(outer).toHaveLength(1);
      expect(outer[0]).toContain("after capture");
    } finally {
      restore();
    }
  });
  test("a proxy created BEFORE initLogger() still routes to the post-init root", async () => {
    const log = getLogger("early-binding");

    initLogger(LogFileConfigSchema.parse({ dir: dirA }));

    log.info("first: should land in dirA");

    await waitForDailyLogFile(dirA);
  });

  test("subsequent log calls follow rootLogger swaps from initLogger()", async () => {
    initLogger(LogFileConfigSchema.parse({ dir: dirA }));
    const log = getLogger("rebind-target");
    log.info("warm-up against dirA so the child is cached");
    await waitForDailyLogFile(dirA);

    initLogger(LogFileConfigSchema.parse({ dir: dirB }));
    log.info("post-swap: should land in dirB if the proxy rebound");

    await waitForDailyLogFile(dirB);
  });
});

// Use a fresh process so the first logger access exercises the production path.
function exerciseLogger(workspace: string): void {
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `
      import { pino } from "pino";
import { LogFileConfigSchema } from "../config/schemas/logging.js";
import { getLogger, applyModuleLogLevels } from ${JSON.stringify(join(import.meta.dir, "logger.ts"))};
      const log = getLogger("db-init");
      log.info("hidden-at-boot");
      getLogger("startup").info("visible-at-boot");
      applyModuleLogLevels({});
      log.info("visible-after-reload");
    `,
    ],
    {
      env: {
        ...process.env,
        BUN_TEST: "0",
        NODE_ENV: "production",
        CADET_WORKSPACE_DIR: workspace,
      },
      encoding: "utf8",
    },
  );
  expect(result.status, result.stderr).toBe(0);
}

test("first use applies the workspace destination and levels together", () => {
  const workspace = mkdtempSync(join(tmpdir(), "logger-workspace-"));
  const dir = join(workspace, "custom");
  try {
    writeFileSync(
      join(workspace, "config.json"),
      JSON.stringify({ logFile: { dir, levels: { "db-init": "silent" } } }),
    );
    exerciseLogger(workspace);
    const file = readdirSync(dir).find((name) => LOG_FILE_PATTERN.test(name));
    expect(file).toBeDefined();
    const output = readFileSync(join(dir, file!), "utf8");
    expect(output).not.toContain("hidden-at-boot");
    expect(output).toContain("visible-at-boot");
    expect(output).toContain("visible-after-reload");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("malformed config still allows startup logging without rewriting config", () => {
  const workspace = mkdtempSync(join(tmpdir(), "logger-workspace-"));
  try {
    const path = join(workspace, "config.json");
    writeFileSync(path, "{");
    exerciseLogger(workspace);
    expect(hasDailyLogFile(join(workspace, "data", "logs"))).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("{");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
