import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

import { BASETEN_API_KEY_ENV, runBaseten } from "./baseten";

describe("runBaseten", () => {
  const savedPath = process.env.PATH;
  afterEach(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  });

  test("throws the install message when the CLI is absent from PATH", () => {
    process.env.PATH = "";
    expect(() => runBaseten(["sandbox", "list"], "nope")).toThrow(
      /Baseten CLI was not found on PATH/,
    );
  });

  test("throws with the failing command on a non-zero exit", () => {
    const dir = mkdtempSync(join(tmpdir(), "baseten-test-"));
    try {
      writeFileSync(join(dir, "baseten"), "#!/bin/sh\nexit 17\n", { mode: 0o755 });
      process.env.PATH = dir;
      expect(() => runBaseten(["sandbox", "list"], "probe")).toThrow(
        "probe: baseten sandbox list exited with 17",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("BASETEN_API_KEY_ENV", () => {
  const saved = process.env[BASETEN_API_KEY_ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[BASETEN_API_KEY_ENV];
    else process.env[BASETEN_API_KEY_ENV] = saved;
  });

  test("the key contract points at the vaulted credential", () => {
    process.env[BASETEN_API_KEY_ENV] = "";
    // The scripted consumers check this before invoking the CLI; the name
    // must stay stable — it is what `assistant credentials` vaults under
    // baseten:api_key.
    expect(BASETEN_API_KEY_ENV).toBe("BASETEN_API_KEY");
    expect(process.env[BASETEN_API_KEY_ENV]).toBe("");
  });
});
