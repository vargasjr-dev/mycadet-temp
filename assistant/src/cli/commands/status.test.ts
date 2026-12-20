/**
 * Tests for the `assistant status` CLI command.
 *
 * Validates:
 *   - Successful IPC response shows version, workspace, and runtime health
 *   - Daemon-unreachable (ENOENT/ECONNREFUSED) exits 0 with "Assistant: down/running"
 *   - Non-connection IPC failures (daemon-side error, framing) exit non-zero
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Command } from "commander";

import { useCliRequests } from "../../__tests__/requests-mock.js";
import { getAssistantSocketPath } from "../../ipc/socket-path.js";
import { APP_VERSION as INSTALLED_CLI_VERSION } from "../../version.js";
import { registerStatusCommand } from "./status.js";
const otherVersion = INSTALLED_CLI_VERSION === "1.2.3" ? "1.2.4" : "1.2.3";

async function runStatusCommand(): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number;
}> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  let capturedExitCode = 0;
  let exitCalled = false;

  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  const originalExit = process.exit.bind(process);

  process.stdout.write = (chunk: unknown) => {
    stdoutChunks.push(typeof chunk === "string" ? chunk : String(chunk));
    return true;
  };

  process.stderr.write = (chunk: unknown) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : String(chunk));
    return true;
  };

  // Override process.exit to capture the code instead of terminating
  process.exit = (code?: number) => {
    capturedExitCode = code ?? 0;
    exitCalled = true;
    throw new Error(`process.exit(${code})`);
  };

  process.exitCode = 0;

  try {
    const program = new Command();
    program.exitOverride();
    program.configureOutput({
      writeErr: () => {},
      writeOut: (str: string) => stdoutChunks.push(str),
    });
    registerStatusCommand(program);
    await program.parseAsync(["node", "assistant", "status"]);
  } catch (err) {
    // Swallow process.exit() throws and commander exitOverride errors
    if (err instanceof Error && !err.message.startsWith("process.exit(")) {
      // Commander parse errors; ignore
    }
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    process.exit = originalExit;
  }

  const exitCode = exitCalled ? capturedExitCode : (process.exitCode ?? 0);
  process.exitCode = 0;

  return {
    exitCode,
    stdout: stdoutChunks.join(""),
    stderr: stderrChunks.join(""),
  };
}

describe("status command — daemon unreachable (ENOENT/ECONNREFUSED)", () => {
  let dir: string;
  let previousDir: string | undefined;
  beforeEach(() => {
    previousDir = process.env.ASSISTANT_IPC_SOCKET_DIR;
    dir = mkdtempSync(join(tmpdir(), "cadet-down-"));
    process.env.ASSISTANT_IPC_SOCKET_DIR = dir;
  });
  afterEach(() => {
    if (previousDir === undefined) {
      delete process.env.ASSISTANT_IPC_SOCKET_DIR;
    } else {
      process.env.ASSISTANT_IPC_SOCKET_DIR = previousDir;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  test("exits 0 when daemon is unreachable", async () => {
    const { exitCode } = await runStatusCommand();

    expect(exitCode).toBe(0);
  });

  test('prints "Assistant: down" when socket file does not exist', async () => {
    const { stdout } = await runStatusCommand();

    expect(stdout).toContain("Assistant: down");
  });

  test('prints "Assistant: running" when socket file exists but connection refused', async () => {
    writeFileSync(getAssistantSocketPath(), "");

    const { stdout } = await runStatusCommand();

    expect(stdout).toContain("Assistant: running");
  });

  test("prints the installed CLI version but no runtime health when unreachable", async () => {
    const { stdout, stderr } = await runStatusCommand();

    expect(stdout).toContain(`CLI Version: ${INSTALLED_CLI_VERSION}`);
    expect(stdout + stderr).not.toContain("Memory");
  });
});

describe("status with a daemon socket", () => {
  const ipc = useCliRequests();
  describe("status command — non-connection IPC failures", () => {
    test("exits non-zero when daemon returns an internal error", async () => {
      ipc.on("health", {
        ok: false,
        error: "Internal server error",
        statusCode: 500,
      });

      const { exitCode } = await runStatusCommand();

      expect(exitCode).toBe(1);
    });

    test("exits non-zero when connection closes before response", async () => {
      ipc.on("health", {
        ok: false,
        error: "Connection closed before response",
      });

      const { exitCode } = await runStatusCommand();

      expect(exitCode).toBe(1);
    });

    test("prints the error message to stderr for non-connection failures", async () => {
      ipc.on("health", {
        ok: false,
        error: "Internal server error",
        statusCode: 500,
      });

      const { stderr } = await runStatusCommand();

      expect(stderr).toContain("Internal server error");
    });

    test("exits non-zero and prints message for empty health response", async () => {
      ipc.on("health", { ok: true, result: undefined });

      const { exitCode, stderr } = await runStatusCommand();

      expect(exitCode).toBe(1);
      expect(stderr).toContain("empty response");
    });
  });

  describe("status command — daemon up", () => {
    test("shows version and memory when IPC succeeds", async () => {
      ipc.on("health", {
        ok: true,
        result: {
          version: otherVersion,
          memory: { currentMb: 100, maxMb: 500 },
          disk: null,
        },
      });

      const { stdout, stderr } = await runStatusCommand();
      const combined = stdout + stderr;

      expect(combined).toContain("Assistant Version");
      expect(combined).toContain(otherVersion);
      expect(combined).toContain("100");
      expect(combined).toContain("500");
    });

    test("flags the runtime as stale when it differs from the installed CLI", async () => {
      ipc.on("health", {
        ok: true,
        result: {
          version: otherVersion,
          memory: { currentMb: 100, maxMb: 500 },
          disk: null,
        },
      });

      const { stdout } = await runStatusCommand();

      expect(stdout).toContain(
        `${otherVersion} (stale — restart to run ${INSTALLED_CLI_VERSION})`,
      );
    });

    test("shows a bare version with no stale note when versions match", async () => {
      ipc.on("health", {
        ok: true,
        result: {
          version: INSTALLED_CLI_VERSION,
          memory: { currentMb: 100, maxMb: 500 },
          disk: null,
        },
      });

      const { stdout } = await runStatusCommand();

      expect(stdout).toContain(`Assistant Version  ${INSTALLED_CLI_VERSION}`);
      expect(stdout).not.toContain("stale");
    });
  });
});
