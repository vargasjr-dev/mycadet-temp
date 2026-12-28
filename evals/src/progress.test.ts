import { expect, test } from "bun:test";
import { diagnostic, trialProgress } from "./progress.js";

test("progress finishes each stage and marks the failing stage", () => {
  const output: string[] = [];
  const progress = trialProgress((line: string) => output.push(line));
  progress.start("Hatching Cadet");
  progress.start("Sending Guardian message");
  progress.finish(false);
  expect(output[1]).toMatch(/✓ Hatching Cadet \(\d+\.\ds\)/);
  expect(output[3]).toContain("✗ Sending Guardian message");
});

test("diagnostic tails keep the cause and redact credentials", () => {
  const message = diagnostic(
    ".".repeat(3000) + " Bearer secret\nno space left on device",
  );
  expect(message.length).toBeLessThanOrEqual(2048);
  expect(message).not.toContain("secret");
  expect(message).toContain("no space left on device");
});
