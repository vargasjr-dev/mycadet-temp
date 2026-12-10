import { describe, expect, test } from "bun:test";

import { notifyParentTool } from "../tools/subagent/notify-parent.js";
import { explicitTools } from "../tools/tool-manifest.js";
import {
  SUBAGENT_LIMITS,
  type SubagentConfig,
  type SubagentState,
  TERMINAL_STATUSES,
} from "./types.js";
import { SUBAGENT_ROLE_REGISTRY } from "./types.js";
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
