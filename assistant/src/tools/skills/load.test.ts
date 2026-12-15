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
const echoCommand = mock<MockRunFn>((command: string, workingDir: string) => {
  runInlineCommandCalls.push({ command, workingDir });
  return Promise.resolve({
    output: `result of: ${command}`,
    ok: true,
  });
});

let mockRunInlineCommand = echoCommand;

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
  options?: { includes?: string[] },
): void {
  const skillDir = join(TEST_DIR, "skills", skillId);
  mkdirSync(skillDir, { recursive: true });

  let frontmatter = `---\nname: "${name}"\ndescription: "${description}"`;
  if (options?.includes && options.includes.length > 0) {
    frontmatter += `\nmetadata:\n  cadet:\n    includes:\n`;
    for (const inc of options.includes) {
      frontmatter += `      - "${inc}"\n`;
    }
  }
  frontmatter += `\n---\n\n`;

  writeFileSync(join(skillDir, "SKILL.md"), `${frontmatter}${body}\n`);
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

describe("inline commands", () => {
  beforeEach(() => {
    mkdirSync(join(TEST_DIR, "skills"), { recursive: true });
    runInlineCommandCalls.length = 0;
    mockAutoInstall.mockReset();
    mockAutoInstall.mockImplementation(() => Promise.resolve(false));

    mockRunInlineCommand = echoCommand;
  });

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

  describe("skill_load inline command expansion for included skills", () => {
    // ── Single inline-command child ──────────────────────────────────────

    describe("single inline-command child", () => {
      test("included child with inline commands gets tokens expanded", async () => {
        writeInlineSkill(
          "child-dynamic",
          "Child Dynamic",
          "A child with inline commands",
          'Current env: !`echo "production"`',
        );
        writeInlineSkill(
          "parent-skill",
          "Parent Skill",
          "A parent that includes a dynamic child",
          "Parent body content.",
          { includes: ["child-dynamic"] },
        );

        const result = await executeSkillLoad({ skill: "parent-skill" });
        expect(result.isError).toBe(false);
        // The child's inline command should be expanded
        expect(result.content).toContain(
          '<inline_skill_command index="0">result of: echo "production"</inline_skill_command>',
        );
        // The raw token should not appear
        expect(result.content).not.toContain('!`echo "production"`');
        // Parent body should still be present
        expect(result.content).toContain("Parent body content.");
      });

      test("passes conversation working directory to child inline command runner", async () => {
        writeInlineSkill(
          "child-cwd",
          "Child CWD",
          "Check cwd forwarding",
          "Info: !`pwd`",
        );
        writeInlineSkill(
          "parent-cwd",
          "Parent CWD",
          "Parent for cwd test",
          "Parent body.",
          { includes: ["child-cwd"] },
        );

        const workingDir = "/my/project/root";
        await executeSkillLoad({ skill: "parent-cwd" }, workingDir);
        expect(runInlineCommandCalls.length).toBeGreaterThanOrEqual(1);
        const pwdCall = runInlineCommandCalls.find((c) => c.command === "pwd");
        expect(pwdCall).toBeDefined();
        expect(pwdCall!.workingDir).toBe(workingDir);
      });
    });

    // ── Multiple children: mixed inline and static ───────────────────────

    describe("multiple children with mixed bodies", () => {
      test("renders inline commands in dynamic children while leaving static children unchanged", async () => {
        writeInlineSkill(
          "child-static",
          "Static Child",
          "A static child",
          "Just plain static content.",
        );
        writeInlineSkill(
          "child-dynamic-a",
          "Dynamic Child A",
          "Dynamic child A",
          "Version: !`echo v1`",
        );
        writeInlineSkill(
          "child-dynamic-b",
          "Dynamic Child B",
          "Dynamic child B",
          "Host: !`hostname`",
        );
        writeInlineSkill(
          "parent-mixed",
          "Parent Mixed",
          "Parent with mixed children",
          "Root body content.",
          { includes: ["child-static", "child-dynamic-a", "child-dynamic-b"] },
        );

        const result = await executeSkillLoad({ skill: "parent-mixed" });
        expect(result.isError).toBe(false);

        // Static child should appear unchanged
        expect(result.content).toContain("Just plain static content.");

        // Dynamic child A should have its token expanded
        expect(result.content).toContain(
          '<inline_skill_command index="0">result of: echo v1</inline_skill_command>',
        );
        expect(result.content).not.toContain("!`echo v1`");

        // Dynamic child B should have its token expanded
        expect(result.content).toContain(
          '<inline_skill_command index="0">result of: hostname</inline_skill_command>',
        );
        expect(result.content).not.toContain("!`hostname`");
      });

      test("preserves include ordering in output", async () => {
        writeInlineSkill(
          "child-first",
          "First Child",
          "First child",
          "First body.",
        );
        writeInlineSkill(
          "child-second",
          "Second Child",
          "Second child",
          "Data: !`echo second`",
        );
        writeInlineSkill(
          "child-third",
          "Third Child",
          "Third child",
          "Third body.",
        );
        writeInlineSkill(
          "parent-ordered",
          "Parent Ordered",
          "Parent with ordered includes",
          "Root.",
          { includes: ["child-first", "child-second", "child-third"] },
        );

        const result = await executeSkillLoad({ skill: "parent-ordered" });
        expect(result.isError).toBe(false);

        // Verify ordering: first appears before second, second before third
        const firstIdx = result.content.indexOf(
          "--- Included Skill: First Child",
        );
        const secondIdx = result.content.indexOf(
          "--- Included Skill: Second Child",
        );
        const thirdIdx = result.content.indexOf(
          "--- Included Skill: Third Child",
        );
        expect(firstIdx).toBeGreaterThan(-1);
        expect(secondIdx).toBeGreaterThan(-1);
        expect(thirdIdx).toBeGreaterThan(-1);
        expect(firstIdx).toBeLessThan(secondIdx);
        expect(secondIdx).toBeLessThan(thirdIdx);
      });
    });

    // ── Child render failures are isolated ───────────────────────────────

    describe("child render failure isolation", () => {
      test("a failing child command renders a stub without corrupting siblings", async () => {
        mockRunInlineCommand = mock<MockRunFn>(
          (command: string, workingDir: string) => {
            runInlineCommandCalls.push({ command, workingDir });
            // The "bad-cmd" command fails; others succeed
            if (command === "bad-cmd") {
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

        writeInlineSkill(
          "child-ok",
          "OK Child",
          "Successful child",
          "Info: !`echo success`",
        );
        writeInlineSkill(
          "child-fail",
          "Failing Child",
          "Failing child",
          "Data: !`bad-cmd`",
        );
        writeInlineSkill(
          "child-ok-too",
          "Also OK Child",
          "Another successful child",
          "More: !`echo also-ok`",
        );
        writeInlineSkill(
          "parent-isolated",
          "Parent Isolated",
          "Tests failure isolation",
          "Root content.",
          { includes: ["child-ok", "child-fail", "child-ok-too"] },
        );

        const result = await executeSkillLoad({ skill: "parent-isolated" });
        expect(result.isError).toBe(false);

        // OK child's command should be expanded successfully
        expect(result.content).toContain(
          '<inline_skill_command index="0">result of: echo success</inline_skill_command>',
        );

        // Failing child's command should show a failure stub
        expect(result.content).toContain(
          '<inline_skill_command index="0">[inline command unavailable: command failed]</inline_skill_command>',
        );

        // Also-OK child's command should be expanded successfully
        expect(result.content).toContain(
          '<inline_skill_command index="0">result of: echo also-ok</inline_skill_command>',
        );

        // Root content should be intact
        expect(result.content).toContain("Root content.");
      });

      test("a child with mixed success/failure renders both correctly", async () => {
        mockRunInlineCommand = mock<MockRunFn>(
          (command: string, workingDir: string) => {
            runInlineCommandCalls.push({ command, workingDir });
            // Fail the second command within this child
            if (command === "fail-me") {
              return Promise.resolve({
                output: "timed out",
                ok: false,
                failureReason: "timeout",
              });
            }
            return Promise.resolve({
              output: `result of: ${command}`,
              ok: true,
            });
          },
        );

        writeInlineSkill(
          "child-mixed-cmds",
          "Mixed Commands Child",
          "Child with mixed results",
          "A: !`echo ok` B: !`fail-me` C: !`echo fine`",
        );
        writeInlineSkill(
          "parent-mixed-child",
          "Parent Mixed Child",
          "Parent with mixed-result child",
          "Root.",
          { includes: ["child-mixed-cmds"] },
        );

        const result = await executeSkillLoad({ skill: "parent-mixed-child" });
        expect(result.isError).toBe(false);

        // First and third succeed
        expect(result.content).toContain(
          '<inline_skill_command index="0">result of: echo ok</inline_skill_command>',
        );
        expect(result.content).toContain(
          '<inline_skill_command index="2">result of: echo fine</inline_skill_command>',
        );
        // Second fails with timeout stub
        expect(result.content).toContain(
          '<inline_skill_command index="1">[inline command unavailable: command timed out]</inline_skill_command>',
        );
      });

      test("render exception in one child does not prevent sibling rendering", async () => {
        // Simulate a child whose renderInlineCommands call throws an exception
        mockRunInlineCommand = mock<MockRunFn>(
          (command: string, workingDir: string) => {
            runInlineCommandCalls.push({ command, workingDir });
            if (command === "crash-cmd") {
              // Simulate a throw inside the runner
              throw new Error("Simulated runner crash");
            }
            return Promise.resolve({
              output: `result of: ${command}`,
              ok: true,
            });
          },
        );

        writeInlineSkill(
          "child-crash",
          "Crashing Child",
          "Child that crashes",
          "Data: !`crash-cmd`",
        );
        writeInlineSkill(
          "child-healthy",
          "Healthy Child",
          "Healthy child",
          "Info: !`echo healthy`",
        );
        writeInlineSkill(
          "parent-crash-test",
          "Parent Crash Test",
          "Tests exception isolation",
          "Root body.",
          { includes: ["child-crash", "child-healthy"] },
        );

        const result = await executeSkillLoad({ skill: "parent-crash-test" });
        expect(result.isError).toBe(false);

        // The crashing child should fall back to raw body (the try/catch in
        // load.ts catches the exception and leaves the body unmodified)
        expect(result.content).toContain("--- Included Skill: Crashing Child");

        // The healthy child should still have its inline command expanded
        expect(result.content).toContain(
          '<inline_skill_command index="0">result of: echo healthy</inline_skill_command>',
        );

        // Root body intact
        expect(result.content).toContain("Root body.");
      });
    });

    // ── Root with inline + child with inline ──────────────────────────────

    describe("root and child both have inline commands", () => {
      test("both root and child inline commands are expanded", async () => {
        writeInlineSkill(
          "child-both",
          "Child Both",
          "Child with inline",
          "Child data: !`echo child-output`",
        );
        writeInlineSkill(
          "parent-both",
          "Parent Both",
          "Parent with inline",
          "Root data: !`echo root-output`",
          { includes: ["child-both"] },
        );

        const result = await executeSkillLoad({ skill: "parent-both" });
        expect(result.isError).toBe(false);

        // Root inline command expanded
        expect(result.content).toContain(
          '<inline_skill_command index="0">result of: echo root-output</inline_skill_command>',
        );
        // Child inline command expanded
        expect(result.content).toContain(
          '<inline_skill_command index="0">result of: echo child-output</inline_skill_command>',
        );
        // No raw tokens
        expect(result.content).not.toContain("!`echo root-output`");
        expect(result.content).not.toContain("!`echo child-output`");
      });
    });
  });
});
