/**
 * Tests for the `assistant memory v2` CLI subgroup.
 *
 * Validates:
 *   - Subcommand registration (reembed, reembed-skills, activation, validate,
 *     ema, simulate) under `memory v2`. v1 had its own subcommands but those
 *     were retired.
 *   - Each mutating subcommand maps to the right `memory_v2_backfill` op.
 *   - `validate` calls `memory_v2_validate` and pretty-prints the report.
 *   - `reembed-skills` calls `memory_v2_reembed_skills` synchronously.
 *   - IPC error paths return a non-zero exit code without throwing.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { afterEach } from "bun:test";

import { Command } from "commander";
import { z } from "zod";

import { invalidateConfigCache } from "../../../config/loader.js";
import { getWorkspaceDir } from "../../../util/layout.js";
import { applyCommandHelp } from "../../lib/cli-command-help.js";
import { memoryHelp } from "./index.help.js";

// ---------------------------------------------------------------------------
// Mock state
// ---------------------------------------------------------------------------

/** The last `cliIpcCall` invocation captured for assertions. */
let lastIpcCall: {
  method: string;

  params?: any;
} | null = null;

/** The result that cliIpcCall will return. */
let mockIpcResult: {
  ok: boolean;
  result?: unknown;
  error?: string;
} = { ok: true, result: { jobId: "job-123" } };

/** Captured log output for assertion. */
let logOutput: string[] = [];

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

mock.module("../../../ipc/cli-client.js", () => ({
  cliIpcCall: async (method: string, params?: any) => {
    lastIpcCall = { method, params };
    return mockIpcResult;
  },
}));

const capture = (...args: unknown[]) => {
  logOutput.push(args.map(String).join(" "));
};
const fakeLogger = {
  info: capture,
  warn: capture,
  error: capture,
  debug: () => {},
};
mock.module("../../../util/logger.js", () => ({
  getLogger: () => fakeLogger,
  getCliLogger: () => fakeLogger,
}));

// ---------------------------------------------------------------------------
// Import modules under test (after mocks)
// ---------------------------------------------------------------------------

const { registerMemoryV2Command } = await import("./memory-v2.js");
const { registerMemoryValidateCommand } = await import("./memory-validate.js");

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/**
 * Build a fresh program with a `memory` parent and register the v2 subgroup
 * under it — mirroring how `registerMemoryCommand` wires the namespace.
 */
function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({
    writeErr: () => {},
    writeOut: () => {},
  });
  const memory = program.command("memory");
  applyCommandHelp(memory, memoryHelp);
  registerMemoryV2Command(memory);
  registerMemoryValidateCommand(memory);
  return program;
}

async function runCommand(
  args: string[],
): Promise<{ stdout: string; exitCode: number }> {
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  const stdoutChunks: string[] = [];

  process.stdout.write = (chunk: unknown) => {
    stdoutChunks.push(typeof chunk === "string" ? chunk : String(chunk));
    return true;
  };

  process.stderr.write = () => true;

  process.exitCode = 0;

  try {
    const program = buildProgram();
    await program.parseAsync(["node", "assistant", ...args]);
  } catch {
    if (process.exitCode === 0) {
      process.exitCode = 1;
    }
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
  }

  const exitCode = process.exitCode ?? 0;
  process.exitCode = 0;

  return { exitCode, stdout: stdoutChunks.join("") };
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  lastIpcCall = null;
  mockIpcResult = { ok: true, result: { jobId: "job-123" } };
  logOutput = [];
  process.exitCode = 0;
});

// ---------------------------------------------------------------------------
// Subcommand registration
// ---------------------------------------------------------------------------

describe("subcommand registration", () => {
  test("registers v2 under memory with the expected subcommands", () => {
    const program = buildProgram();
    const memory = program.commands.find((c) => c.name() === "memory");
    expect(memory).toBeDefined();
    const v2 = memory!.commands.find((c) => c.name() === "v2");
    expect(v2).toBeDefined();
    const subcommandNames = v2!.commands.map((c) => c.name()).sort();
    expect(subcommandNames).toEqual([
      "activation",
      "compare",
      "ema",
      "reembed",
      "reembed-skills",
      "simulate",
      "validate",
    ]);
  });

  test("--help lists every registered subcommand and no removed ones", () => {
    const program = buildProgram();
    const memory = program.commands.find((c) => c.name() === "memory")!;
    const v2 = memory.commands.find((c) => c.name() === "v2")!;
    const help = v2.helpInformation();
    expect(help).toContain("reembed");
    expect(help).toContain("reembed-skills");
    expect(help).toContain("activation");
    expect(help).toContain("validate");
    expect(help).toContain("simulate");
    // Removed subcommands must not surface in help.
    expect(help).not.toContain("migrate");
    expect(help).not.toContain("explain");
    expect(help).not.toContain("fit-anisotropy");
    expect(help).not.toContain("rebuild-corpus-stats");
    expect(help).not.toContain("rebuild-edges");
  });
});

// ---------------------------------------------------------------------------
// reembed
// ---------------------------------------------------------------------------

describe("memory v2 reembed", () => {
  test("sends memory_v2/backfill with op=reembed", async () => {
    mockIpcResult = { ok: true, result: { jobId: "reembed-1" } };

    const { exitCode } = await runCommand(["memory", "v2", "reembed"]);

    expect(exitCode).toBe(0);
    expect(lastIpcCall!.method).toBe("memory_v2_backfill");
    expect(lastIpcCall!.params.body).toEqual({ op: "reembed" });
  });

  test("logs the returned jobId", async () => {
    mockIpcResult = { ok: true, result: { jobId: "reembed-abc" } };

    await runCommand(["memory", "v2", "reembed"]);

    expect(logOutput.some((line) => line.includes("reembed-abc"))).toBe(true);
  });

  test("exits with code 1 on IPC failure", async () => {
    mockIpcResult = { ok: false, error: "Job queue full" };

    const { exitCode } = await runCommand(["memory", "v2", "reembed"]);

    expect(exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// reembed-skills
// ---------------------------------------------------------------------------

describe("memory v2 reembed-skills", () => {
  test("sends memory_v2/reembed_skills with no body params", async () => {
    mockIpcResult = { ok: true, result: { reembedded: 12 } };

    const { exitCode } = await runCommand(["memory", "v2", "reembed-skills"]);

    expect(exitCode).toBe(0);
    expect(lastIpcCall!.method).toBe("memory_v2_reembed_skills");
    expect(lastIpcCall!.params.body).toEqual({});
  });

  test("logs completion message on success", async () => {
    mockIpcResult = { ok: true, result: { reembedded: 7 } };

    await runCommand(["memory", "v2", "reembed-skills"]);

    expect(logOutput.some((line) => line.includes("complete"))).toBe(true);
  });

  test("exits with code 1 on IPC failure", async () => {
    mockIpcResult = { ok: false, error: "Memory v2 not enabled" };

    const { exitCode } = await runCommand(["memory", "v2", "reembed-skills"]);

    expect(exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// activation
// ---------------------------------------------------------------------------

describe("memory v2 activation", () => {
  test("sends memory_v2/backfill with op=activation-recompute", async () => {
    mockIpcResult = { ok: true, result: { jobId: "activation-1" } };

    const { exitCode } = await runCommand(["memory", "v2", "activation"]);

    expect(exitCode).toBe(0);
    expect(lastIpcCall!.method).toBe("memory_v2_backfill");
    expect(lastIpcCall!.params.body).toEqual({ op: "activation-recompute" });
  });

  test("logs the returned jobId", async () => {
    mockIpcResult = { ok: true, result: { jobId: "activation-abc" } };

    await runCommand(["memory", "v2", "activation"]);

    expect(logOutput.some((line) => line.includes("activation-abc"))).toBe(
      true,
    );
  });

  test("exits with code 1 on IPC failure", async () => {
    mockIpcResult = { ok: false, error: "Connection timeout" };

    const { exitCode } = await runCommand(["memory", "v2", "activation"]);

    expect(exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// validate
// ---------------------------------------------------------------------------

describe("memory v2 validate", () => {
  test("sends memory_v2/validate with no params", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        pageCount: 0,
        edgeCount: 0,
        danglingLinks: [],
        oversizedPages: [],
        parseFailures: [],
      },
    };

    const { exitCode } = await runCommand(["memory", "v2", "validate"]);

    expect(exitCode).toBe(0);
    expect(lastIpcCall!.method).toBe("memory_v2_validate");
    expect(lastIpcCall!.params.body).toEqual({});
  });

  test("prints zero-violation report cleanly", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        pageCount: 49,
        edgeCount: 166,
        danglingLinks: [],
        oversizedPages: [],
        parseFailures: [],
      },
    };

    const { exitCode } = await runCommand(["memory", "v2", "validate"]);

    expect(exitCode).toBe(0);
    expect(logOutput.some((line) => line.includes("Pages: 49"))).toBe(true);
    expect(logOutput.some((line) => line.includes("Edges: 166"))).toBe(true);
    expect(
      logOutput.some((line) => line.includes("Dangling links: none")),
    ).toBe(true);
    expect(
      logOutput.some((line) => line.includes("Oversized pages: none")),
    ).toBe(true);
    expect(
      logOutput.some((line) => line.includes("Parse failures: none")),
    ).toBe(true);
  });

  test("exits non-zero and prints violation lists when present", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        pageCount: 10,
        edgeCount: 20,
        danglingLinks: [
          { from: "people/alice", to: "people/missing", kind: "links" },
        ],
        oversizedPages: [{ slug: "arcs/big-day", chars: 12345 }],
        parseFailures: [
          { slug: "people/broken", error: "missing frontmatter" },
        ],
      },
    };

    const { exitCode } = await runCommand(["memory", "v2", "validate"]);

    expect(exitCode).toBe(1);
    expect(
      logOutput.some((line) =>
        line.includes("people/alice → people/missing (links)"),
      ),
    ).toBe(true);
    expect(logOutput.some((line) => line.includes("arcs/big-day"))).toBe(true);
    expect(logOutput.some((line) => line.includes("people/broken"))).toBe(true);
  });

  test("exits with code 1 on IPC failure", async () => {
    mockIpcResult = { ok: false, error: "Daemon down" };

    const { exitCode } = await runCommand(["memory", "v2", "validate"]);

    expect(exitCode).toBe(1);
  });
});

describe("memory validate (top-level, same report)", () => {
  test("sends memory_v2_validate and prints the report", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        pageCount: 49,
        edgeCount: 166,
        danglingLinks: [],
        oversizedPages: [],
        parseFailures: [],
      },
    };

    const { exitCode } = await runCommand(["memory", "validate"]);

    expect(exitCode).toBe(0);
    expect(lastIpcCall!.method).toBe("memory_v2_validate");
    expect(logOutput.some((line) => line.includes("Pages: 49"))).toBe(true);
    expect(
      logOutput.some((line) => line.includes("Dangling links: none")),
    ).toBe(true);
  });

  test("exits non-zero on violations, like the v2 spelling", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        pageCount: 1,
        edgeCount: 0,
        danglingLinks: [{ from: "a", to: "missing", kind: "wikilink" }],
        oversizedPages: [],
        parseFailures: [],
      },
    };

    const { exitCode } = await runCommand(["memory", "validate"]);

    expect(exitCode).toBe(1);
    expect(
      logOutput.some((line) => line.includes("a → missing (wikilink)")),
    ).toBe(true);
  });
});

/**
 * Tests for the `memory v2 reembed-skills` end-to-end pair: the CLI
 * subcommand and the matching `memory_v2_reembed_skills` IPC route.
 *
 * The CLI half mocks `cliIpcCall` and asserts the subcommand dispatches
 * to `memory_v2_reembed_skills` with an empty body. The route half uses
 * the real `getConfig` — `memory.v2.enabled` is toggled via a per-test
 * `config.json` fixture in the temp workspace. We mock only
 * `seedV2SkillEntries` so we can assert it was invoked without actually
 * embedding skills.
 */

// ---------------------------------------------------------------------------
// Module-level mocks — kept minimal. `getConfig` and `getLogger` use their
// real implementations because we have first-class test hooks (a per-test
// workspace `config.json` for config) that exercise the same code paths
// the route handler runs in production.
// ---------------------------------------------------------------------------

let seedCallCount = 0;

// ---------------------------------------------------------------------------
// Imports under test (after mocks)
// ---------------------------------------------------------------------------

const { ROUTES: memoryV2Routes, MEMORY_V2_DISABLED_CODE } =
  await import("../../../plugins/defaults/memory/src/memory-v2-routes.js");
const { RouteError } = await import("../../../runtime/routes/errors.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildMemoryProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({
    writeErr: () => {},
    writeOut: () => {},
  });
  const memory = program.command("memory");
  applyCommandHelp(memory, memoryHelp);
  registerMemoryV2Command(memory);
  return program;
}

async function runMemoryCommand(args: string[]): Promise<{ exitCode: number }> {
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);

  process.stdout.write = () => true;
  process.stderr.write = () => true;

  process.exitCode = 0;
  try {
    const program = buildMemoryProgram();
    await program.parseAsync(["node", "assistant", ...args]);
  } catch {
    if (process.exitCode === 0) {
      process.exitCode = 1;
    }
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
  }

  const exitCode = process.exitCode ?? 0;
  process.exitCode = 0;
  return { exitCode };
}

/**
 * Override `memory.v2.enabled` (and any other config paths) by writing a
 * workspace `config.json` that the real `getConfig` will pick up.
 */
function writeWorkspaceConfig(json: Record<string, unknown>): void {
  const workspace = getWorkspaceDir();
  mkdirSync(workspace, { recursive: true });
  writeFileSync(
    join(workspace, "config.json"),
    JSON.stringify(json, null, 2),
    "utf-8",
  );
  invalidateConfigCache();
}

const reembedSkillsRoute = memoryV2Routes.find(
  (r) => r.operationId === "memory_v2_reembed_skills",
);

beforeEach(() => {
  lastIpcCall = null;
  mockIpcResult = { ok: true, result: { success: true } };
  seedCallCount = 0;
  process.exitCode = 0;

  // Default: v2 enabled so happy-path tests pass.
  writeWorkspaceConfig({ memory: { v2: { enabled: true } } });
});

afterEach(() => {
  // Roll back the workspace config between cases so a gate-off test does
  // not leak into the next case's setup.
  rmSync(join(getWorkspaceDir(), "config.json"), { force: true });
  invalidateConfigCache();
});

// ---------------------------------------------------------------------------
// CLI subcommand
// ---------------------------------------------------------------------------

describe("memory v2 reembed-skills CLI", () => {
  test("dispatches to memory_v2_reembed_skills with empty body", async () => {
    const { exitCode } = await runMemoryCommand([
      "memory",
      "v2",
      "reembed-skills",
    ]);

    expect(exitCode).toBe(0);
    expect(lastIpcCall).not.toBeNull();
    expect(lastIpcCall!.method).toBe("memory_v2_reembed_skills");
    expect(lastIpcCall!.params).toEqual({ body: {} });
  });

  test("exits with code 1 on IPC failure", async () => {
    mockIpcResult = { ok: false, error: "Daemon not running" };

    const { exitCode } = await runMemoryCommand([
      "memory",
      "v2",
      "reembed-skills",
    ]);

    expect(exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// IPC route handler
// ---------------------------------------------------------------------------

describe("memory_v2_reembed_skills route", () => {
  test("registers under operationId 'memory_v2_reembed_skills'", () => {
    expect(reembedSkillsRoute).toBeDefined();
    expect(reembedSkillsRoute!.operationId).toBe("memory_v2_reembed_skills");
  });

  test("calls seedV2SkillEntries once and returns success", async () => {
    const result = await reembedSkillsRoute!.handler({ body: {} });

    expect(seedCallCount).toBe(1);
    expect(result).toEqual({ success: true });
  });

  test("rejects unknown params", async () => {
    await expect(
      reembedSkillsRoute!.handler({ body: { extra: 1 } }),
    ).rejects.toThrow();
    expect(seedCallCount).toBe(0);
  });

  test("throws RouteError when config.memory.v2.enabled is off", async () => {
    writeWorkspaceConfig({ memory: { v2: { enabled: false } } });

    await expect(
      reembedSkillsRoute!.handler({ body: {} }),
    ).rejects.toBeInstanceOf(RouteError);
    expect(seedCallCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// All v2 routes share the same gate
// ---------------------------------------------------------------------------

describe("all memory v2 routes — MEMORY_V2_DISABLED gate", () => {
  // Minimal bodies that satisfy each route's schema. The gate runs before
  // schema validation so any body would surface the gate error, but using
  // valid shapes keeps the assertion precise: we're confirming the gate
  // (not zod) is what blocks the call.
  //
  // NOTE: `memory_v2_validate` is intentionally absent — validate is a
  // read-only diagnostic walk that must be runnable before the flag is
  // flipped (see the dedicated coverage further down).
  const MINIMAL_BODIES: Record<string, Record<string, unknown>> = {
    memory_v2_backfill: { op: "migrate" },
    memory_v2_get_concept_page: { slug: "any" },
    memory_v2_list_concept_pages: {},
    memory_v2_concept_frequency: {},
  };

  const GATE_OFF_CASES = [
    {
      label: "config is off",
      apply: () => writeWorkspaceConfig({ memory: { v2: { enabled: false } } }),
    },
  ];

  for (const [operationId, body] of Object.entries(MINIMAL_BODIES)) {
    for (const { label, apply } of GATE_OFF_CASES) {
      test(`${operationId} throws MEMORY_V2_DISABLED when ${label}`, async () => {
        apply();
        const route = memoryV2Routes.find((r) => r.operationId === operationId);
        expect(route).toBeDefined();

        try {
          await route!.handler({ body });
          throw new Error("expected handler to throw");
        } catch (err) {
          expect(err).toBeInstanceOf(RouteError);
          expect(err).toHaveProperty("code", MEMORY_V2_DISABLED_CODE);
        }
      });
    }
  }

  // memory_v2_validate is the one read-only diagnostic that must work
  // before the operator flips memory.v2.enabled — the
  // cadet-memory-v2-migration skill's pre-flip dry-run depends on it.
  test("memory_v2_validate runs when memory.v2.enabled is false", async () => {
    writeWorkspaceConfig({ memory: { v2: { enabled: false } } });
    const route = memoryV2Routes.find(
      (r) => r.operationId === "memory_v2_validate",
    );
    expect(route).toBeDefined();

    const result = z
      .looseObject({
        pageCount: z.number(),
        edgeCount: z.number(),
        danglingLinks: z.array(z.unknown()),
        oversizedPages: z.array(z.unknown()),
        parseFailures: z.array(z.unknown()),
      })
      .parse(await route!.handler({ body: {} }));

    // Empty workspace → zero-violation report. The point is that the call
    // returned at all (no MEMORY_V2_DISABLED throw).
    expect(result.pageCount).toBe(0);
    expect(result.edgeCount).toBe(0);
    expect(result.danglingLinks).toEqual([]);
    expect(result.oversizedPages).toEqual([]);
    expect(result.parseFailures).toEqual([]);
  });
});

mock.module(
  "../../../plugins/defaults/memory/substrate/skill-store.js",
  () => ({
    seedV2SkillEntries: async () => {
      seedCallCount += 1;
    },
    // The validate route builds the page index, which reads the seeded
    // skill catalog; an empty catalog keeps that walk inert here.
    listSkillEntries: () => [],
  }),
);
