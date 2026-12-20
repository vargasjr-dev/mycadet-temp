import { beforeEach, describe, expect, test } from "bun:test";

import { Command } from "commander";

import { useCliRequests } from "../../../__tests__/requests-mock.js";
import { applyCommandHelp } from "../../lib/cli-command-help.js";
import { registerCloudConnectCommand } from "./connect.js";
import { cloudHelp } from "./index.help.js";

const ipc = useCliRequests();

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  applyCommandHelp(program, cloudHelp);
  registerCloudConnectCommand(program);
  return program;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("assistant cloud connect", () => {
  beforeEach(() => {
    ipc.on("cloud_connect", { ok: true, result: { showPlatformLogin: true } });
    process.exitCode = 0;
  });

  test("calls cloud_connect and reports login UI triggered", async () => {
    const program = buildProgram();
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : String(chunk));
      return true;
    };

    try {
      await program.parseAsync(["node", "assistant", "connect", "--json"]);
    } finally {
      process.stdout.write = origWrite;
    }

    expect(ipc.callCount()).toBe(1);
    expect(ipc.calls()[0].method).toBe("cloud_connect");

    const parsed = JSON.parse(stdoutChunks.join(""));
    expect(parsed.ok).toBe(true);
    expect(parsed.showPlatformLogin).toBe(true);
  });

  // A stored key the cloud rejects is a recovery, not a first setup: the
  // outcome has to reach the caller in the response, since the daemon's login
  // signal has no shipped consumer.
  test("a rejected stored credential is reported as such", async () => {
    ipc.on("cloud_connect", {
      ok: true,
      result: { showPlatformLogin: true, credentialRejected: true },
    });

    const program = buildProgram();
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : String(chunk));
      return true;
    };

    try {
      await program.parseAsync(["node", "assistant", "connect", "--json"]);
    } finally {
      process.stdout.write = origWrite;
    }

    const parsed = JSON.parse(stdoutChunks.join(""));
    expect(parsed.ok).toBe(true);
    expect(parsed.credentialRejected).toBe(true);
    expect(parsed.alreadyConnected).toBeUndefined();
  });

  test("already connected returns success with existing base URL", async () => {
    ipc.on("cloud_connect", {
      ok: true,
      result: {
        alreadyConnected: true,
        baseUrl: "https://cloud.mycadet.ai",
      },
    });

    const program = buildProgram();
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : String(chunk));
      return true;
    };

    try {
      await program.parseAsync(["node", "assistant", "connect", "--json"]);
    } finally {
      process.stdout.write = origWrite;
    }

    const parsed = JSON.parse(stdoutChunks.join(""));
    expect(parsed.ok).toBe(true);
    expect(parsed.alreadyConnected).toBe(true);
    expect(parsed.baseUrl).toBe("https://cloud.mycadet.ai");
  });

  test("exits with the mapped code on error", async () => {
    ipc.on("cloud_connect", {
      ok: false,
      error: "Could not connect to the assistant",
      statusCode: undefined,
    });
    const program = buildProgram();
    await expect(
      program.parseAsync(["node", "assistant", "connect", "--json"]),
    ).rejects.toThrow("process.exit(10)");
  });
});
