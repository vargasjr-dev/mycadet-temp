import assert from "node:assert/strict";
import { beforeAll, describe, expect, test } from "bun:test";

import { asConversation } from "../../__tests__/helpers/mock-conversation.js";
import { ensureConversationExists } from "../../persistence/conversation-crud.js";
import { initializeDb } from "../../persistence/db-init.js";

beforeAll(async () => {
  await initializeDb();
  // Every parent conversation the tests register in the in-memory store gets
  // a real row too, so any persistence the spawn path touches has its FK.
  for (const id of [
    "parent-conv-1",
    "parent-conv-role",
    "parent-conv-no-role",
    "parent-conv-silent",
    "parent-conv-visible",
    "spawn-mode-parent",
    "parent-conv-copy",
  ]) {
    ensureConversationExists(id, "cadet");
  }
});

import {
  clearConversations,
  setConversation,
} from "../../daemon/conversation-registry.js";
import type { Message } from "../../providers/types.js";
import { getSubagentManager } from "../../subagent/manager.js";
import { SUBAGENT_ROLE_REGISTRY } from "../../subagent/types.js";
import { executeSubagentSpawn } from "./spawn.js";

// ── Shared helpers ──────────────────────────────────────────────────

function makeContext(
  conversationId: string,
  extras: Record<string, unknown> = {},
) {
  return {
    workingDir: "/tmp",
    conversationId,
    trustClass: "guardian" as const,
    ...extras,
  } satisfies import("../types.js").ToolContext;
}

const FAKE_PARENT_MESSAGES: Message[] = [
  {
    role: "user",
    content: [{ type: "text", text: "Hello from parent" }],
  },
  {
    role: "assistant",
    content: [{ type: "text", text: "Hello! How can I help?" }],
  },
];

describe("subagent_spawn fork parameter", () => {
  test("fork: true passes parent context to manager", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);

    let capturedConfig: Record<string, unknown> | undefined;
    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "fork-subagent-id";
    };

    // Populate the store with a fake parent conversation.
    clearConversations();
    setConversation(
      "parent-conv-1",
      asConversation({
        messages: FAKE_PARENT_MESSAGES,
        getCurrentSystemPrompt: () => "You are a helpful assistant.",
      }),
    );

    try {
      const result = await executeSubagentSpawn(
        {
          label: "Fork task",
          objective: "Summarize our discussion",
          fork: true,
        },
        makeContext("parent-conv-1", { sendToClient: () => {} }),
      );

      expect(result.isError).toBe(false);
      expect(capturedConfig).toBeDefined();
      expect(capturedConfig!.fork).toBe(true);
      expect(capturedConfig!.parentMessages).toEqual(FAKE_PARENT_MESSAGES);
      expect(capturedConfig!.parentSystemPrompt).toBe(
        "You are a helpful assistant.",
      );
      expect(capturedConfig!.parentConversationId).toBe("parent-conv-1");

      // Verify the response includes isFork
      const parsed = JSON.parse(result.content);
      expect(parsed.isFork).toBe(true);
      expect(parsed.subagentId).toBe("fork-subagent-id");
      expect(parsed.status).toBe("pending");
      expect(parsed.message).toContain("Forked subagent");
    } finally {
      manager.spawn = originalSpawn;
      clearConversations();
    }
  });

  test.each(["researcher", "builder"])(
    "fork: true honors role %s",
    async (role) => {
      const manager = getSubagentManager();
      const originalSpawn = manager.spawn.bind(manager);

      let capturedConfig: Record<string, unknown> | undefined;
      manager.spawn = async (config: Record<string, unknown>) => {
        capturedConfig = config;
        return "fork-role-id";
      };

      clearConversations();
      setConversation(
        "parent-conv-role",
        asConversation({
          messages: FAKE_PARENT_MESSAGES,
          getCurrentSystemPrompt: () => "Parent prompt.",
        }),
      );

      try {
        const result = await executeSubagentSpawn(
          {
            label: "Fork with role",
            objective: "Do something",
            fork: true,
            role,
          },
          makeContext("parent-conv-role", { sendToClient: () => {} }),
        );

        expect(result.isError).toBe(false);
        expect(capturedConfig).toBeDefined();
        // The manager applies the type's allowlist to a fork like any other
        // spawn, so a read-only fork really is read-only.
        expect(capturedConfig!.role).toBe(role);
        expect(capturedConfig!.fork).toBe(true);
        expect(JSON.parse(result.content).role).toBe(role);
      } finally {
        manager.spawn = originalSpawn;
        clearConversations();
      }
    },
  );

  test("a fork that names no role keeps the parent's tool surface", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);

    let capturedConfig: Record<string, unknown> | undefined;
    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "fork-no-role-id";
    };

    clearConversations();
    setConversation(
      "parent-conv-no-role",
      asConversation({
        messages: FAKE_PARENT_MESSAGES,
        getCurrentSystemPrompt: () => "Parent prompt.",
      }),
    );

    try {
      const result = await executeSubagentSpawn(
        {
          label: "Plain fork",
          objective: "Do something",
          fork: true,
        },
        makeContext("parent-conv-no-role", { sendToClient: () => {} }),
      );

      expect(result.isError).toBe(false);
      // No role resolves to builder, which declares no allowlist, so the fork
      // keeps the full surface described by the system prompt it inherits.
      expect(capturedConfig!.role).toBe("builder");
      expect(SUBAGENT_ROLE_REGISTRY.builder.allowedTools).toBeUndefined();
      expect(JSON.parse(result.content).role).toBe("builder");
    } finally {
      manager.spawn = originalSpawn;
      clearConversations();
    }
  });

  test("fork: true defaults sendResultToUser to false", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);

    let capturedConfig: Record<string, unknown> | undefined;
    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "fork-silent-id";
    };

    clearConversations();
    setConversation(
      "parent-conv-silent",
      asConversation({
        messages: FAKE_PARENT_MESSAGES,
        getCurrentSystemPrompt: () => "Parent prompt.",
      }),
    );

    try {
      // No send_result_to_user specified — fork should default to false
      const result = await executeSubagentSpawn(
        {
          label: "Silent fork",
          objective: "Internal processing",
          fork: true,
        },
        makeContext("parent-conv-silent", { sendToClient: () => {} }),
      );

      expect(result.isError).toBe(false);
      expect(capturedConfig).toBeDefined();
      expect(capturedConfig!.sendResultToUser).toBe(false);
    } finally {
      manager.spawn = originalSpawn;
      clearConversations();
    }
  });

  test("fork: true with explicit send_result_to_user: true preserves it", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);

    let capturedConfig: Record<string, unknown> | undefined;
    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "fork-visible-id";
    };

    clearConversations();
    setConversation(
      "parent-conv-visible",
      asConversation({
        messages: FAKE_PARENT_MESSAGES,
        getCurrentSystemPrompt: () => "Parent prompt.",
      }),
    );

    try {
      const result = await executeSubagentSpawn(
        {
          label: "Visible fork",
          objective: "Share with user",
          fork: true,
          send_result_to_user: true,
        },
        makeContext("parent-conv-visible", { sendToClient: () => {} }),
      );

      expect(result.isError).toBe(false);
      expect(capturedConfig).toBeDefined();
      expect(capturedConfig!.sendResultToUser).toBe(true);
    } finally {
      manager.spawn = originalSpawn;
      clearConversations();
    }
  });

  test("fork: false / omitted behaves identically to current behavior", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);

    // Test with fork: false
    let capturedConfig: Record<string, unknown> | undefined;
    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "regular-subagent-id";
    };

    try {
      const result = await executeSubagentSpawn(
        {
          label: "Regular task",
          objective: "Do something",
          fork: false,
          role: "researcher",
          context: "Some context",
        },
        makeContext("regular-conv-1", { sendToClient: () => {} }),
      );

      expect(result.isError).toBe(false);
      expect(capturedConfig).toBeDefined();
      // Should NOT have fork fields
      expect(capturedConfig!.fork).toBeUndefined();
      expect(capturedConfig!.parentMessages).toBeUndefined();
      expect(capturedConfig!.parentSystemPrompt).toBeUndefined();
      // Should have role
      expect(capturedConfig!.role).toBe("researcher");
      // Should have regular sendResultToUser default (true)
      expect(capturedConfig!.sendResultToUser).toBe(true);
      expect(capturedConfig!.context).toBe("Some context");

      // Response should NOT include isFork
      const parsed = JSON.parse(result.content);
      expect(parsed.isFork).toBeUndefined();
      expect(parsed.message).toContain("spawned");
      expect(parsed.message).not.toContain("Forked");
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("fork omitted behaves like fork: false", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);

    let capturedConfig: Record<string, unknown> | undefined;
    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "omitted-fork-id";
    };

    try {
      const result = await executeSubagentSpawn(
        {
          label: "No fork field",
          objective: "Standard task",
        },
        makeContext("no-fork-conv", { sendToClient: () => {} }),
      );

      expect(result.isError).toBe(false);
      expect(capturedConfig).toBeDefined();
      expect(capturedConfig!.fork).toBeUndefined();
      expect(capturedConfig!.parentMessages).toBeUndefined();
      expect(capturedConfig!.parentSystemPrompt).toBeUndefined();
      expect(capturedConfig!.sendResultToUser).toBe(true);

      const parsed = JSON.parse(result.content);
      expect(parsed.isFork).toBeUndefined();
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  // Spawn mode is what makes delegated LLM spend separable: every variety
  // emits under `llm_call_site = "subagentSpawn"`, so the mode declared here
  // is the only thing distinguishing a fresh spawn from a context-inheriting
  // fork downstream.
  test("declares spawnMode 'fork' for a forked spawn", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);

    let capturedConfig: Record<string, unknown> | undefined;
    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "fork-mode-id";
    };

    clearConversations();
    setConversation(
      "spawn-mode-parent",
      asConversation({
        messages: FAKE_PARENT_MESSAGES,
        getCurrentSystemPrompt: () => "You are a helpful assistant.",
      }),
    );

    try {
      await executeSubagentSpawn(
        { label: "Forked", objective: "Continue", fork: true },
        makeContext("spawn-mode-parent", { sendToClient: () => {} }),
      );

      expect(capturedConfig!.spawnMode).toBe("fork");
    } finally {
      manager.spawn = originalSpawn;
      clearConversations();
    }
  });

  test("declares spawnMode 'regular' for a non-forked spawn", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);

    let capturedConfig: Record<string, unknown> | undefined;
    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "regular-mode-id";
    };

    try {
      await executeSubagentSpawn(
        { label: "Plain", objective: "Do work", role: "researcher" },
        makeContext("spawn-mode-conv", { sendToClient: () => {} }),
      );

      expect(capturedConfig!.spawnMode).toBe("regular");
      // Role and spawn mode are orthogonal dimensions, both are recorded.
      expect(capturedConfig!.role).toBe("researcher");
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("error when parent conversation cannot be resolved", async () => {
    // Empty store — findConversation will return undefined.
    clearConversations();

    const result = await executeSubagentSpawn(
      {
        label: "Orphan fork",
        objective: "Should fail",
        fork: true,
      },
      makeContext("nonexistent-parent", { sendToClient: () => {} }),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Cannot fork");
    expect(result.content).toContain(
      "parent conversation could not be resolved",
    );
  });

  test("threads context.toolUseId into config as parentToolUseId", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);

    let capturedConfig: Record<string, unknown> | undefined;
    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "tool-use-id-subagent";
    };

    try {
      const result = await executeSubagentSpawn(
        {
          label: "Stamped task",
          objective: "Do something",
        },
        makeContext("tool-use-conv", {
          sendToClient: () => {},
          toolUseId: "toolu_123",
        }),
      );

      expect(result.isError).toBe(false);
      expect(capturedConfig).toBeDefined();
      expect(capturedConfig!.parentToolUseId).toBe("toolu_123");
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("omits parentToolUseId when no toolUseId is in context", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);

    let capturedConfig: Record<string, unknown> | undefined;
    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "no-tool-use-id-subagent";
    };

    try {
      const result = await executeSubagentSpawn(
        {
          label: "Unstamped task",
          objective: "Do something",
        },
        makeContext("no-tool-use-conv", { sendToClient: () => {} }),
      );

      expect(result.isError).toBe(false);
      expect(capturedConfig).toBeDefined();
      expect(capturedConfig!.parentToolUseId).toBeUndefined();
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("fork: true shallow copies parent messages", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);

    const originalMessages = [...FAKE_PARENT_MESSAGES];
    let capturedConfig: Record<string, unknown> | undefined;
    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "copy-check-id";
    };

    clearConversations();
    setConversation(
      "parent-conv-copy",
      asConversation({
        messages: originalMessages,
        getCurrentSystemPrompt: () => "Prompt.",
      }),
    );

    try {
      await executeSubagentSpawn(
        {
          label: "Copy check",
          objective: "Test",
          fork: true,
        },
        makeContext("parent-conv-copy", { sendToClient: () => {} }),
      );

      const passedMessages = capturedConfig?.parentMessages;
      assert(passedMessages);
      // Should be a different array reference (shallow copy via spread)
      expect(passedMessages).not.toBe(originalMessages);
      // But same content
      expect(passedMessages).toEqual(originalMessages);
    } finally {
      manager.spawn = originalSpawn;
      clearConversations();
    }
  });
});
