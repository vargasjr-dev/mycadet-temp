import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, test } from "bun:test";

import { useTestEnv } from "../../__tests__/helpers/test-env.js";
import { checkBrowserRuntime } from "./runtime-check.js";
useTestEnv("PLAYWRIGHT_BROWSERS_PATH");
let path: string;
beforeAll(async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(
    process.env.CADET_WORKSPACE_DIR!,
    "playwright-test",
  );
  const { chromium } = await import("playwright");
  path = chromium.executablePath();
  if (!path.startsWith(process.env.PLAYWRIGHT_BROWSERS_PATH + "/")) {
    throw new Error("Expected isolated Playwright cache");
  }
});
describe("browser runtime check", () => {
  test("reports success when playwright and chromium are available", async () => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
    const status = await checkBrowserRuntime();
    expect(status.playwrightAvailable).toBe(true);
    expect(status.chromiumInstalled).toBe(true);
    expect(status.chromiumPath).toBe(path);
    expect(status.error).toBeNull();
  });

  test("reports chromium not installed when executable is missing", async () => {
    if (existsSync(path)) {
      unlinkSync(path);
    }
    const status = await checkBrowserRuntime();
    expect(status.playwrightAvailable).toBe(true);
    expect(status.chromiumInstalled).toBe(false);
    expect(status.chromiumPath).toBeNull();
    expect(status.error).toContain("Chromium not found");
    expect(status.error).toContain("bunx playwright install chromium");
  });
});
