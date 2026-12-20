/**
 * Tests for `assistant inference models list` CLI arg parsing / IPC wiring.
 */

import { beforeEach, describe, expect, test } from "bun:test";

import { Command } from "commander";

import { useCliRequests } from "../../__tests__/requests-mock.js";

const ipc = useCliRequests();

let mockIpcResult: { ok: boolean; result?: unknown; error?: string } = {
  ok: true,
  result: { models: [] },
};

const { attachModelsSubcommand } = await import("./inference-models.js");
const { applyCommandHelp } = await import("../lib/cli-command-help.js");
const { inferenceHelp } = await import("./inference.help.js");

beforeEach(() => {
  ipc.on("inference_models_list", () => mockIpcResult);
  mockIpcResult = { ok: true, result: { models: [] } };
  process.exitCode = 0;
});

async function run(args: string[]): Promise<string> {
  const originalWrite = process.stdout.write.bind(process.stdout);
  const chunks: string[] = [];
  process.stdout.write = (chunk: unknown) => {
    chunks.push(typeof chunk === "string" ? chunk : String(chunk));
    return true;
  };
  try {
    const program = new Command();
    program.exitOverride();
    const inference = program.command("inference");
    applyCommandHelp(inference, inferenceHelp);
    attachModelsSubcommand(inference);
    await program.parseAsync(["node", "assistant", "inference", ...args]);
  } catch {
    // swallow commander exits
  } finally {
    process.stdout.write = originalWrite;
  }
  return chunks.join("");
}

describe("models list", () => {
  test("no filter → empty queryParams", async () => {
    await run(["models", "list"]);
    expect(ipc.lastCall()?.method).toBe("inference_models_list");
    expect(ipc.lastCall()?.params).toEqual({ queryParams: {} });
  });

  test("--provider forwards the filter", async () => {
    await run(["models", "list", "--provider", "anthropic"]);
    expect(ipc.lastCall()?.params).toEqual({
      queryParams: { provider: "anthropic" },
    });
  });

  test("bare `models` runs list", async () => {
    await run(["models"]);
    expect(ipc.lastCall()?.method).toBe("inference_models_list");
    expect(ipc.lastCall()?.params).toEqual({ queryParams: {} });
  });

  test("bare `models --provider` runs list with the filter", async () => {
    await run(["models", "--provider", "gemini"]);
    expect(ipc.lastCall()?.method).toBe("inference_models_list");
    expect(ipc.lastCall()?.params).toEqual({
      queryParams: { provider: "gemini" },
    });
  });

  test("--json emits structured output", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        models: [
          { provider: "anthropic", id: "claude-opus-4-8", displayName: "X" },
        ],
      },
    };
    const out = await run(["models", "list", "--json"]);
    const parsed = JSON.parse(out.trim());
    expect(parsed.ok).toBe(true);
    expect(parsed.models[0].id).toBe("claude-opus-4-8");
  });
});
