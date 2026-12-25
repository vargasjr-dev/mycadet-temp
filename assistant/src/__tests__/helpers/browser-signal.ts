import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach } from "bun:test";

import { z } from "zod";

import { getWorkspaceDir } from "../../util/layout.js";
export function useBrowserSignal() {
  const platform = process.platform;
  const signal = () => join(getWorkspaceDir(), "signals", "emit-event");
  beforeEach(() => {
    // Exercise the file transport on every OS without launching a desktop browser.
    if (platform === "darwin") {
      Object.defineProperty(process, "platform", { value: "linux" });
    }
    rmSync(signal(), { force: true });
  });
  afterEach(() => {
    if (platform === "darwin") {
      Object.defineProperty(process, "platform", { value: platform });
    }
  });
  return () =>
    existsSync(signal())
      ? z
          .object({ type: z.literal("open_url"), url: z.string() })
          .parse(JSON.parse(readFileSync(signal(), "utf8"))).url
      : undefined;
}
