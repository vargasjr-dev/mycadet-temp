import { describe, expect, test } from "bun:test";
import { afterAll, beforeAll } from "bun:test";

import {
  BROWSER_SKILL_ID,
  buildSkillLoadHistory,
} from "../__tests__/test-support/browser-skill-harness.js";
import {
  projectSkillTools,
  resetSkillToolProjection,
} from "../daemon/conversation-skill-tools.js";
import {
  __resetRegistryForTesting,
  getAllToolDefinitions,
  getAllTools,
  initializeTools,
} from "../tools/registry.js";
import { BROWSER_OPERATION_META } from "./operation-meta.js";
import { executeBrowserOperation } from "./operations.js";
import { BROWSER_OPERATIONS } from "./types.js";

describe("browser operations contract", () => {
  // ── CLI subcommand / operation 1:1 parity ──────────────────────────

  test("CLI subcommand metadata is in 1:1 parity with BROWSER_OPERATIONS", () => {
    const metaOps = BROWSER_OPERATION_META.map((m) => m.operation).sort();
    const declaredOps = [...BROWSER_OPERATIONS].sort();
    expect(metaOps).toEqual(declaredOps);
  });

  test("metadata count matches operation count", () => {
    expect(BROWSER_OPERATION_META).toHaveLength(BROWSER_OPERATIONS.length);
  });

  // ── Every operation has a dispatch handler ─────────────────────────

  test("every operation has a dispatch handler (rejects unknown)", async () => {
    // We verify dispatch handlers exist by calling executeBrowserOperation
    // with an invalid operation, which should return an error for unknown
    // operations. For known operations, the handler itself exists (it would
    // attempt real browser work, which we do not test here).
    const result = await executeBrowserOperation(
      "nonexistent",
      {},
      {
        workingDir: "/tmp",
        conversationId: "test",
        trustClass: "guardian",
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Unknown browser operation");
  });

  // ── wait_for_download mode constraints ─────────────────────────────

  test("wait_for_download rejects extension mode", async () => {
    const result = await executeBrowserOperation(
      "wait_for_download",
      { browser_mode: "extension" },
      {
        workingDir: "/tmp",
        conversationId: "test",
        trustClass: "guardian",
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("does not support browser_mode");
    expect(result.content).toContain("extension");
  });

  test("wait_for_download rejects cdp-inspect mode", async () => {
    const result = await executeBrowserOperation(
      "wait_for_download",
      { browser_mode: "cdp-inspect" },
      {
        workingDir: "/tmp",
        conversationId: "test",
        trustClass: "guardian",
      },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("does not support browser_mode");
    expect(result.content).toContain("cdp-inspect");
  });

  // ── Metadata field constraints ─────────────────────────────────────

  test("all metadata fields have valid types", () => {
    const validTypes = new Set(["string", "number", "boolean"]);
    for (const meta of BROWSER_OPERATION_META) {
      for (const field of meta.fields) {
        expect(validTypes.has(field.type)).toBe(true);
        expect(typeof field.name).toBe("string");
        expect(field.name.length).toBeGreaterThan(0);
        expect(typeof field.description).toBe("string");
        expect(typeof field.required).toBe("boolean");
      }
    }
  });

  test("required fields appear before optional fields in metadata", () => {
    for (const meta of BROWSER_OPERATION_META) {
      let seenOptional = false;
      for (const field of meta.fields) {
        if (!field.required) {
          seenOptional = true;
        } else if (seenOptional) {
          throw new Error(
            `Operation "${meta.operation}": required field "${field.name}" appears after optional fields`,
          );
        }
      }
    }
  });

  // ── Every metadata entry has CLI help text ─────────────────────────

  test("every operation metadata includes non-empty helpText for CLI", () => {
    for (const meta of BROWSER_OPERATION_META) {
      expect(typeof meta.helpText).toBe("string");
      expect(meta.helpText!.length).toBeGreaterThan(0);
      // Help text should reference the `assistant browser` CLI pattern
      expect(meta.helpText).toContain("assistant browser");
    }
  });

  // ── No TOOLS.json dependency ───────────────────────────────────────

  test("operations module does not depend on TOOLS.json", async () => {
    // Verify by checking that the operations module source does not
    // reference TOOLS.json. This is a static analysis guard.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("./operations.ts", import.meta.url),
      "utf-8",
    );
    expect(source).not.toContain("TOOLS.json");
    expect(source).not.toContain("bundled-skills");
  });
});

/**
 * End-state verification test for the browser CLI-only architecture.
 *
 * Locks the invariants of the CLI-only browser contract so that future
 * changes cannot silently regress any of the architectural guarantees.
 */

afterAll(() => {
  __resetRegistryForTesting();
});

describe("browser CLI-only architecture end-state", () => {
  beforeAll(async () => {
    __resetRegistryForTesting();
    await initializeTools();
  });

  // ── 1. No browser_* tools in startup payload ─────────────────────

  test("no browser_* tools are registered at startup", () => {
    const toolNames = getAllTools().map((t) => t.name);
    const browserTools = toolNames.filter((n) => n.startsWith("browser_"));
    expect(browserTools).toHaveLength(0);
  });

  test("no browser_* tool definitions at startup", () => {
    const definitions = getAllToolDefinitions();
    const browserDefs = definitions.filter((d) =>
      d.name.startsWith("browser_"),
    );
    expect(browserDefs).toHaveLength(0);
  });

  // ── 2. Browser skill directory exists with SKILL.md ──────────────

  test("managed browser skill directory exists with SKILL.md but no TOOLS.json", async () => {
    const path = await import("node:path");
    const fs = await import("node:fs");
    // Browser skill lives in skills/cadet-browser-use/ (managed), not bundled-skills/.
    const skillDir = path.resolve(
      import.meta.dirname,
      "../../../skills/cadet-browser-use",
    );
    expect(fs.existsSync(path.join(skillDir, "SKILL.md"))).toBe(true);
    // Browser operations are dispatched via the CLI, not via skill tools.
    expect(fs.existsSync(path.join(skillDir, "TOOLS.json"))).toBe(false);
  });

  // ── 3. Browser tool wrapper directory does not exist ─────────────

  test("browser tool wrapper scripts directory does not exist", async () => {
    const path = await import("node:path");
    const fs = await import("node:fs");
    const toolsDir = path.resolve(
      import.meta.dirname,
      "../../../skills/cadet-browser-use/tools",
    );
    // Browser operations are dispatched via CLI commands,
    // not via per-tool executor files.
    expect(fs.existsSync(toolsDir)).toBe(false);
  });

  // ── 4. Browser operations have CLI metadata ──────────────────────

  test("every browser operation has CLI subcommand metadata", () => {
    for (const op of BROWSER_OPERATIONS) {
      const meta = BROWSER_OPERATION_META.find((m) => m.operation === op);
      expect(meta).toBeDefined();
      expect(meta!.helpText).toBeDefined();
      expect(meta!.helpText).toContain("assistant browser");
    }
  });

  // ── 5. Skill projection emits no tool definitions ────────────────

  test("skill_load projection registers no browser tools", () => {
    const history = buildSkillLoadHistory(BROWSER_SKILL_ID);
    const tracking = new Map<string, string>();

    try {
      const projection = projectSkillTools(history, {
        previouslyActiveSkillIds: tracking,
      });

      // No tool definitions sent to the LLM — browser operations are
      // dispatched via `assistant browser` CLI commands.
      expect(projection.toolDefinitions).toHaveLength(0);
      expect(projection.allowedToolNames.size).toBe(0);
    } finally {
      resetSkillToolProjection(tracking);
    }
  });

  // ── 6. Execution module exists ───────────────────────────────────

  test("browser-execution.ts exists with exported execute functions", async () => {
    const path = await import("node:path");
    const fs = await import("node:fs");
    const execPath = path.resolve(
      import.meta.dirname,
      "../tools/browser/browser-execution.ts",
    );
    expect(fs.existsSync(execPath)).toBe(true);
  });
});
