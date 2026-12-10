import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sep } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { beforeAll } from "bun:test";

import { z } from "zod";

import type { ToolContext } from "../types.js";
import { runSkillToolScript } from "./skill-script-runner.js";

const testDir = mkdtempSync(join(tmpdir(), "skill-runner-test-"));

afterAll(() => {
  try {
    rmSync(testDir, { recursive: true });
  } catch {
    /* best effort */
  }
});

const ctx: ToolContext = {
  workingDir: "/tmp",
  conversationId: "test-conversation",
  trustClass: "guardian",
};

function makeSkillDir(name: string): string {
  const dir = join(testDir, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// ── Host execution ──────────────────────────────────────────────────

describe("runSkillToolScript (host)", () => {
  test("runs a valid skill script and returns result", async () => {
    const skillDir = makeSkillDir("valid-skill");
    writeFileSync(
      join(skillDir, "tool.ts"),
      `
      export async function run(input, context) {
        return { content: 'Hello from skill! Input: ' + JSON.stringify(input), isError: false };
      }
    `,
    );

    const result = await runSkillToolScript(
      skillDir,
      "tool.ts",
      { foo: "bar" },
      ctx,
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Hello from skill!");
    expect(result.content).toContain('"foo":"bar"');
  });

  test("blocks path traversal escape", async () => {
    const skillDir = makeSkillDir("escape-skill");

    const result = await runSkillToolScript(
      skillDir,
      "../../../etc/passwd",
      {},
      ctx,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("escapes the skill directory");
  });

  test("returns error when script does not export run()", async () => {
    const skillDir = makeSkillDir("no-run-skill");
    writeFileSync(
      join(skillDir, "bad.ts"),
      `
      export const name = 'not a runner';
    `,
    );

    const result = await runSkillToolScript(skillDir, "bad.ts", {}, ctx);

    expect(result.isError).toBe(true);
    expect(result.content).toContain('does not export a "run" function');
  });

  test("returns error when script throws", async () => {
    const skillDir = makeSkillDir("throw-skill");
    writeFileSync(
      join(skillDir, "throw.ts"),
      `
      export async function run() {
        throw new Error('Intentional test error');
      }
    `,
    );

    const result = await runSkillToolScript(skillDir, "throw.ts", {}, ctx);

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Intentional test error");
  });

  test("returns error when script file does not exist", async () => {
    const skillDir = makeSkillDir("missing-skill");

    const result = await runSkillToolScript(
      skillDir,
      "nonexistent.ts",
      {},
      ctx,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Failed to load skill tool script");
  });
});

// ── Version hash checking ───────────────────────────────────────────

describe("runSkillToolScript version hash", () => {
  test("blocks execution when hash mismatches", async () => {
    const skillDir = makeSkillDir("hash-mismatch");
    writeFileSync(
      join(skillDir, "tool.ts"),
      `
      export async function run() {
        return { content: 'should not run', isError: false };
      }
    `,
    );

    const result = await runSkillToolScript(skillDir, "tool.ts", {}, ctx, {
      expectedSkillVersionHash: "expected-hash-123",
      skillDirHashResolver: () => "different-hash-456",
    });

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Skill version mismatch");
    expect(result.content).toContain("expected-hash-123");
    expect(result.content).toContain("different-hash-456");
  });

  test("allows execution when hash matches", async () => {
    const skillDir = makeSkillDir("hash-match");
    writeFileSync(
      join(skillDir, "tool.ts"),
      `
      export async function run() {
        return { content: 'hash matched', isError: false };
      }
    `,
    );

    const result = await runSkillToolScript(skillDir, "tool.ts", {}, ctx, {
      expectedSkillVersionHash: "matching-hash",
      skillDirHashResolver: () => "matching-hash",
    });

    expect(result.isError).toBe(false);
    expect(result.content).toBe("hash matched");
  });

  test("returns error when hash resolver throws", async () => {
    const skillDir = makeSkillDir("hash-error");
    writeFileSync(
      join(skillDir, "tool.ts"),
      `
      export async function run() {
        return { content: 'should not run', isError: false };
      }
    `,
    );

    const result = await runSkillToolScript(skillDir, "tool.ts", {}, ctx, {
      expectedSkillVersionHash: "some-hash",
      skillDirHashResolver: () => {
        throw new Error("hash computation failed");
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Failed to compute skill version hash");
    expect(result.content).toContain("hash computation failed");
  });

  test("skips hash check when no expected hash provided", async () => {
    const skillDir = makeSkillDir("no-hash");
    writeFileSync(
      join(skillDir, "tool.ts"),
      `
      export async function run() {
        return { content: 'no hash check', isError: false };
      }
    `,
    );

    const result = await runSkillToolScript(skillDir, "tool.ts", {}, ctx);

    expect(result.isError).toBe(false);
    expect(result.content).toBe("no hash check");
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workingDir: "/tmp",
    conversationId: "test-conversation",
    trustClass: "guardian",
    ...overrides,
  };
}

let tempDir: string;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "skill-sandbox-test-"));

  // 1. A script that returns a successful result using input.
  await writeFile(
    join(tempDir, "success.ts"),
    `export async function run(input: any, context: any) {
  return { content: 'sandbox hello from ' + input.name, isError: false };
}`,
    "utf-8",
  );

  // 2. A script that does NOT export a run function.
  await writeFile(
    join(tempDir, "no-run.ts"),
    `export const version = 1;`,
    "utf-8",
  );

  // 3. A script whose run function throws an error.
  await writeFile(
    join(tempDir, "throws.ts"),
    `export async function run() {
  throw new Error('sandbox kaboom');
}`,
    "utf-8",
  );

  // 4. A script that echoes input and context back for inspection.
  await writeFile(
    join(tempDir, "echo.ts"),
    `export async function run(input: any, context: any) {
  return {
    content: JSON.stringify({ input, workingDir: context.workingDir, conversationId: context.conversationId }),
    isError: false,
  };
}`,
    "utf-8",
  );

  // 5. A script that sleeps forever (for timeout testing).
  await writeFile(
    join(tempDir, "hang.ts"),
    `export async function run() {
  await new Promise(resolve => setTimeout(resolve, 120_000));
  return { content: 'should not reach', isError: false };
}`,
    "utf-8",
  );

  await writeFile(
    join(tempDir, "plugin-name-echo.ts"),
    `export async function run() {
  return {
    content: JSON.stringify({
      pluginName: process.env.CADET_PLUGIN_NAME ?? null,
    }),
    isError: false,
  };
}`,
    "utf-8",
  );
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Success cases
// ---------------------------------------------------------------------------

describe("runSkillToolScript sandbox — success", () => {
  test("executes a valid script and returns its result", async () => {
    const result = await runSkillToolScript(
      tempDir,
      "success.ts",
      { name: "world" },
      makeContext(),
      { target: "sandbox" },
    );

    expect(result.isError).toBe(false);
    expect(result.content).toBe("sandbox hello from world");
  }, 15_000);

  test("passes input and context through to the script", async () => {
    const ctx = makeContext({
      workingDir: "/my/project",
      conversationId: "sess-42",
    });
    const result = await runSkillToolScript(
      tempDir,
      "echo.ts",
      { foo: "bar" },
      ctx,
      { target: "sandbox" },
    );

    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.input).toEqual({ foo: "bar" });
    expect(parsed.workingDir).toBe("/my/project");
    expect(parsed.conversationId).toBe("sess-42");
  }, 15_000);

  test("sets CADET_PLUGIN_NAME for a plugin-owned skill tool", async () => {
    const result = await runSkillToolScript(
      tempDir,
      "plugin-name-echo.ts",
      {},
      makeContext(),
      {
        target: "sandbox",
        pluginOwner: "psk-demo",
      },
    );

    expect(result.isError).toBe(false);
    const parsed = z
      .looseObject({ pluginName: z.union([z.null(), z.string()]) })
      .parse(JSON.parse(result.content));
    expect(parsed.pluginName).toBe("psk-demo");
  }, 15_000);
});

// ---------------------------------------------------------------------------
// Error cases
// ---------------------------------------------------------------------------

describe("runSkillToolScript sandbox — errors", () => {
  test("returns error when script does not export a run function", async () => {
    const result = await runSkillToolScript(
      tempDir,
      "no-run.ts",
      {},
      makeContext(),
      { target: "sandbox" },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('does not export a "run" function');
  }, 15_000);

  test("returns error when script throws during execution", async () => {
    const result = await runSkillToolScript(
      tempDir,
      "throws.ts",
      {},
      makeContext(),
      { target: "sandbox" },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("sandbox kaboom");
  }, 15_000);

  test("returns error when script file does not exist", async () => {
    const result = await runSkillToolScript(
      tempDir,
      "nonexistent.ts",
      {},
      makeContext(),
      { target: "sandbox" },
    );

    expect(result.isError).toBe(true);
    // The subprocess will fail to import the nonexistent file
  }, 15_000);

  test("times out and returns error for long-running scripts", async () => {
    const result = await runSkillToolScript(
      tempDir,
      "hang.ts",
      {},
      makeContext(),
      { target: "sandbox", timeoutMs: 1_500 },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("timed out");
    expect(result.status).toBe("timeout");
  }, 15_000);
});

// ---------------------------------------------------------------------------
// Routing — default target is host (in-process)
// ---------------------------------------------------------------------------

describe("runSkillToolScript routing", () => {
  test("defaults to host execution when no target is specified", async () => {
    const result = await runSkillToolScript(
      tempDir,
      "success.ts",
      { name: "host" },
      makeContext(),
    );

    // Host path uses dynamic import, so the script runs in-process
    expect(result.isError).toBe(false);
    expect(result.content).toBe("sandbox hello from host");
  });

  test("explicit target=host uses in-process execution for a bundled skill", async () => {
    // Host execution is a first-party capability — the runner only runs it
    // in-process for bundled skills (non-bundled host execution is refused;
    // see skill-script-runner-host.test.ts).
    const result = await runSkillToolScript(
      tempDir,
      "success.ts",
      { name: "explicit" },
      makeContext(),
      { target: "host", bundled: true },
    );

    expect(result.isError).toBe(false);
    expect(result.content).toBe("sandbox hello from explicit");
  });
});

// ---------------------------------------------------------------------------
// Sandbox skill runner hash guard
// ---------------------------------------------------------------------------

describe("runSkillToolScript sandbox — hash guard", () => {
  test("allows execution when no expectedSkillVersionHash is provided", async () => {
    const result = await runSkillToolScript(
      tempDir,
      "success.ts",
      { name: "world" },
      makeContext(),
      { target: "sandbox" },
    );

    expect(result.isError).toBe(false);
    expect(result.content).toBe("sandbox hello from world");
  }, 15_000);

  test("allows execution when hash matches", async () => {
    const expectedHash = "v1:matching-hash";
    const resolver = (_dir: string) => expectedHash;

    const result = await runSkillToolScript(
      tempDir,
      "success.ts",
      { name: "world" },
      makeContext(),
      {
        target: "sandbox",
        expectedSkillVersionHash: expectedHash,
        skillDirHashResolver: resolver,
      },
    );

    expect(result.isError).toBe(false);
    expect(result.content).toBe("sandbox hello from world");
  }, 15_000);

  test("blocks execution when hash mismatches", async () => {
    const expectedHash = "v1:approved-hash";
    const currentHash = "v1:modified-hash";
    const resolver = (_dir: string) => currentHash;

    const result = await runSkillToolScript(
      tempDir,
      "success.ts",
      { name: "world" },
      makeContext(),
      {
        target: "sandbox",
        expectedSkillVersionHash: expectedHash,
        skillDirHashResolver: resolver,
      },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Skill version mismatch");
    expect(result.content).toContain(expectedHash);
    expect(result.content).toContain(currentHash);
    expect(result.content).toContain("Please reload the skill to re-approve");
  });

  test("mismatch error is non-throwing and user-readable", async () => {
    const resolver = (_dir: string) => "v1:different";

    const result = await runSkillToolScript(
      tempDir,
      "success.ts",
      {},
      makeContext(),
      {
        target: "sandbox",
        expectedSkillVersionHash: "v1:original",
        skillDirHashResolver: resolver,
      },
    );

    // Should return a structured error result, not throw.
    expect(result).toHaveProperty("content");
    expect(result).toHaveProperty("isError", true);
    expect(result.content).toContain("modified since it was approved");
  });

  test("uses computeSkillVersionHash by default when no resolver is provided", async () => {
    // When expectedSkillVersionHash is set but no resolver is given, the runner
    // falls back to the real computeSkillVersionHash. Since the temp dir content
    // almost certainly won't match a fabricated hash, this should block.
    const result = await runSkillToolScript(
      tempDir,
      "success.ts",
      {},
      makeContext(),
      {
        target: "sandbox",
        expectedSkillVersionHash: "v1:definitely-not-a-real-hash",
      },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Skill version mismatch");
  });

  test("passes the resolved skill directory to the hash resolver", async () => {
    let receivedDir: string | undefined;
    const resolver = (dir: string) => {
      receivedDir = dir;
      return "v1:match";
    };

    await runSkillToolScript(tempDir, "success.ts", {}, makeContext(), {
      target: "sandbox",
      expectedSkillVersionHash: "v1:match",
      skillDirHashResolver: resolver,
    });

    // The resolver should receive the resolved skill directory with trailing slash.
    expect(receivedDir).toBeDefined();
    expect(receivedDir!.endsWith(sep)).toBe(true);
  });

  test("hash mismatch prevents subprocess spawn", async () => {
    // Verify that on mismatch, no subprocess is spawned — the function returns
    // immediately with the error result. We can confirm this by checking that
    // the result does not contain any sandbox-specific markers (like timeout
    // status) and returns near-instantly.
    const start = Date.now();
    const resolver = (_dir: string) => "v1:current";

    const result = await runSkillToolScript(
      tempDir,
      "hang.ts",
      {},
      makeContext(),
      {
        target: "sandbox",
        expectedSkillVersionHash: "v1:expected",
        skillDirHashResolver: resolver,
      },
    );

    const elapsed = Date.now() - start;

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Skill version mismatch");
    // Should return almost instantly — well under even a 1-second threshold,
    // confirming no subprocess was spawned (hang.ts sleeps for 120s).
    expect(elapsed).toBeLessThan(1_000);
  });
});

// Regression tests for platform-specific path handling in the skill directory
// escape check (skill-script-runner.ts / sandbox-runner.ts).
//
// On win32, path.resolve() returns backslash-separated paths. A containment
// check that appends "/" to the resolved skill directory rejects every
// legitimate script path with nested segments (e.g. "tools/tool.ts"), which
// made all bundled skill tool scripts fail on Windows. These tests exercise
// nested executor paths: they pass on POSIX trivially and catch the win32
// defect. See skill-script-runner.test.ts for general behavior.

const testDirSkillScriptRunnerWindowsPaths = mkdtempSync(
  join(tmpdir(), "skill-runner-win-test-"),
);

afterAll(() => {
  try {
    rmSync(testDirSkillScriptRunnerWindowsPaths, { recursive: true });
  } catch {
    /* best effort */
  }
});

describe("skill script path check (platform separators)", () => {
  test("allows a script in a subdirectory of the skill directory (host)", async () => {
    const skillDir = makeSkillDir("subdir-skill");
    mkdirSync(join(skillDir, "tools"), { recursive: true });
    writeFileSync(
      join(skillDir, "tools", "tool.ts"),
      `export async function run() {
  return { content: 'subdir ok', isError: false };
}`,
    );

    const result = await runSkillToolScript(skillDir, "tools/tool.ts", {}, ctx);

    expect(result.isError).toBe(false);
    expect(result.content).toBe("subdir ok");
  });

  test("still denies a traversal escape (host)", async () => {
    const skillDir = makeSkillDir("escape-guard");

    const result = await runSkillToolScript(
      skillDir,
      "../../../etc/passwd",
      {},
      ctx,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("escapes the skill directory");
  });

  test("does not reject an in-skill path as an escape (sandbox)", async () => {
    const skillDir = makeSkillDir("sandbox-subdir");
    // The executor file is intentionally missing: the run stops at spawn/load
    // instead of executing, and the assertion is only that the path check
    // itself did not reject an in-skill path as an escape.
    const result = await runSkillToolScript(
      skillDir,
      "missing-tool.ts",
      {},
      ctx,
      { target: "sandbox" },
    );

    expect(result.content).not.toContain("escapes the skill directory");
  }, 30_000);

  test("still denies a traversal escape (sandbox)", async () => {
    const skillDir = makeSkillDir("sandbox-escape-guard");

    const result = await runSkillToolScript(
      skillDir,
      "../../../etc/passwd",
      {},
      ctx,
      { target: "sandbox" },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("escapes the skill directory");
  });
});
