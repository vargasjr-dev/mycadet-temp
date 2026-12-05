/**
 * The docker hatch integration suite.
 *
 * Hatches a real instance from three supplied image refs and exercises it
 * solely through `cadet-test` cli commands — the same public surface a user
 * drives — never through docker or implementation details. A bug that only
 * exists when the product runs (a fresh volume meeting a non-root process
 * at container start) has exactly one witness: the hatched instance.
 *
 * Image refs come from the environment (`CADET_ASSISTANT_IMAGE`,
 * `CADET_GATEWAY_IMAGE`, `CADET_CREDENTIAL_EXECUTOR_IMAGE`) — the release
 * pipeline passes digest refs of the images it just pushed; PR QA passes
 * locally built tags. Missing refs fail the suite: a release must never
 * pass because its detector was unconfigured.
 *
 * Every invocation streams its full stdout/stderr into a dedicated log
 * dir under the runner's tmp (`cadet-qa-logs-*`); the CI workflows gather
 * that dir and upload it as the debugging artifact when the run ends.
 */

import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const IMAGE_ENV_KEYS = [
  "CADET_ASSISTANT_IMAGE",
  "CADET_GATEWAY_IMAGE",
  "CADET_CREDENTIAL_EXECUTOR_IMAGE",
] as const;

const missingImageEnv = IMAGE_ENV_KEYS.filter(
  (key) => !process.env[key]?.trim(),
);
if (missingImageEnv.length > 0) {
  throw new Error(
    `docker hatch: image env missing (${missingImageEnv.join(", ")}) — ` +
      `the suite hatches the real images, so the runner must supply them`,
  );
}

/**
 * Spawn cadet-test with this suite's sandboxed state root.
 *
 * stdout and stderr stream straight into files in this run's dedicated
 * log directory (NOT the state root — afterAll wipes that). The log dir
 * survives the suite on purpose: the CI workflows upload it as the
 * debugging artifact when the run ends. Error messages stay one line and
 * point there instead of inlining output.
 */
let invocationSeq = 0;
function runCadetCli(args: string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
  logBase: string;
} {
  invocationSeq += 1;
  const logBase = join(
    logDir,
    `${String(invocationSeq).padStart(2, "0")}-${args[0] ?? "cadet"}`,
  );
  const stdoutFd = openSync(`${logBase}.stdout.log`, "w");
  const stderrFd = openSync(`${logBase}.stderr.log`, "w");
  try {
    const r = spawnSync(
      process.execPath,
      [join(import.meta.dir, "cadet-test.ts"), ...args],
      {
        encoding: "utf8",
        env: { ...process.env, CADET_TEST_STATE_ROOT: stateRoot },
        stdio: ["ignore", stdoutFd, stderrFd],
        // The hatch's own ready budget is 10 minutes; the outer kill must
        // leave room for its failure dump (container state + log tails) to
        // reach the log files.
        timeout: 15 * 60_000,
      },
    );
    if (r.error) {
      appendFileSync(
        `${logBase}.stderr.log`,
        `\n[spawn error: ${r.error.message}]\n`,
      );
    }
    return {
      status: r.status,
      stdout: readFileSync(`${logBase}.stdout.log`, "utf8"),
      stderr: readFileSync(`${logBase}.stderr.log`, "utf8"),
      logBase,
    };
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }
}

const stateRoot = mkdtempSync(join(tmpdir(), "cadet-qa-state-"));
// Deliberately a separate dir from stateRoot and deliberately not cleaned
// up: the workflow's artifact step gathers it after the suite exits.
const logDir = mkdtempSync(join(tmpdir(), "cadet-qa-logs-"));
const instance = `qa-${randomUUID().slice(0, 8)}`;

describe("docker hatch", () => {
  beforeAll(async () => {
    const r = runCadetCli(["hatch", "--remote", "docker", "--name", instance]);
    if (r.status !== 0) {
      throw new Error(
        `cadet-test hatch --remote docker failed (exit ${r.status}) — full logs in ${logDir}`,
      );
    }
  }, 15 * 60_000);

  afterAll(() => {
    if (stateRoot) {
      runCadetCli(["retire", instance, "--yes"]);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 3 * 60_000);

  test("assistant credentials list serves over the CES socket", () => {
    const r = runCadetCli([
      "exec",
      instance,
      "--timeout",
      "60",
      "--",
      "assistant",
      "credentials",
      "list",
      "--json",
    ]);
    if (r.status !== 0) {
      throw new Error(
        `cadet-test exec assistant credentials list failed (exit ${r.status}) — full logs in ${logDir}`,
      );
    }

    // The one-shot CLI logs its INFO lines to stdout around the JSON
    // payload (CES discovery, handshake, teardown) — the payload is the
    // last brace-opening line.
    const jsonLine = r.stdout
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .pop();
    let parsed: { ok: boolean; credentials: unknown[] };
    try {
      parsed = JSON.parse(jsonLine ?? "") as {
        ok: boolean;
        credentials: unknown[];
      };
    } catch {
      throw new Error(
        `assistant credentials list --json did not print a JSON line — full logs in ${logDir}`,
      );
    }
    expect(parsed.ok).toBe(true);
    expect(Array.isArray(parsed.credentials)).toBe(true);
  }, 120_000);
});
