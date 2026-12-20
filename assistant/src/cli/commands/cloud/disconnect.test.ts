import { beforeEach, describe, expect, test } from "bun:test";

import { Command } from "commander";

import { useCliRequests } from "../../../__tests__/requests-mock.js";
import { applyCommandHelp } from "../../lib/cli-command-help.js";
import { registerCloudDisconnectCommand } from "./disconnect.js";
import { cloudHelp } from "./index.help.js";

const ipc = useCliRequests();

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  applyCommandHelp(program, cloudHelp);
  registerCloudDisconnectCommand(program);
  return program;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("assistant cloud disconnect", () => {
  beforeEach(() => {
    ipc.on("cloud_disconnect", {
      ok: true,
      result: {
        disconnected: true,
        previousBaseUrl: "https://cloud.mycadet.ai",
      },
    });
    process.exitCode = 0;
  });

  test("calls cloud_disconnect and reports success", async () => {
    const program = buildProgram();
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : String(chunk));
      return true;
    };

    try {
      await program.parseAsync(["node", "assistant", "disconnect", "--json"]);
    } finally {
      process.stdout.write = origWrite;
    }

    expect(ipc.callCount()).toBe(1);
    expect(ipc.calls()[0].method).toBe("cloud_disconnect");

    const parsed = JSON.parse(stdoutChunks.join(""));
    expect(parsed.ok).toBe(true);
    expect(parsed.disconnected).toBe(true);
    expect(parsed.previousBaseUrl).toBe("https://cloud.mycadet.ai");
  });

  test("rejects with error when running on a cloud-hosted assistant", async () => {
    ipc.on("cloud_disconnect", {
      ok: false,
      error: "Cannot disconnect from the cloud on a cloud-hosted assistant.",
      statusCode: 422,
    });

    const program = buildProgram();
    await expect(
      program.parseAsync(["node", "assistant", "disconnect", "--json"]),
    ).rejects.toThrow("process.exit(2)");
  });

  test("rejects when not connected", async () => {
    ipc.on("cloud_disconnect", {
      ok: false,
      error:
        "Not connected to a cloud. Nothing to disconnect.\n\nRun 'assistant cloud status' to check connection state.",
      statusCode: 422,
    });

    const program = buildProgram();
    await expect(
      program.parseAsync(["node", "assistant", "disconnect", "--json"]),
    ).rejects.toThrow("process.exit(2)");
  });
});
