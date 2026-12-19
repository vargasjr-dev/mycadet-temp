import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

import { getWorkspacePluginsDir } from "../../util/layout.js";
import { buildBashEnv, buildSanitizedEnv } from "./safe-env.js";
import { runSanitizedBash } from "./sanitized-bash.js";

describe("runSanitizedBash", () => {
  test("runs a command and returns stdout", async () => {
    const result = await runSanitizedBash("echo hello", 5_000);
    expect(result.error).toBeUndefined();
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("hello");
  });

  test("strips CES_SERVICE_TOKEN from the child env — CES has no HTTP surface", async () => {
    process.env.CES_SERVICE_TOKEN = "vault-bearer";
    const result = await runSanitizedBash("printenv CES_SERVICE_TOKEN", 5_000);
    expect(result.error).toBeUndefined();
    // printenv exits non-zero when the variable is absent.
    expect(result.exitCode).toBe(1);
    expect(result.stdout.trim()).toBe("");
  });

  test("times out a hung command", async () => {
    const result = await runSanitizedBash("sleep 5", 200);
    expect(result.error).toBeUndefined();
    expect(result.timedOut).toBe(true);
  });

  test("rejects an empty command", async () => {
    const result = await runSanitizedBash("");
    expect(result.error).toBe("command is required");
    expect(result.exitCode).toBeNull();
  });
});

const roots: string[] = [];

function install(prefix: string): string {
  mkdirSync(getWorkspacePluginsDir(), { recursive: true });
  const dir = mkdtempSync(join(getWorkspacePluginsDir(), prefix));
  roots.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: prefix }));
  mkdirSync(join(dir, "bin"));
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("plugin executables in Bash", () => {
  test.skipIf(process.platform === "win32")(
    "tracks install, disable, re-enable and uninstall",
    async () => {
      const dir = install("gym");
      const executable = join(dir, "bin", "gym");
      writeFileSync(executable, '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
      const run = async () =>
        (await runSanitizedBash("gym lessons propose")).stdout.trim();
      expect(await run()).toBe("lessons propose");
      const disabled = join(dir, ".disabled");
      writeFileSync(disabled, "");
      expect((await runSanitizedBash("command -v gym")).exitCode).toBe(1);
      rmSync(disabled);
      expect(await run()).toBe("lessons propose");
      rmSync(dir, { recursive: true });
      expect((await runSanitizedBash("command -v gym")).exitCode).toBe(1);
    },
  );

  test("keeps existing commands first and orders plugins by install path", () => {
    const last = join(install("zulu"), "bin");
    const first = join(install("alpha"), "bin");
    const original = buildSanitizedEnv().PATH;
    expect(buildBashEnv().PATH).toBe([original, first, last].join(delimiter));
    expect(buildSanitizedEnv().PATH).toBe(original);
  });

  test("does not make plugin bins the only search path when PATH is unset", () => {
    const bin = join(install("minimal"), "bin");
    const original = process.env.PATH;
    try {
      delete process.env.PATH;
      expect(buildBashEnv().PATH).not.toBe(bin);
    } finally {
      if (original !== undefined) {
        process.env.PATH = original;
      }
    }
  });

  test("skips invalid manifests and bin links into another plugin", () => {
    const invalid = install("broken");
    writeFileSync(join(invalid, "package.json"), "{");
    const link = join(install("linked"), "bin");
    rmSync(link, { recursive: true });
    symlinkSync(join(invalid, "bin"), link, "junction");
    const paths = buildBashEnv().PATH.split(delimiter);
    expect(paths).not.toContain(link);
    expect(paths).not.toContain(join(invalid, "bin"));
  });
});
