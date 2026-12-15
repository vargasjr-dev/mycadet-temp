import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

import { getWorkspaceDir } from "../../util/layout.js";
import { skillLoadTool } from "./load.js";
/**
 * Tests that `skill_load` rejects loading a plugin-owned skill whose owning
 * plugin is outside the conversation's effective per-chat plugin set, and lets
 * it through when the plugin is in scope (or when there is no restriction).
 *
 * Fixture skills are real directories under the per-process workspace
 * (`plugins/p`, `plugins/q`, and a cloud workspace skill for the
 * always-allowed core child), so the real loader discovers them — no module
 * mocks.
 */

function writeSkill(
  root: string,
  id: string,
  opts: {
    displayName: string;
    description: string;
    body: string;
    includes?: string[];
  },
): void {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  const lines = [
    "---",
    `name: "${id}"`,
    `description: "${opts.description}"`,
    'compatibility: "Designed for Cadet personal assistants"',
    "metadata:",
    "  cadet:",
    `    display-name: "${opts.displayName}"`,
  ];
  if (opts.includes) {
    lines.push("    includes:");
    for (const inc of opts.includes) {
      lines.push(`      - "${inc}"`);
    }
  }
  lines.push("---", "", opts.body, "");
  writeFileSync(join(dir, "SKILL.md"), lines.join("\n"));
}

beforeAll(() => {
  const ws = getWorkspaceDir();

  // Two real plugin packages, p and q, each shipping resident skills.
  for (const pluginId of ["p", "q"]) {
    const pluginDir = join(ws, "plugins", pluginId);
    mkdirSync(join(pluginDir, "skills"), { recursive: true });
    writeFileSync(
      join(pluginDir, "package.json"),
      JSON.stringify({ name: pluginId, version: "1.0.0" }),
    );
  }

  const pSkills = join(ws, "plugins", "p", "skills");
  writeSkill(pSkills, "plug-skill", {
    displayName: "Plugin Skill",
    description: "Owned by plugin p",
    body: "Do the plugin thing.",
  });
  writeSkill(pSkills, "child-in", {
    displayName: "Child In",
    description: "In-scope child owned by plugin p",
    body: "CHILD IN BODY",
  });
  // ── Include-path scope fixture ──────────────────────────────────────
  // An in-scope parent (plugin "p") that includes three children: a cloud
  // workspace child (no plugin owner — always allowed), an in-scope plugin
  // child (plugin "p"), and an out-of-scope plugin child (plugin "q", not in
  // the effective set).
  writeSkill(pSkills, "parent-skill", {
    displayName: "Parent Skill",
    description: "In-scope parent including a child per plugin",
    body: "PARENT BODY",
    includes: ["child-core", "child-in", "child-out"],
  });
  writeSkill(join(ws, "plugins", "q", "skills"), "child-out", {
    displayName: "Child Out",
    description: "Out-of-scope child owned by plugin q",
    body: "CHILD OUT BODY",
  });

  // Managed workspace skill: no plugin owner, so the scope gate always
  // admits it (the "bundled/core child" role in the include fixture).
  writeSkill(join(ws, "skills"), "child-core", {
    displayName: "Child Core",
    description: "Workspace child, always allowed",
    body: "CHILD CORE BODY",
  });
});

async function loadWithScope(
  enabledPluginSet: Set<string> | null | undefined,
  selector = "plug-skill",
): Promise<{ content: string; isError: boolean }> {
  const tool = skillLoadTool;
  const result = await tool.execute(
    { skill: selector },
    {
      workingDir: "/tmp",
      conversationId: "conversation-1",
      trustClass: "guardian",
      enabledPluginSet,
    },
  );
  return { content: result.content, isError: result.isError };
}

describe("skill_load — per-chat plugin scope", () => {
  test("rejects a plugin skill whose owner is outside the effective set", async () => {
    const result = await loadWithScope(new Set(["other"]));
    expect(result.isError).toBe(true);
    expect(result.content).toContain("not available in this conversation");
    expect(result.content).toContain("plug-skill");
  });

  test("loads the plugin skill when its owner is in the effective set", async () => {
    const result = await loadWithScope(new Set(["p"]));
    expect(result.content).not.toContain("not available in this conversation");
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Skill: Plugin Skill");
  });

  test("null set (no per-chat restriction) loads the plugin skill", async () => {
    const result = await loadWithScope(null);
    expect(result.content).not.toContain("not available in this conversation");
    expect(result.isError).toBe(false);
  });

  test("absent set (no per-chat restriction) loads the plugin skill", async () => {
    const result = await loadWithScope(undefined);
    expect(result.content).not.toContain("not available in this conversation");
    expect(result.isError).toBe(false);
  });
});

describe("skill_load — per-chat plugin scope on included children", () => {
  test("omits an out-of-scope plugin child's body + marker, keeps in-scope/core children", async () => {
    // Chat scoped to plugin "p". Parent (plugin "p") includes a core child, an
    // in-scope plugin child, and an out-of-scope plugin "q" child.
    const result = await loadWithScope(new Set(["p"]), "parent-skill");

    expect(result.isError).toBe(false);
    expect(result.content).toContain("PARENT BODY");

    // Core and in-scope plugin children: body + loaded-skill marker.
    expect(result.content).toContain("CHILD CORE BODY");
    expect(result.content).toContain('<loaded_skill id="child-core"');
    expect(result.content).toContain("CHILD IN BODY");
    expect(result.content).toContain('<loaded_skill id="child-in"');

    // Out-of-scope plugin "q" child: no body, no marker, not even listed.
    expect(result.content).not.toContain("CHILD OUT BODY");
    expect(result.content).not.toContain("child-out");
  });

  test("with no restriction (null set) the out-of-scope child is included", async () => {
    const result = await loadWithScope(null, "parent-skill");

    expect(result.isError).toBe(false);
    // Without a per-chat restriction every included child is injected.
    expect(result.content).toContain("CHILD OUT BODY");
    expect(result.content).toContain('<loaded_skill id="child-out"');
  });
});

/**
 * Tests for inline command expansion rendering during skill_load.
 *
 * Validates that:
 * - Root skills with `!\`command\`` tokens get those tokens expanded exactly
 *   once at skill_load time, wrapped in <inline_skill_command> XML tags.
 * - When the skill source is "plugin", skill_load rejects with a specific error.
 * - Render failures produce stable inline stubs rather than raw stderr.
 */

// ── Test directory ────────────────────────────────────────────────────────────

const TEST_DIR = process.env.CADET_WORKSPACE_DIR!;

// ── Mocks (must be declared before any imports from the project) ─────────────

// Track inline command runner calls
interface RunInlineCommandCall {
  command: string;
  workingDir: string;
}
const runInlineCommandCalls: RunInlineCommandCall[] = [];

/** Return type matching InlineCommandResult from the runner module. */
interface MockInlineCommandResult {
  output: string;
  ok: boolean;
  failureReason?:
    | "timeout"
    | "non_zero_exit"
    | "binary_output"
    | "spawn_failure";
}

type MockRunFn = (
  command: string,
  workingDir: string,
) => Promise<MockInlineCommandResult>;

// Default mock: commands succeed with their command string echoed
let mockRunInlineCommand = mock<MockRunFn>(
  (command: string, workingDir: string) => {
    runInlineCommandCalls.push({ command, workingDir });
    return Promise.resolve({
      output: `result of: ${command}`,
      ok: true,
    });
  },
);

mock.module("../../skills/inline-command-runner.js", () => ({
  runInlineCommand: (command: string, workingDir: string, _options?: unknown) =>
    mockRunInlineCommand(command, workingDir),
}));

// Mock autoInstallFromCatalog
const mockAutoInstall = mock((_skillId: string) => Promise.resolve(false));
mock.module("../../skills/catalog-install.js", () => ({
  autoInstallFromCatalog: mockAutoInstall,
  resolveCatalog: (_skillId?: string) => Promise.resolve([]),
}));

// ── Helpers ───────────────────────────────────────────────────────────────

function writeInlineSkill(
  skillId: string,
  name: string,
  description: string,
  body: string,
): void {
  const skillDir = join(TEST_DIR, "skills", skillId);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---\nname: "${name}"\ndescription: "${description}"\n---\n\n${body}\n`,
  );
}

async function executeSkillLoad(
  input: Record<string, unknown>,
  workingDir = "/tmp",
): Promise<{ content: string; isError: boolean }> {
  const tool = skillLoadTool;

  const result = await tool.execute(input, {
    workingDir,
    conversationId: "conversation-1",
    trustClass: "guardian",
  });
  return { content: result.content, isError: result.isError };
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe("skill_load inline command expansion", () => {
  test("read-only preloading returns instructions without running inline commands", async () => {
    writeInlineSkill(
      "readonly-example",
      "readonly-example",
      "Example skill",
      "Context: !`echo example`",
    );
    const result = await skillLoadTool.execute(
      { skill: "readonly-example" },
      {
        conversationId: "conversation-1",
        workingDir: TEST_DIR,
        trustClass: "guardian",
      },
      { readOnly: true },
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("[inline command not executed]");
    expect(runInlineCommandCalls).toHaveLength(0);
    expect(mockAutoInstall).not.toHaveBeenCalled();
  });

  test("read-only preloading does not install missing skills", async () => {
    const result = await skillLoadTool.execute(
      { skill: "missing-readonly-skill" },
      {
        conversationId: "conversation-1",
        workingDir: TEST_DIR,
        trustClass: "guardian",
      },
      { readOnly: true },
    );
    expect(result.isError).toBe(true);
    expect(mockAutoInstall).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    mkdirSync(join(TEST_DIR, "skills"), { recursive: true });
    runInlineCommandCalls.length = 0;
    mockAutoInstall.mockReset();
    mockAutoInstall.mockImplementation(() => Promise.resolve(false));

    // Reset to default: commands succeed
    mockRunInlineCommand = mock<MockRunFn>(
      (command: string, workingDir: string) => {
        runInlineCommandCalls.push({ command, workingDir });
        return Promise.resolve({
          output: `result of: ${command}`,
          ok: true,
        });
      },
    );
    mock.module("../../skills/inline-command-runner.js", () => ({
      runInlineCommand: (
        command: string,
        workingDir: string,
        _options?: unknown,
      ) => mockRunInlineCommand(command, workingDir),
    }));
  });

  // ── Basic expansion ──────────────────────────────────────────────────

  describe("basic expansion", () => {
    test("expands a single inline command token in a root skill", async () => {
      writeInlineSkill(
        "dynamic-skill",
        "Dynamic Skill",
        "A skill with inline commands",
        'Current date: !`echo "2024-01-01"`',
      );

      const result = await executeSkillLoad({ skill: "dynamic-skill" });
      expect(result.isError).toBe(false);
      expect(result.content).toContain(
        '<inline_skill_command index="0">result of: echo "2024-01-01"</inline_skill_command>',
      );
      // The original token should be replaced
      expect(result.content).not.toContain("!`echo");
    });

    test("expands multiple inline command tokens in encounter order", async () => {
      writeInlineSkill(
        "multi-cmd-skill",
        "Multi Command Skill",
        "A skill with multiple inline commands",
        "First: !`cmd-one`\nSecond: !`cmd-two`\nThird: !`cmd-three`",
      );

      const result = await executeSkillLoad({ skill: "multi-cmd-skill" });
      expect(result.isError).toBe(false);
      expect(result.content).toContain(
        '<inline_skill_command index="0">result of: cmd-one</inline_skill_command>',
      );
      expect(result.content).toContain(
        '<inline_skill_command index="1">result of: cmd-two</inline_skill_command>',
      );
      expect(result.content).toContain(
        '<inline_skill_command index="2">result of: cmd-three</inline_skill_command>',
      );
    });

    test("tokens are expanded exactly once (not re-expanded)", async () => {
      writeInlineSkill(
        "once-skill",
        "Once Skill",
        "Expand only once",
        "Data: !`echo hello`",
      );

      await executeSkillLoad({ skill: "once-skill" });
      // The runner should be called exactly once for this one token
      expect(runInlineCommandCalls).toHaveLength(1);
      expect(runInlineCommandCalls[0].command).toBe("echo hello");
    });

    test("passes the conversation working directory to the runner", async () => {
      writeInlineSkill(
        "cwd-skill",
        "CWD Skill",
        "Check working dir",
        "Info: !`pwd`",
      );

      const workingDir = "/my/project/root";
      await executeSkillLoad({ skill: "cwd-skill" }, workingDir);
      expect(runInlineCommandCalls).toHaveLength(1);
      expect(runInlineCommandCalls[0].workingDir).toBe(workingDir);
    });
  });

  // ── Plain skills (no inline commands) ────────────────────────────────

  describe("plain skills", () => {
    test("plain skill without inline commands loads normally", async () => {
      writeInlineSkill(
        "plain-skill",
        "Plain Skill",
        "No inline commands",
        "Just regular content.",
      );

      const result = await executeSkillLoad({ skill: "plain-skill" });
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Just regular content.");
      expect(result.content).not.toContain("inline_skill_command");
      // Runner should not be called
      expect(runInlineCommandCalls).toHaveLength(0);
    });
  });

  // ── Render failures ──────────────────────────────────────────────────

  describe("render failures", () => {
    test("timeout renders stable stub", async () => {
      mockRunInlineCommand = mock<MockRunFn>(
        (command: string, workingDir: string) => {
          runInlineCommandCalls.push({ command, workingDir });
          return Promise.resolve({
            output: "Inline command timed out after 10000ms.",
            ok: false,
            failureReason: "timeout",
          });
        },
      );
      mock.module("../../skills/inline-command-runner.js", () => ({
        runInlineCommand: (
          command: string,
          workingDir: string,
          _options?: unknown,
        ) => mockRunInlineCommand(command, workingDir),
      }));

      writeInlineSkill(
        "timeout-skill",
        "Timeout Skill",
        "Command times out",
        "Data: !`sleep 999`",
      );

      const result = await executeSkillLoad({ skill: "timeout-skill" });
      expect(result.isError).toBe(false);
      expect(result.content).toContain(
        '<inline_skill_command index="0">[inline command unavailable: command timed out]</inline_skill_command>',
      );
      // Original token should be replaced
      expect(result.content).not.toContain("!`sleep");
    });

    test("non-zero exit renders stable stub", async () => {
      mockRunInlineCommand = mock<MockRunFn>(
        (command: string, workingDir: string) => {
          runInlineCommandCalls.push({ command, workingDir });
          return Promise.resolve({
            output: "Inline command failed (exit code 1).",
            ok: false,
            failureReason: "non_zero_exit",
          });
        },
      );
      mock.module("../../skills/inline-command-runner.js", () => ({
        runInlineCommand: (
          command: string,
          workingDir: string,
          _options?: unknown,
        ) => mockRunInlineCommand(command, workingDir),
      }));

      writeInlineSkill(
        "fail-skill",
        "Fail Skill",
        "Command fails",
        "Data: !`false`",
      );

      const result = await executeSkillLoad({ skill: "fail-skill" });
      expect(result.isError).toBe(false);
      expect(result.content).toContain(
        '<inline_skill_command index="0">[inline command unavailable: command failed]</inline_skill_command>',
      );
    });

    test("spawn failure renders stable stub", async () => {
      mockRunInlineCommand = mock<MockRunFn>(
        (command: string, workingDir: string) => {
          runInlineCommandCalls.push({ command, workingDir });
          return Promise.resolve({
            output: "Inline command could not be started.",
            ok: false,
            failureReason: "spawn_failure",
          });
        },
      );
      mock.module("../../skills/inline-command-runner.js", () => ({
        runInlineCommand: (
          command: string,
          workingDir: string,
          _options?: unknown,
        ) => mockRunInlineCommand(command, workingDir),
      }));

      writeInlineSkill(
        "spawn-fail-skill",
        "Spawn Fail Skill",
        "Command spawn fails",
        "Data: !`nonexistent-binary`",
      );

      const result = await executeSkillLoad({ skill: "spawn-fail-skill" });
      expect(result.isError).toBe(false);
      expect(result.content).toContain(
        '<inline_skill_command index="0">[inline command unavailable: command could not be started]</inline_skill_command>',
      );
    });

    test("binary output renders stable stub", async () => {
      mockRunInlineCommand = mock<MockRunFn>(
        (command: string, workingDir: string) => {
          runInlineCommandCalls.push({ command, workingDir });
          return Promise.resolve({
            output: "Inline command produced binary output.",
            ok: false,
            failureReason: "binary_output",
          });
        },
      );
      mock.module("../../skills/inline-command-runner.js", () => ({
        runInlineCommand: (
          command: string,
          workingDir: string,
          _options?: unknown,
        ) => mockRunInlineCommand(command, workingDir),
      }));

      writeInlineSkill(
        "binary-skill",
        "Binary Skill",
        "Command produces binary",
        "Data: !`cat /dev/urandom`",
      );

      const result = await executeSkillLoad({ skill: "binary-skill" });
      expect(result.isError).toBe(false);
      expect(result.content).toContain(
        '<inline_skill_command index="0">[inline command unavailable: command produced binary output]</inline_skill_command>',
      );
    });

    test("mixed success and failure renders both correctly", async () => {
      let callIndex = 0;
      mockRunInlineCommand = mock<MockRunFn>(
        (command: string, workingDir: string) => {
          runInlineCommandCalls.push({ command, workingDir });
          const idx = callIndex++;
          if (idx === 1) {
            // Second command fails
            return Promise.resolve({
              output: "Inline command failed (exit code 1).",
              ok: false,
              failureReason: "non_zero_exit",
            });
          }
          return Promise.resolve({
            output: `result of: ${command}`,
            ok: true,
          });
        },
      );
      mock.module("../../skills/inline-command-runner.js", () => ({
        runInlineCommand: (
          command: string,
          workingDir: string,
          _options?: unknown,
        ) => mockRunInlineCommand(command, workingDir),
      }));

      writeInlineSkill(
        "mixed-skill",
        "Mixed Skill",
        "Some commands fail",
        "A: !`echo ok` B: !`bad-cmd` C: !`echo fine`",
      );

      const result = await executeSkillLoad({ skill: "mixed-skill" });
      expect(result.isError).toBe(false);
      // First and third succeed
      expect(result.content).toContain(
        '<inline_skill_command index="0">result of: echo ok</inline_skill_command>',
      );
      expect(result.content).toContain(
        '<inline_skill_command index="2">result of: echo fine</inline_skill_command>',
      );
      // Second fails with stub
      expect(result.content).toContain(
        '<inline_skill_command index="1">[inline command unavailable: command failed]</inline_skill_command>',
      );
    });
  });

  // ── XML wrapper format ───────────────────────────────────────────────

  describe("XML wrapper format", () => {
    test("output is wrapped in <inline_skill_command> with index attribute", async () => {
      writeInlineSkill(
        "xml-skill",
        "XML Skill",
        "Check XML wrapping",
        "Info: !`echo data`",
      );

      const result = await executeSkillLoad({ skill: "xml-skill" });
      expect(result.isError).toBe(false);
      // Verify exact XML tag format
      const match = result.content.match(
        /<inline_skill_command index="(\d+)">(.*?)<\/inline_skill_command>/,
      );
      expect(match).not.toBeNull();
      expect(match![1]).toBe("0");
      expect(match![2]).toBe("result of: echo data");
    });
  });
});
