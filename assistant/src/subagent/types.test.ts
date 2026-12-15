import { describe, expect, test } from "bun:test";

import { READ_ONLY_ALLOWED_TOOLS } from "../daemon/conversation-tool-setup.js";
import { notifyParentTool } from "../tools/subagent/notify-parent.js";
import { explicitTools } from "../tools/tool-manifest.js";
import type { SubagentRole } from "./types.js";
import {
  SUBAGENT_LIMITS,
  SUBAGENT_ROLE_REGISTRY,
  type SubagentConfig,
  type SubagentState,
  TERMINAL_STATUSES,
} from "./types.js";
import { findUnknownAllowlistTools } from "./validate-allowlists.js";

describe("SubagentStatus terminal states", () => {
  test("completed, failed, and aborted are terminal", () => {
    expect(TERMINAL_STATUSES.has("completed")).toBe(true);
    expect(TERMINAL_STATUSES.has("failed")).toBe(true);
    expect(TERMINAL_STATUSES.has("aborted")).toBe(true);
  });

  test("pending, running, and awaiting_input are NOT terminal", () => {
    expect(TERMINAL_STATUSES.has("pending")).toBe(false);
    expect(TERMINAL_STATUSES.has("running")).toBe(false);
    expect(TERMINAL_STATUSES.has("awaiting_input")).toBe(false);
  });
});

describe("SUBAGENT_LIMITS", () => {
  test("has expected defaults", () => {
    expect(SUBAGENT_LIMITS.maxDepth).toBe(1);
  });
});

describe("SubagentConfig type shape", () => {
  test("can create a valid config object", () => {
    const config: SubagentConfig = {
      id: "test-id",
      parentConversationId: "parent-id",
      label: "Test subagent",
      objective: "Do something",
    };
    expect(config.id).toBe("test-id");
    expect(config.context).toBeUndefined();
    expect(config.systemPromptOverride).toBeUndefined();
  });

  test("supports optional fields", () => {
    const config: SubagentConfig = {
      id: "test-id",
      parentConversationId: "parent-id",
      label: "Test subagent",
      objective: "Do something",
      context: "Extra context",
      systemPromptOverride: "Custom prompt",
      preactivatedSkillIds: ["skill-1"],
    };
    expect(config.context).toBe("Extra context");
    expect(config.systemPromptOverride).toBe("Custom prompt");
    expect(config.preactivatedSkillIds).toEqual(["skill-1"]);
  });
});

describe("SubagentState type shape", () => {
  test("can create a valid state object", () => {
    const state: SubagentState = {
      config: {
        id: "test-id",
        parentConversationId: "parent-id",
        label: "Test",
        objective: "Do something",
      },
      status: "pending",
      conversationId: "conv-id",
      isFork: false,
      createdAt: Date.now(),
      usage: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    };
    expect(state.status).toBe("pending");
    expect(state.error).toBeUndefined();
    expect(state.startedAt).toBeUndefined();
    expect(state.completedAt).toBeUndefined();
  });
});

/** Union of every tool name referenced by any role allowlist. */
function allReferencedToolNames(): Set<string> {
  const names = new Set<string>();
  for (const config of Object.values(SUBAGENT_ROLE_REGISTRY)) {
    for (const tool of config.allowedTools ?? []) {
      names.add(tool);
    }
  }
  return names;
}

describe("findUnknownAllowlistTools", () => {
  test("returns [] when every referenced tool name is registered", () => {
    // A registered-name set that covers every allowlist entry yields no
    // unknowns — a fully-resolvable registry is a silent no-op.
    expect(findUnknownAllowlistTools(allReferencedToolNames())).toEqual([]);
  });

  test("flags an allowlist entry whose tool name is not registered", () => {
    // Simulate a tool rename that left the allowlists stale: drop one real
    // name from the registered set and confirm exactly the roles that list it
    // are flagged — and nothing else.
    const registered = allReferencedToolNames();
    registered.delete("web_search");

    const unknown = findUnknownAllowlistTools(registered);
    expect(unknown.length).toBeGreaterThan(0);
    expect(unknown.every((u) => u.tool === "web_search")).toBe(true);

    const flaggedRoles = unknown.map((u) => u.role).sort();
    const expectedRoles = Object.entries(SUBAGENT_ROLE_REGISTRY)
      .filter(([, config]) => config.allowedTools?.includes("web_search"))
      .map(([role]) => role)
      .sort();
    expect(flaggedRoles).toEqual(expectedRoles);
  });

  test("a role that imposes no filter contributes no entries", () => {
    // The builder declares no allowlist, so even against an empty registry it
    // has nothing that could fail to resolve.
    const unknown = findUnknownAllowlistTools(new Set());
    expect(unknown.some((u) => u.role === "builder")).toBe(false);
    // Every allowlisted role's entries are all flagged against an empty registry.
    expect(unknown.length).toBeGreaterThan(0);
    expect(unknown.some((u) => u.role === "advisor")).toBe(true);
  });

  test("every allowlisted core tool name is a real registered tool", () => {
    // What the boot-time check does, minus standing up the registry: a name
    // that resolves to nothing costs the role that tool in silence. In
    // particular `skill_execute` has to exist, or a role's preactivated
    // skills project tools it can never call.
    const registeredNames = new Set([
      ...explicitTools.map((tool) => tool.name),
      // Registered with the subagent skill rather than the core manifest.
      notifyParentTool.name,
    ]);
    expect(registeredNames.has("skill_execute")).toBe(true);
    const unresolved = [...allReferencedToolNames()].filter(
      (name) => !registeredNames.has(name),
    );
    expect(unresolved).toEqual([]);
  });
});

/** All roles defined in the SubagentRole union. */
const ALL_ROLES: SubagentRole[] = ["researcher", "builder", "advisor"];

describe("SUBAGENT_ROLE_REGISTRY", () => {
  test("covers all values in the SubagentRole union", () => {
    const registryKeys = Object.keys(SUBAGENT_ROLE_REGISTRY);
    expect(registryKeys.sort()).toEqual([...ALL_ROLES].sort());
    expect(registryKeys).toHaveLength(ALL_ROLES.length);
  });

  test("every role has a non-empty systemPromptPreamble", () => {
    for (const [_role, config] of Object.entries(SUBAGENT_ROLE_REGISTRY)) {
      expect(config.systemPromptPreamble.length).toBeGreaterThan(0);
    }
  });

  test("the read-only roles declare an explicit allowlist", () => {
    for (const role of ["researcher", "advisor"] as const) {
      expect(Array.isArray(SUBAGENT_ROLE_REGISTRY[role].allowedTools)).toBe(
        true,
      );
    }
    expect(
      SUBAGENT_ROLE_REGISTRY.researcher.allowedTools!.length,
    ).toBeGreaterThan(0);
  });

  test("builder declares no allowlist, so it keeps the parent's whole tool surface", () => {
    // The regression this guards: an explicit list is a ceiling. A builder
    // scoped to file/shell/web tools silently loses connectors, MCP tools,
    // browser and computer use, and everything else the parent can reach.
    expect(SUBAGENT_ROLE_REGISTRY.builder.allowedTools).toBeUndefined();
  });

  test("advisor is scoped to exactly the three read-only fact-checking tools", () => {
    expect(SUBAGENT_ROLE_REGISTRY.advisor.allowedTools).toEqual([
      "file_read",
      "file_list",
      "code_search",
    ]);
  });

  test("advisor cannot search memory or other conversations", () => {
    // `recall` searches memory, the personal knowledge base, and prior
    // conversations. The consult's documented contract is this conversation
    // plus what the advisor reads in the workspace, so the one tool that
    // reaches past it stays out.
    expect(SUBAGENT_ROLE_REGISTRY.advisor.allowedTools).not.toContain("recall");
    expect(SUBAGENT_ROLE_REGISTRY.advisor.systemPromptPreamble).toContain(
      "cannot see other conversations",
    );
  });

  test("every advisor tool is inside the runtime's owner-gated read-only set", () => {
    // The advisor spawn sets `denySideEffectTools`, so a name outside
    // READ_ONLY_ALLOWED_TOOLS is admitted by the role and then refused at
    // dispatch: the model would be shown a tool it cannot run. Keeping the
    // allowlist a subset is what makes the two gates agree.
    for (const name of SUBAGENT_ROLE_REGISTRY.advisor.allowedTools!) {
      expect(READ_ONLY_ALLOWED_TOOLS.has(name)).toBe(true);
    }
  });

  test("advisor is read-only: nothing write-capable, no shell, no skill execution", () => {
    // The consult is a judgment call, not work: the advisor must never be able
    // to act on the workspace or persist output of its own.
    const tools = SUBAGENT_ROLE_REGISTRY.advisor.allowedTools!;
    for (const forbidden of [
      "bash",
      "host_bash",
      "file_write",
      "file_edit",
      "skill_execute",
      "web_fetch",
      "recall",
    ]) {
      expect(tools).not.toContain(forbidden);
    }
  });

  test("researcher preamble discourages slicing without instructing whole-file reads", () => {
    const preamble = SUBAGENT_ROLE_REGISTRY.researcher.systemPromptPreamble;
    // `file_read` takes no default line limit and its results skip result-time
    // spooling, so a whole-file instruction puts full bodies on every LLM call
    // for the rest of the turn. Keep the anti-slicing guidance without it.
    expect(preamble.toLowerCase()).not.toContain("read whole files");
    expect(preamble).toContain("one pass rather than many small slices");
  });

  test("advisor preamble states it can verify facts but cannot change anything", () => {
    const preamble = SUBAGENT_ROLE_REGISTRY.advisor.systemPromptPreamble;
    expect(preamble).toContain("read and search the files");
    expect(preamble).toContain("cannot change anything");
    expect(preamble).not.toContain("no tools");
  });

  test("SubagentRole type includes advisor", () => {
    const advisor: SubagentRole = "advisor";
    expect(SUBAGENT_ROLE_REGISTRY[advisor]).toBeDefined();
  });

  test('every allowlisted background role includes "notify_parent"', () => {
    // Mid-run reporting only means something for a run with milestones. A
    // consult answers one question once, and its whole output is the guidance
    // in its terminal notification, so the advisor intentionally has no
    // notify_parent: a half-formed opinion pushed into the parent mid-consult
    // is noise, and writing into the parent is a side effect the advisor's
    // read-only gate exists to refuse.
    expect(SUBAGENT_ROLE_REGISTRY.researcher.allowedTools).toContain(
      "notify_parent",
    );
    expect(SUBAGENT_ROLE_REGISTRY.advisor.allowedTools).not.toContain(
      "notify_parent",
    );
  });

  test('the scoped tool-using role includes "skill_execute" so preactivated skills work', () => {
    // Without it, `preactivatedSkillIds` is a silent no-op for the role: the
    // skill loads and none of its tools can be reached. Only an allowlisted
    // role can lose it.
    expect(SUBAGENT_ROLE_REGISTRY.researcher.allowedTools).toContain(
      "skill_execute",
    );
  });

  test('researcher includes "recall" for local information access', () => {
    const tools = SUBAGENT_ROLE_REGISTRY.researcher.allowedTools!;
    expect(tools).toContain("recall");
  });

  test("researcher is read-only: no shell, no file writes", () => {
    const tools = SUBAGENT_ROLE_REGISTRY.researcher.allowedTools!;
    expect(tools).not.toContain("bash");
    expect(tools).not.toContain("host_bash");
    expect(tools).not.toContain("file_write");
    expect(tools).not.toContain("file_edit");
  });

  test("researcher can search and enumerate as well as read", () => {
    const tools = SUBAGENT_ROLE_REGISTRY.researcher.allowedTools!;
    expect(tools).toContain("code_search");
    expect(tools).toContain("file_list");
    expect(tools).toContain("web_search");
    expect(tools).toContain("web_fetch");
  });

  test("researcher preamble carries the read-only investigation contract", () => {
    const preamble = SUBAGENT_ROLE_REGISTRY.researcher.systemPromptPreamble;
    expect(preamble).toContain("Root cause");
    expect(preamble).toContain("Evidence");
    expect(preamble).toContain("notify_parent");
    expect(preamble).toContain("code_search");
    expect(preamble).toContain("no shell");
  });

  test("builder preamble states it can write, run commands, and reach the parent's other tools", () => {
    const preamble = SUBAGENT_ROLE_REGISTRY.builder.systemPromptPreamble;
    expect(preamble).toContain("edit files");
    expect(preamble).toContain("shell commands");
    expect(preamble).toContain("any other tool the parent conversation can");
  });

  test("builder preamble requires self-verification and a change report", () => {
    const preamble = SUBAGENT_ROLE_REGISTRY.builder.systemPromptPreamble;
    expect(preamble).toContain("verify");
    expect(preamble).toContain("files you touched");
  });

  test("no role references the old memory_recall tool name", () => {
    for (const [_role, config] of Object.entries(SUBAGENT_ROLE_REGISTRY)) {
      if (config.allowedTools !== undefined) {
        expect(config.allowedTools).not.toContain("memory_recall");
      }
    }
  });

  test("every role has empty skillIds (no skill preactivation)", () => {
    for (const [_role, config] of Object.entries(SUBAGENT_ROLE_REGISTRY)) {
      expect(config.skillIds).toEqual([]);
    }
  });
});
