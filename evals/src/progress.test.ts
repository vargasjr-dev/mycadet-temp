import { expect, test } from "bun:test";
import { diagnostic } from "./progress.js";

test("diagnostic tails keep the cause and redact credentials", () => {
  const message = diagnostic(
    ".".repeat(3000) + " Bearer secret\nno space left on device",
  );
  expect(message.length).toBeLessThanOrEqual(2048);
  expect(message).not.toContain("secret");
  expect(message).toContain("no space left on device");
});
