import { Command } from "commander";

import { registerCloudCommand } from "../index.js";

export async function buildCloudProgram(): Promise<Command> {
  const program = new Command();
  program.exitOverride();
  registerCloudCommand(program);
  return program;
}

/** Capture everything written to stdout while fn runs. */
export function captureStdout(fn: () => Promise<void>): Promise<string[]> {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: unknown) => {
    chunks.push(typeof chunk === "string" ? chunk : String(chunk));
    return true;
  };
  return fn()
    .then(() => chunks)
    .finally(() => {
      process.stdout.write = origWrite;
    });
}

/** Run 'assistant cloud <args>' against a fresh program, capturing stdout. */
export async function runCloud(args: string[]): Promise<string[]> {
  const { out, thrown } = await runCloudCaught(args);
  if (thrown !== undefined) {
    throw thrown;
  }
  return out;
}

/**
 * Like {@link runCloud}, but capture whatever the parse throws instead of
 * propagating it (a process exit, Commander's exitOverride
 * on --help), so tests can assert on both the output and the thrown value.
 */
export async function runCloudCaught(
  args: string[],
): Promise<{ out: string[]; thrown: unknown }> {
  let thrown: unknown;
  const out = await captureStdout(async () => {
    const program = await buildCloudProgram();
    try {
      await program.parseAsync(["node", "assistant", "cloud", ...args]);
    } catch (err) {
      thrown = err;
    }
  });
  return { out, thrown };
}
