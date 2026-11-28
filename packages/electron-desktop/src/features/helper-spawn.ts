import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { getMacHelperAppPath } from "../native-helper-client";

/**
 * How long a one-shot helper run has to write its answer. A fresh launch
 * costs a few hundred milliseconds; the AX walks cost seconds. A deadline
 * only catches a helper that never writes — a hung launch, not a slow
 * answer.
 */
const OUTPUT_DEADLINE_MS = 10_000;

/** Launches the helper app so its one-shot work (or its prompt) takes. */
export const openHelperApp = async (helperArgs: string[]): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    const args = ["-n", getMacHelperAppPath(), "--args", ...helperArgs];
    const child = spawn("open", args, { stdio: "ignore" });
    let settled = false;

    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    child.once("error", settle);
    child.once("exit", (code) => {
      if (code === 0) {
        settle();
      } else {
        settle(new Error(`open exited with code ${code ?? "unknown"}`));
      }
    });
  });
};

/** Polls for the JSON file a one-shot helper run was asked to write. */
export const readHelperJsonFile = async (
  outputPath: string,
  deadlineMs = OUTPUT_DEADLINE_MS,
): Promise<unknown> => {
  const deadline = Date.now() + deadlineMs;
  let lastError: unknown = null;

  while (Date.now() < deadline) {
    try {
      return JSON.parse(await readFile(outputPath, "utf8"));
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("mac helper one-shot output did not appear");
};

/**
 * One fresh helper launch: args in, the JSON file it was pointed at out.
 * A fresh launch re-reads its TCC status and carries the helper's own
 * bundle identity — no resident client, no shared circuit. `open` detaches
 * with stdio lost, so the output file is the only road back, and a
 * operation that failed writes `{"error": ...}` rather than nothing: a
 * caller that cares about the reason gets it as the rejection.
 */
export const spawnHelperForJson = async (
  helperArgs: string[],
  deadlineMs?: number,
): Promise<unknown> => {
  const tempDir = await mkdtemp(
    path.join(tmpdir(), "cadet-mac-helper-oneshot-"),
  );
  const outputPath = path.join(tempDir, "result.json");

  try {
    await openHelperApp([...helperArgs, "--status-output", outputPath]);
    const payload = await readHelperJsonFile(outputPath, deadlineMs);
    if (typeof payload === "object" && payload !== null && "error" in payload) {
      throw new Error(String(payload.error));
    }
    return payload;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
};
