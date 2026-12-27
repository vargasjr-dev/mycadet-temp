import assert from "node:assert/strict";
import { beforeAll, describe, expect, test } from "bun:test";

import { z } from "zod";

import { asConversation } from "../../__tests__/helpers/mock-conversation.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import {
  findTool,
  injectSubagent,
  makeContext,
} from "../../__tests__/helpers/subagent-tools.js";
import {
  clearConversations,
  setConversation,
} from "../../daemon/conversation-registry.js";
import {
  createConversation,
  setConversationInferenceProfile,
} from "../../persistence/conversation-crud.js";
import { ensureConversationExists } from "../../persistence/conversation-crud.js";
import { initializeDb } from "../../persistence/db-init.js";
import {
  type SubagentRecord,
  upsertSubagentRecord,
} from "../../persistence/subagent-store.js";
import type { Message } from "../../providers/types.js";
import {
  buildSubagentSystemPrompt,
  getSubagentManager,
  SubagentSpawnCancelledError,
} from "../../subagent/manager.js";
import { SUBAGENT_ROLE_REGISTRY } from "../../subagent/types.js";
import { executeSubagentSpawn } from "./spawn.js";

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

// ── Shared helpers ──────────────────────────────────────────────────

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
        loadedHistoryTrustClass: "guardian",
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
      expect(capturedConfig!.parentHistoryTrustClass).toBe("guardian");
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

// Seed the non-catalog inference profiles these tests exercise. The two model pins fall
// on either side of the catalog's tool-use verdict (`no-tool-model` is a
// catalog model declared `supportsToolUse: false`, `byok-unknown-model` is a
// model the catalog has never heard of). The catalog profiles (balanced,
// cost-optimized, quality-optimized) always resolve through the code catalog,
// so they need no seeding.
// Exported as a constant so a test that needs an extra `llm` key (a call-site
// pin, say) can re-seed the whole block and restore this baseline afterwards.
const BASE_LLM_CONFIG = {
  profiles: {
    disabled: { status: "disabled" },
    "no-tool-model": {
      provider: "openrouter",
      model: "minimax/minimax-01",
    },
    "byok-unknown-model": {
      provider: "openrouter",
      model: "acme/private-llm-9",
    },
  },
};
setConfig("llm", BASE_LLM_CONFIG);

beforeAll(() => {
  createConversation({ id: "sess-isolation" });
});

test("spawn tool has correct definition", () => {
  const def = findTool("subagent_spawn");
  expect(def).toBeDefined();
  expect(def.input_schema.required).toEqual(["label", "objective"]);
  expect(def.input_schema.properties.inference_profile).toBeDefined();
  expect(def.input_schema.properties.confirm_repeat.type).toBe("boolean");
});

test("spawn returns error when no sendToClient", async () => {
  const result = await executeSubagentSpawn(
    { label: "test", objective: "do something" },
    makeContext("sess-1"),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain("No client connected");
});

test("spawn returns error when missing label", async () => {
  const result = await executeSubagentSpawn(
    { objective: "do something" },
    makeContext("sess-1", { sendToClient: () => {} }),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain("required");
});

test("spawn returns error when missing objective", async () => {
  const result = await executeSubagentSpawn(
    { label: "test" },
    makeContext("sess-1", { sendToClient: () => {} }),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain("required");
});

test("spawn returns error when both label and objective missing", async () => {
  const result = await executeSubagentSpawn(
    {},
    makeContext("sess-1", { sendToClient: () => {} }),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain("required");
});

test("spawn rejects a non-string label instead of spawning with it", async () => {
  const result = await executeSubagentSpawn(
    { label: 42, objective: "do something" },
    makeContext("sess-schema", { sendToClient: () => {} }),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain('Invalid input for tool "subagent_spawn"');
  expect(result.content).toContain("label");
});

test("spawn treats explicit null label as missing (bespoke required error)", async () => {
  const result = await executeSubagentSpawn(
    { label: null, objective: "do something" },
    makeContext("sess-schema", { sendToClient: () => {} }),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain("required");
});

// ── Spawn success/failure paths ─────────────────────────────────────

describe("Subagent spawn success and failure", () => {
  test("spawn returns subagentId and pending status on success", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    manager.spawn = async () => "mock-subagent-id";

    try {
      const result = await executeSubagentSpawn(
        { label: "Research task", objective: "Find pricing data" },
        makeContext("sess-spawn-1", { sendToClient: () => {} }),
      );
      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.content);
      expect(parsed.subagentId).toBe("mock-subagent-id");
      expect(parsed.label).toBe("Research task");
      expect(parsed.status).toBe("pending");
      expect(parsed.message).toContain("spawned");
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("spawn returns error when manager.spawn throws", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    manager.spawn = async () => {
      throw new Error("Cannot spawn subagent: parent is itself a subagent");
    };

    try {
      const result = await executeSubagentSpawn(
        { label: "Nested spawn", objective: "Should fail" },
        makeContext("sess-spawn-2", { sendToClient: () => {} }),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Failed to spawn subagent");
      expect(result.content).toContain("parent is itself a subagent");
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("spawn hands the manager the turn signal", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedOpts: { signal?: AbortSignal } | undefined;
    manager.spawn = async (
      _config: unknown,
      _send: unknown,
      opts?: { signal?: AbortSignal },
    ) => {
      capturedOpts = opts;
      return "signal-subagent-id";
    };
    const controller = new AbortController();

    try {
      await executeSubagentSpawn(
        { label: "Signalled", objective: "Carry the signal" },
        makeContext("sess-spawn-signal", {
          sendToClient: () => {},
          signal: controller.signal,
        }),
      );
      // Setup is asynchronous, so the manager rechecks on both sides of it.
      expect(capturedOpts?.signal).toBe(controller.signal);
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("a spawn cancelled during setup is reported as a benign non-error", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    manager.spawn = async () => {
      throw new SubagentSpawnCancelledError();
    };

    try {
      const result = await executeSubagentSpawn(
        { label: "Stopped", objective: "Never runs" },
        makeContext("sess-spawn-cancelled", { sendToClient: () => {} }),
      );
      // Nothing went wrong and no child started, so this is not an error the
      // model should try to recover from.
      expect(result.isError).toBe(false);
      expect(result.content).toContain("was not spawned");
      expect(result.content).toContain("this turn was stopped");
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("a cancel during the manager's own setup reports cancelled, not pending", async () => {
    // The tool-level test above stubs `manager.spawn`; this one drives the
    // real one, because the branch under test is inside it: setup finishes,
    // the child is registered, and only then does the user's stop land.
    const manager = getSubagentManager();
    const subagentId = "sub-cancelled-mid-setup";
    const parentConversationId = "sess-spawn-midsetup";
    const controller = new AbortController();
    const originalSetUp = manager["setUpSubagent"];
    manager["setUpSubagent"] = async () => {
      injectSubagent(manager, subagentId, parentConversationId);
      controller.abort();
      return { subagentId, managed: manager["subagents"].get(subagentId)! };
    };

    try {
      const result = await executeSubagentSpawn(
        { label: "Stopped", objective: "Never runs" },
        makeContext(parentConversationId, {
          sendToClient: () => {},
          signal: controller.signal,
        }),
      );

      // The child is terminal, so the tool must not answer with a live one.
      expect(result.content).not.toContain("pending");
      expect(result.content).toContain("was not spawned");
      expect(result.isError).toBe(false);
      expect(manager["subagents"].get(subagentId)?.state.status).toBe(
        "aborted",
      );
    } finally {
      manager["setUpSubagent"] = originalSetUp;
    }
  });

  test("spawn passes context to manager", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> | undefined;

    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "ctx-subagent-id";
    };

    try {
      await executeSubagentSpawn(
        {
          label: "Context test",
          objective: "Do it",
          context: "Extra info here",
        },
        makeContext("sess-spawn-3", { sendToClient: () => {} }),
      );
      expect(capturedConfig).toBeDefined();
      expect(capturedConfig!.label).toBe("Context test");
      expect(capturedConfig!.objective).toBe("Do it");
      expect(capturedConfig!.context).toBe("Extra info here");
      expect(capturedConfig!.parentConversationId).toBe("sess-spawn-3");
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("spawn passes explicit inference_profile to manager over inherited override", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> | undefined;

    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "profile-subagent-id";
    };

    try {
      const result = await executeSubagentSpawn(
        {
          label: "Profile test",
          objective: "Do it with a chosen model profile",
          inference_profile: "quality-optimized",
        },
        makeContext("sess-spawn-profile", {
          sendToClient: () => {},
          overrideProfile: "balanced",
        }),
      );

      expect(result.isError).toBe(false);
      expect(capturedConfig).toBeDefined();
      expect(capturedConfig!.overrideProfile).toBe("quality-optimized");
      expect(capturedConfig!.forceOverrideProfile).toBe(true);
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("spawn passes no override, landing the child on the subagentSpawn default", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> | undefined;

    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "inherit-default-id";
    };

    try {
      const result = await executeSubagentSpawn(
        { label: "Inherit default", objective: "Do it" },
        makeContext("sess-inherit-default", {
          sendToClient: () => {},
          invokingCallSite: "mainAgent",
        }),
      );

      expect(result.isError).toBe(false);
      // No override travels with the spawn. The child runs its loop under
      // `callSite: "subagentSpawn"` and resolves that call site's own profile,
      // which also keeps its usage attribution off `conversation`.
      expect(capturedConfig!.overrideProfile).toBeUndefined();
      expect(capturedConfig!.forceOverrideProfile).toBeUndefined();
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("a non-main invoker's call-site default does not reach the child", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> | undefined;

    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "inherit-heartbeat-id";
    };

    try {
      const result = await executeSubagentSpawn(
        { label: "Heartbeat child", objective: "Do it" },
        makeContext("sess-inherit-heartbeat", {
          sendToClient: () => {},
          invokingCallSite: "heartbeatAgent",
        }),
      );

      expect(result.isError).toBe(false);
      // A subagent spawned from a heartbeat turn does not pick up
      // heartbeatAgent's cost-optimized default. Delegated work is priced by
      // where it runs, not by which call site happened to delegate it.
      expect(capturedConfig!.overrideProfile).toBeUndefined();
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("a per-turn override profile does not reach the child", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> | undefined;

    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "inherit-override-id";
    };

    try {
      const result = await executeSubagentSpawn(
        { label: "Override child", objective: "Do it" },
        makeContext("sess-inherit-override", {
          sendToClient: () => {},
          invokingCallSite: "mainAgent",
          overrideProfile: "quality-optimized",
        }),
      );

      expect(result.isError).toBe(false);
      // A profile switched mid-conversation is a choice about that
      // conversation, not about the work it delegates, so it stops at the
      // spawn boundary.
      expect(capturedConfig!.overrideProfile).toBeUndefined();
      expect(capturedConfig!.forceOverrideProfile).toBeUndefined();
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("spawn still forces an explicit inference_profile over the invoker default", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> | undefined;

    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "inherit-explicit-id";
    };

    try {
      const result = await executeSubagentSpawn(
        {
          label: "Explicit child",
          objective: "Do it",
          inference_profile: "cost-optimized",
        },
        makeContext("sess-inherit-explicit", {
          sendToClient: () => {},
          invokingCallSite: "mainAgent",
        }),
      );

      expect(result.isError).toBe(false);
      expect(capturedConfig!.overrideProfile).toBe("cost-optimized");
      expect(capturedConfig!.forceOverrideProfile).toBe(true);
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("spawn returns error for unknown inference_profile", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let spawnCalled = false;

    manager.spawn = async () => {
      spawnCalled = true;
      return "profile-subagent-id";
    };

    try {
      const result = await executeSubagentSpawn(
        {
          label: "Bad profile",
          objective: "Do it",
          inference_profile: "does-not-exist",
        },
        makeContext("sess-spawn-bad-profile", { sendToClient: () => {} }),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        'Inference profile "does-not-exist" is not defined',
      );
      expect(spawnCalled).toBe(false);
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("spawn returns error for disabled inference_profile", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let spawnCalled = false;

    manager.spawn = async () => {
      spawnCalled = true;
      return "profile-subagent-id";
    };

    try {
      const result = await executeSubagentSpawn(
        {
          label: "Disabled profile",
          objective: "Do it",
          inference_profile: "disabled",
        },
        makeContext("sess-spawn-disabled-profile", {
          sendToClient: () => {},
        }),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        'Inference profile "disabled" is disabled',
      );
      expect(spawnCalled).toBe(false);
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("spawn handles non-Error throws gracefully", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    manager.spawn = async () => {
      throw "string error";
    };

    try {
      const result = await executeSubagentSpawn(
        { label: "Bad spawn", objective: "Fail oddly" },
        makeContext("sess-spawn-4", { sendToClient: () => {} }),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Failed to spawn subagent");
      expect(result.content).toContain("string error");
    } finally {
      manager.spawn = originalSpawn;
    }
  });
});

// ── Profile isolation ───────────────────────────────────────────────

describe("Subagent spawn profile isolation", () => {
  /** Capture the config `executeSubagentSpawn` hands the manager. */
  async function spawnCapturingConfig(
    input: Record<string, unknown>,
    contextExtras: Record<string, unknown> = {},
  ): Promise<{
    result: { content: string; isError: boolean };
    config: Record<string, unknown>;
  }> {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> = {};
    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "isolation-subagent-id";
    };
    try {
      const result = await executeSubagentSpawn(
        input,
        makeContext("sess-isolation", {
          sendToClient: () => {},
          ...contextExtras,
        }),
      );
      return { result, config: capturedConfig };
    } finally {
      setConversationInferenceProfile("sess-isolation", null);
      manager.spawn = originalSpawn;
    }
  }

  test("keeps the conversation-pinned profile away from the child", async () => {
    setConversationInferenceProfile("sess-isolation", "quality-optimized");
    const { config } = await spawnCapturingConfig({
      label: "Pinned parent",
      objective: "Do it",
    });
    // No override travels with the spawn, which is what lands the child on
    // the subagentSpawn call site's own profile while leaving usage
    // attribution on `call_site` instead of reporting a pin nobody set.
    expect(config.overrideProfile).toBeUndefined();
    expect(config.forceOverrideProfile).toBeUndefined();
  });

  test("keeps the per-turn override profile away from the child", async () => {
    const { config } = await spawnCapturingConfig(
      { label: "Override parent", objective: "Do it" },
      { invokingCallSite: "mainAgent", overrideProfile: "quality-optimized" },
    );
    expect(config.overrideProfile).toBeUndefined();
  });

  test("still honors an explicit inference_profile", async () => {
    setConversationInferenceProfile("sess-isolation", "cost-optimized");
    const { result, config } = await spawnCapturingConfig({
      label: "Explicit",
      objective: "Do it",
      inference_profile: "quality-optimized",
    });
    expect(config.overrideProfile).toBe("quality-optimized");
    expect(config.forceOverrideProfile).toBe(true);
    expect(JSON.parse(result.content).note).toBeUndefined();
  });

  test("falls back with a note when the catalog denies tool use", async () => {
    const { result, config } = await spawnCapturingConfig({
      label: "No tools",
      objective: "Do it",
      inference_profile: "no-tool-model",
    });
    // Dropping the override is what redirects the child to the call site's
    // profile; naming it explicitly would re-file the spend as a pin.
    expect(config.overrideProfile).toBeUndefined();
    expect(config.forceOverrideProfile).toBeUndefined();
    const parsed = JSON.parse(result.content);
    expect(parsed.subagentId).toBe("isolation-subagent-id");
    expect(parsed.status).toBe("pending");
    expect(parsed.note).toBe(
      'requested profile "no-tool-model" is not verified for tool calling; ran on the default profile instead.',
    );
  });

  test("fails open for a model the catalog does not list", async () => {
    const { result, config } = await spawnCapturingConfig({
      label: "BYOK",
      objective: "Do it",
      inference_profile: "byok-unknown-model",
    });
    expect(config.overrideProfile).toBe("byok-unknown-model");
    expect(config.forceOverrideProfile).toBe(true);
    expect(JSON.parse(result.content).note).toBeUndefined();
  });
});

// ── Repeat-spawn guard ──────────────────────────────────────────────

describe("Subagent spawn repeat-loop guard", () => {
  const guardParent = "guard-parent";

  /** Seed a finished spawn of `objective`, the way the manager records one. */
  function seedSpawn(
    id: string,
    objective: string,
    over: Partial<SubagentRecord> = {},
  ): void {
    upsertSubagentRecord({
      id,
      parentConversationId: guardParent,
      conversationId: `conv-${id}`,
      label: id,
      objective,
      role: "builder",
      isFork: false,
      sendResultToUser: true,
      parentToolUseId: null,
      status: "completed",
      error: null,
      createdAt: Date.now(),
      startedAt: null,
      completedAt: Date.now(),
      inputTokens: 10,
      outputTokens: 20,
      estimatedCost: 1.25,
      ...over,
    });
  }

  /** Seed `count` finished spawns of one objective. */
  function seedSpawns(
    idPrefix: string,
    objective: string,
    count: number,
  ): void {
    for (let i = 0; i < count; i++) {
      seedSpawn(`${idPrefix}-${i}`, objective);
    }
  }

  /**
   * Run the spawn tool, reporting whether the manager was actually asked to
   * spawn.
   */
  async function spawnWithGuard(
    input: Record<string, unknown>,
    conversationId = guardParent,
  ) {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let spawned = false;
    manager.spawn = async () => {
      spawned = true;
      return "guard-subagent-id";
    };
    try {
      const result = await executeSubagentSpawn(
        input,
        makeContext(conversationId, { sendToClient: () => {} }),
      );
      return { result, spawned };
    } finally {
      manager.spawn = originalSpawn;
    }
  }

  test("a conversation under the threshold spawns normally", async () => {
    const objective = "Audit the under-threshold pipeline for drift";
    seedSpawns("guard-under", objective, 2);

    const { spawned } = await spawnWithGuard({
      label: "Repeat",
      objective,
    });

    expect(spawned).toBe(true);
  });

  test("a fourth repeat in one conversation is held for confirmation", async () => {
    const objective = "Audit the retention pipeline for drift";
    seedSpawns("guard-conv", objective, 3);

    const { result, spawned } = await spawnWithGuard({
      label: "Repeat",
      objective,
    });

    expect(spawned).toBe(false);
    expect(result.isError).toBe(false);
    expect(result.content).toContain(
      "3 near-identical subagents already completed in this conversation in the last 24 hours",
    );
    expect(result.content).toContain("about $3.75");
    expect(result.content).toContain("confirm_repeat: true");
  });

  test("the assistant-wide threshold catches a repeat spread across conversations", async () => {
    const objective = "Audit the fleet-wide pipeline for drift";
    for (let i = 0; i < 10; i++) {
      seedSpawn(`guard-wide-${i}`, objective, {
        parentConversationId: `guard-wide-parent-${i}`,
      });
    }

    const { result, spawned } = await spawnWithGuard(
      { label: "Repeat", objective },
      "guard-fresh-conversation",
    );

    expect(spawned).toBe(false);
    expect(result.content).toContain(
      "10 near-identical subagents already completed across this assistant in the last 24 hours",
    );
  });

  test("confirm_repeat spawns past the guard", async () => {
    const objective = "Audit the confirmed pipeline for drift";
    seedSpawns("guard-confirm", objective, 5);

    const { result, spawned } = await spawnWithGuard({
      label: "Repeat",
      objective,
      confirm_repeat: true,
    });

    expect(spawned).toBe(true);
    expect(JSON.parse(result.content).status).toBe("pending");
  });

  test("a burst of identical spawns in one response is held after the limit", async () => {
    // The three guards all run before any of them reaches the row write, so the
    // durable in-flight count reads the whole burst as zero. Only an in-flight
    // reservation taken with no await between the check and the claim can see a
    // sibling that has passed the guard but not yet persisted.
    const objective = "Audit the burst pipeline for drift";
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let spawned = 0;
    let releaseSpawns: () => void = () => {};
    const spawnsHeld = new Promise<void>((resolve) => {
      releaseSpawns = resolve;
    });
    // Hold every spawn open so all three tool calls are in flight at once, the
    // way one model response issuing three of them behaves.
    manager.spawn = async () => {
      spawned += 1;
      await spawnsHeld;
      return `burst-subagent-${spawned}`;
    };
    try {
      const results = Promise.all([
        executeSubagentSpawn(
          { label: "Burst", objective },
          makeContext("guard-burst", { sendToClient: () => {} }),
        ),
        executeSubagentSpawn(
          { label: "Burst", objective },
          makeContext("guard-burst", { sendToClient: () => {} }),
        ),
        executeSubagentSpawn(
          { label: "Burst", objective },
          makeContext("guard-burst", { sendToClient: () => {} }),
        ),
      ]);
      releaseSpawns();
      const settled = await results;

      // Two get through, the third is held: the in-flight ceiling for one
      // conversation is 2.
      expect(spawned).toBe(2);
      const held = settled.filter((r) =>
        r.content.includes("already running in this conversation"),
      );
      expect(held).toHaveLength(1);
      expect(held[0]!.content).toContain("confirm_repeat");
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("a reservation is released once its spawn settles", async () => {
    // A held slot that outlived its spawn would wedge the objective for the
    // rest of the process, so the release has to cover the success path too.
    const objective = "Audit the released pipeline for drift";

    const first = await spawnWithGuard({ label: "Once", objective });
    expect(first.spawned).toBe(true);

    // The stub above never persisted a row, so nothing durable is in flight.
    // A leaked reservation is the only thing that could hold this one back.
    const second = await spawnWithGuard({ label: "Twice", objective });
    expect(second.spawned).toBe(true);
    expect(second.result.content).not.toContain("already running");
  });

  test("confirm_repeat spawns a held research task anyway", async () => {
    const objective = "Audit the confirmed research pipeline for drift";
    for (let i = 0; i < 4; i++) {
      seedSpawn(`guard-research-confirm-${i}`, objective, {
        role: "researcher",
      });
    }

    const { result, spawned } = await spawnWithGuard({
      label: "Consult",
      objective,
      role: "researcher",
      confirm_repeat: true,
    });

    expect(spawned).toBe(true);
    expect(JSON.parse(result.content).status).toBe("pending");
  });

  test("copies still running trip the guard before any of them completes", async () => {
    // The runaway shape the guard exists for: a burst issued faster than
    // anything can finish, which a completed-only count cannot see.
    const objective = "Audit the in-flight pipeline for drift";
    seedSpawn("guard-flight-0", objective, { status: "running" });
    seedSpawn("guard-flight-1", objective, { status: "pending" });

    const { result, spawned } = await spawnWithGuard({
      label: "Repeat",
      objective,
    });

    expect(spawned).toBe(false);
    expect(result.isError).toBe(false);
    expect(result.content).toContain(
      "2 near-identical subagents are already running in this conversation",
    );
    expect(result.content).toContain("none of them has returned yet");
    // Nothing has been produced, so the caller must not be sent reading.
    expect(result.content).not.toContain("subagent_read");
    expect(result.content).toContain("confirm_repeat: true");
  });

  test("a single in-flight copy is not a loop", async () => {
    const objective = "Audit the single-flight pipeline for drift";
    seedSpawn("guard-flight-solo", objective, { status: "running" });

    const { spawned } = await spawnWithGuard({
      label: "Repeat",
      objective,
    });

    expect(spawned).toBe(true);
  });

  test("the assistant-wide in-flight ceiling catches a burst across conversations", async () => {
    const objective = "Audit the fleet-wide in-flight pipeline for drift";
    for (let i = 0; i < 4; i++) {
      seedSpawn(`guard-flight-wide-${i}`, objective, {
        status: "running",
        parentConversationId: `guard-flight-parent-${i}`,
      });
    }

    const { result, spawned } = await spawnWithGuard(
      { label: "Repeat", objective },
      "guard-flight-fresh-conversation",
    );

    expect(spawned).toBe(false);
    expect(result.content).toContain(
      "4 near-identical subagents are already running in this assistant",
    );
  });

  test("completed runs are reported ahead of in-flight ones", async () => {
    // Both ceilings are met; the answer that already exists is the more
    // actionable thing to hand back.
    const objective = "Audit the mixed pipeline for drift";
    seedSpawns("guard-mixed", objective, 3);
    seedSpawn("guard-mixed-running-0", objective, { status: "running" });
    seedSpawn("guard-mixed-running-1", objective, { status: "running" });

    const { result, spawned } = await spawnWithGuard({
      label: "Repeat",
      objective,
    });

    expect(spawned).toBe(false);
    expect(result.content).toContain(
      "3 near-identical subagents already completed in this conversation",
    );
    expect(result.content).toContain("subagent_read");
  });

  test("confirm_repeat spawns past the in-flight guard too", async () => {
    const objective = "Audit the confirmed in-flight pipeline for drift";
    seedSpawns("guard-flight-confirm", objective, 0);
    for (let i = 0; i < 3; i++) {
      seedSpawn(`guard-flight-confirm-${i}`, objective, { status: "running" });
    }

    const { spawned } = await spawnWithGuard({
      label: "Repeat",
      objective,
      confirm_repeat: true,
    });

    expect(spawned).toBe(true);
  });

  test("runs that ended without an answer never trip either ceiling", async () => {
    const objective = "Audit the failed pipeline for drift";
    for (const status of ["failed", "aborted", "interrupted"]) {
      for (let i = 0; i < 4; i++) {
        seedSpawn(`guard-dead-${status}-${i}`, objective, { status });
      }
    }

    const { spawned } = await spawnWithGuard({
      label: "Retry",
      objective,
    });

    expect(spawned).toBe(true);
  });

  test("case and spacing differences count as the same objective", async () => {
    const objective = "Audit the normalized pipeline for drift";
    seedSpawn("guard-norm-0", objective.toUpperCase());
    seedSpawn("guard-norm-1", `  ${objective}  `);
    seedSpawn("guard-norm-2", objective.replace(/ /gu, "\n"));
    seedSpawn("guard-norm-3", objective.replace(/ /gu, "   "));

    const { result, spawned } = await spawnWithGuard({
      label: "Repeat",
      objective,
    });

    expect(spawned).toBe(false);
    expect(result.content).toContain("4 near-identical subagents");
  });

  test("a genuinely different objective is not a repeat", async () => {
    const objective = "Audit the distinct pipeline for drift";
    seedSpawns("guard-distinct", objective, 5);

    const { spawned } = await spawnWithGuard({
      label: "Different",
      objective: "Audit the payouts ledger for drift",
    });

    expect(spawned).toBe(true);
  });

  test("a retry after runs that produced no answer spawns normally", async () => {
    const objective = "Audit the flaky pipeline for drift";
    const unfinished = ["failed", "aborted", "interrupted"];
    unfinished.forEach((status, i) => {
      seedSpawn(`guard-retry-${i}`, objective, { status });
    });
    // Well past the assistant-wide limit too, so neither scope may count them.
    for (let i = 0; i < 12; i++) {
      seedSpawn(`guard-retry-wide-${i}`, objective, {
        parentConversationId: `guard-retry-parent-${i}`,
        status: unfinished[i % unfinished.length],
      });
    }

    const { spawned } = await spawnWithGuard({
      label: "Retry",
      objective,
    });

    expect(spawned).toBe(true);
  });

  test("runs still in flight do not count as answers already produced", async () => {
    // Two answers plus one copy still executing. Each ceiling is judged on its
    // own tally, so neither is reached; folding them into one count would hold
    // this spawn on work that has produced nothing.
    const objective = "Audit the mixed-tally pipeline for drift";
    seedSpawns("guard-inflight-done", objective, 2);
    seedSpawn("guard-inflight-0", objective, { status: "awaiting_input" });

    const { spawned } = await spawnWithGuard({
      label: "Repeat",
      objective,
    });

    expect(spawned).toBe(true);
  });

  test("objectives sharing a boilerplate prefix are distinct tasks", async () => {
    const preamble =
      "Review the module against every item in the team checklist, then write up " +
      "what you found and what should change, focusing on ";
    seedSpawns("guard-batch", `${preamble}the billing service`, 5);

    const { spawned } = await spawnWithGuard({
      label: "Next in batch",
      objective: `${preamble}the payouts service`,
    });

    expect(spawned).toBe(true);
  });

  test("the same long objective is still caught however long its preamble", async () => {
    const objective =
      "Review the module against every item in the team checklist, then write up " +
      "what you found and what should change, focusing on the ledger service";
    seedSpawns("guard-long", objective, 3);

    const { result, spawned } = await spawnWithGuard({
      label: "Repeat",
      objective,
    });

    expect(spawned).toBe(false);
    expect(result.content).toContain("3 near-identical subagents");
  });
});

// ── Role-based spawn ──────────────────────────────────────────────

describe("Subagent role-based spawn", () => {
  test("spawn with role 'researcher' passes role to manager", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> | undefined;

    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "role-researcher-id";
    };

    try {
      const result = await executeSubagentSpawn(
        {
          label: "Research task",
          objective: "Find pricing data",
          role: "researcher",
        },
        makeContext("sess-role-1", { sendToClient: () => {} }),
      );
      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.content);
      expect(parsed.subagentId).toBe("role-researcher-id");
      expect(capturedConfig).toBeDefined();
      expect(capturedConfig!.role).toBe("researcher");
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("spawn without role runs as builder", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> | undefined;

    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "role-default-id";
    };

    try {
      const result = await executeSubagentSpawn(
        { label: "Unlabelled task", objective: "Do something" },
        makeContext("sess-role-2", { sendToClient: () => {} }),
      );
      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.content);
      expect(parsed.subagentId).toBe("role-default-id");
      expect(parsed.role).toBe("builder");
      // Naming no role stays write-capable, and says nothing extra about it.
      expect(parsed.roleNote).toBeUndefined();
      expect(capturedConfig).toBeDefined();
      expect(capturedConfig!.role).toBe("builder");
      // And keeps the whole surface: builder imposes no allowlist, so the
      // manager filters nothing for a spawn that named no role.
      expect(SUBAGENT_ROLE_REGISTRY.builder.allowedTools).toBeUndefined();
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test.each([
    ["planner", "researcher"],
    ["investigator", "researcher"],
    ["coder", "builder"],
    ["general", "builder"],
  ])("legacy role %s spawns a %s", async (legacy, expected) => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> | undefined;

    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return `alias-${legacy}-id`;
    };

    try {
      const result = await executeSubagentSpawn(
        { label: `${legacy} task`, objective: "Do something", role: legacy },
        makeContext(`sess-alias-${legacy}`, { sendToClient: () => {} }),
      );
      expect(result.isError).toBe(false);
      expect(capturedConfig!.role).toBe(expected);
      expect(capturedConfig!.persona).toBeUndefined();

      const parsed = JSON.parse(result.content);
      expect(parsed.role).toBe(expected);
      expect(parsed.roleNote).toContain(legacy);
      expect(parsed.roleNote).toContain(expected);
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("the child of a legacy role gets the new type's tool surface", () => {
    // The alias resolves to a type, and the type owns the tools.
    expect(SUBAGENT_ROLE_REGISTRY.researcher.allowedTools).toContain(
      "code_search",
    );
    expect(SUBAGENT_ROLE_REGISTRY.researcher.allowedTools).not.toContain(
      "bash",
    );
    // `general` resolves to builder, and builder is unrestricted exactly as
    // `general` was: a fixed list would drop connectors, MCP tools, and
    // browser and computer use from every spawn that names neither.
    expect(SUBAGENT_ROLE_REGISTRY.builder.allowedTools).toBeUndefined();
  });

  test("an unrecognized role spawns a researcher with the text as persona", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> | undefined;

    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "role-persona-id";
    };

    try {
      const result = await executeSubagentSpawn(
        {
          label: "Persona task",
          objective: "Assess the filing",
          role: "financial journalist",
        },
        makeContext("sess-role-persona", { sendToClient: () => {} }),
      );
      expect(result.isError).toBe(false);
      expect(capturedConfig!.role).toBe("researcher");
      expect(capturedConfig!.persona).toBe("financial journalist");

      const parsed = JSON.parse(result.content);
      expect(parsed.role).toBe("researcher");
      expect(parsed.roleNote).toContain("financial journalist");
      expect(parsed.roleNote).toContain("persona");
      expect(parsed.roleNote).toContain("builder");
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("the persona reaches the child's system prompt", () => {
    const prompt = buildSubagentSystemPrompt(
      {
        id: "sub-persona",
        parentConversationId: "conv-1",
        label: "Persona task",
        objective: "Assess the filing",
        role: "researcher",
        persona: "financial journalist",
      },
      "researcher",
    );
    expect(prompt).toContain(
      "- Persona: act as financial journalist for this task.",
    );
  });

  test("a whitespace-only role is treated as no role at all", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> | undefined;

    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "role-blank-id";
    };

    try {
      const result = await executeSubagentSpawn(
        { label: "Blank role", objective: "Do something", role: "   " },
        makeContext("sess-role-blank", { sendToClient: () => {} }),
      );
      expect(result.isError).toBe(false);
      expect(capturedConfig!.role).toBe("builder");
      expect(capturedConfig!.persona).toBeUndefined();
      expect(JSON.parse(result.content).roleNote).toBeUndefined();
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("a sentence-length role still spawns, bounded, as a researcher persona", async () => {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> | undefined;

    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "role-sentence-id";
    };

    const sentence =
      "You are a meticulous senior staff engineer who reviews every change against the design document and reports every discrepancy, however small.";
    try {
      const result = await executeSubagentSpawn(
        {
          label: "Sentence role",
          objective: "Review the change",
          role: sentence,
        },
        makeContext("sess-role-sentence", { sendToClient: () => {} }),
      );
      expect(result.isError).toBe(false);
      expect(capturedConfig!.role).toBe("researcher");
      expect(z.string().parse(capturedConfig!.persona).length).toBeLessThan(
        sentence.length,
      );
    } finally {
      manager.spawn = originalSpawn;
    }
  });

  test("spawn tool definition takes role as an unconstrained string", () => {
    const def = findTool("subagent_spawn");
    expect(def).toBeDefined();
    expect(def.input_schema.properties.role).toBeDefined();
    expect(def.input_schema.properties.role.type).toBe("string");
    // Manifest validation runs ahead of the executor, so an enum here would
    // reject the legacy names and personas `resolveSubagentRole` handles. The
    // two types are named in the description instead.
    expect(def.input_schema.properties.role.enum).toBeUndefined();
    for (const type of ["researcher", "builder"]) {
      expect(def.input_schema.properties.role.description).toContain(type);
    }
    // role is not required
    expect(def.input_schema.required).not.toContain("role");
  });
});

// ── Output contract ─────────────────────────────────────────────────

describe("Subagent output contract", () => {
  /**
   * Run a spawn with the manager stubbed, reporting both the config it was
   * handed and whether it was called at all (a rejected contract must not
   * spawn).
   */
  async function spawnCapturing(
    input: Record<string, unknown>,
    contextExtras: Record<string, unknown> = {},
  ): Promise<{
    result: { content: string; isError: boolean };
    config: Record<string, unknown> | undefined;
  }> {
    const manager = getSubagentManager();
    const originalSpawn = manager.spawn.bind(manager);
    let capturedConfig: Record<string, unknown> | undefined;
    manager.spawn = async (config: Record<string, unknown>) => {
      capturedConfig = config;
      return "contract-subagent-id";
    };
    try {
      const result = await executeSubagentSpawn(
        input,
        makeContext("sess-contract", {
          sendToClient: () => {},
          ...contextExtras,
        }),
      );
      return { result, config: capturedConfig };
    } finally {
      manager.spawn = originalSpawn;
    }
  }

  test.each([
    ["report", "builder"],
    ["verdict", "researcher"],
    ["artifact", "builder"],
  ])("output_contract %s is accepted for a %s", async (contract, role) => {
    const { result, config } = await spawnCapturing({
      label: "Contract task",
      objective: "Do it",
      role,
      output_contract: contract,
    });
    expect(result.isError).toBe(false);
    expect(config!.outputContract).toBe(contract);
  });

  test("an unknown output_contract fails validation without spawning", async () => {
    const { result, config } = await spawnCapturing({
      label: "Bad contract",
      objective: "Do it",
      role: "researcher",
      output_contract: "checklist",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input for tool "subagent_spawn"');
    expect(result.content).toContain("output_contract");
    expect(config).toBeUndefined();
  });

  test("verdict on a builder returns a mismatch error instead of spawning", async () => {
    const { result, config } = await spawnCapturing({
      label: "Check it",
      objective: "Verify the migration ran",
      role: "builder",
      output_contract: "verdict",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("only available to researcher-typed");
    expect(result.content).toContain('resolved to "builder"');
    expect(config).toBeUndefined();
  });

  test("verdict on a spawn that names no role is a mismatch (the default is builder)", async () => {
    const { result, config } = await spawnCapturing({
      label: "Check it",
      objective: "Verify the migration ran",
      output_contract: "verdict",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('role "researcher"');
    expect(config).toBeUndefined();
  });

  test("verdict rides the researcher fallback an unknown role resolves to", async () => {
    const { result, config } = await spawnCapturing({
      label: "Check it",
      objective: "Verify the migration ran",
      role: "release auditor",
      output_contract: "verdict",
    });
    expect(result.isError).toBe(false);
    expect(config!.role).toBe("researcher");
    expect(config!.outputContract).toBe("verdict");
  });

  test("artifact on a researcher returns a mismatch error instead of spawning", async () => {
    const { result, config } = await spawnCapturing({
      label: "Write it",
      objective: "Produce the migration file",
      role: "researcher",
      output_contract: "artifact",
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("only available to builder-typed");
    expect(config).toBeUndefined();
  });

  test("verdict defaults the child to the cost-optimized tier", async () => {
    const { result, config } = await spawnCapturing(
      {
        label: "Check it",
        objective: "Verify each acceptance criterion",
        role: "researcher",
        output_contract: "verdict",
      },
      { invokingCallSite: "mainAgent" },
    );
    expect(result.isError).toBe(false);
    // Ahead of the mainAgent default (balanced) this spawn would otherwise
    // inherit, and unforced like every other inheritance rung.
    expect(config!.overrideProfile).toBe("cost-optimized");
    expect(config!.forceOverrideProfile).toBeUndefined();
  });

  test("a subagentSpawn call-site pin outranks the verdict preset", async () => {
    // A pinned call site is a user's choice about delegated work; the verdict
    // tier is this tool's preset. An override wins over a call-site profile
    // outright under single-winner resolution, so the preset must not be
    // forwarded as one here or the pin is silently downgraded.
    setConfig("llm", {
      ...BASE_LLM_CONFIG,
      callSites: { subagentSpawn: { profile: "quality-optimized" } },
    });
    try {
      const { result, config } = await spawnCapturing(
        {
          label: "Check it",
          objective: "Verify each acceptance criterion",
          role: "researcher",
          output_contract: "verdict",
        },
        { invokingCallSite: "mainAgent" },
      );
      expect(result.isError).toBe(false);
      // No override at all, so the child resolves on the pinned call site.
      expect(config!.overrideProfile).toBeUndefined();
      expect(config!.forceOverrideProfile).toBeUndefined();
    } finally {
      setConfig("llm", BASE_LLM_CONFIG);
    }
  });

  test("the verdict preset still applies when the call site is unpinned", async () => {
    setConfig("llm", {
      ...BASE_LLM_CONFIG,
      callSites: { mainAgent: { profile: "quality-optimized" } },
    });
    try {
      const { config } = await spawnCapturing(
        {
          label: "Check it",
          objective: "Verify each acceptance criterion",
          role: "researcher",
          output_contract: "verdict",
        },
        { invokingCallSite: "mainAgent" },
      );
      // A pin on some other call site says nothing about delegated checks.
      expect(config!.overrideProfile).toBe("cost-optimized");
    } finally {
      setConfig("llm", BASE_LLM_CONFIG);
    }
  });

  test("an explicit inference_profile beats the verdict default", async () => {
    const { config } = await spawnCapturing({
      label: "Check it",
      objective: "Verify each acceptance criterion",
      role: "researcher",
      output_contract: "verdict",
      inference_profile: "quality-optimized",
    });
    expect(config!.overrideProfile).toBe("quality-optimized");
    expect(config!.forceOverrideProfile).toBe(true);
  });

  test("a report contract changes neither the profile nor the framing", async () => {
    const { config } = await spawnCapturing(
      {
        label: "Research it",
        objective: "Find the pricing data",
        role: "researcher",
        output_contract: "report",
      },
      { invokingCallSite: "mainAgent" },
    );
    // A report is the default contract, so it applies no preset of its own and
    // leaves the child on the subagentSpawn default like any other spawn.
    expect(config!.overrideProfile).toBeUndefined();
    expect(
      buildSubagentSystemPrompt(
        {
          id: "sub-report",
          parentConversationId: "conv-1",
          label: "Research it",
          objective: "Find the pricing data",
          outputContract: "report",
        },
        "researcher",
      ),
    ).not.toContain("Output contract");
  });

  test("the verdict contract reaches the child's system prompt", () => {
    const prompt = buildSubagentSystemPrompt(
      {
        id: "sub-verdict",
        parentConversationId: "conv-1",
        label: "Check it",
        objective: "Verify each acceptance criterion",
        outputContract: "verdict",
      },
      "researcher",
    );
    expect(prompt).toContain("- Output contract: ");
    expect(prompt).toContain("return PASS or FAIL plus the exact evidence");
    expect(prompt).toContain("CANNOT VERIFY");
  });

  test("the artifact contract reaches the child's system prompt", () => {
    const prompt = buildSubagentSystemPrompt(
      {
        id: "sub-artifact",
        parentConversationId: "conv-1",
        label: "Write it",
        objective: "Produce the migration file",
        outputContract: "artifact",
      },
      "builder",
    );
    expect(prompt).toContain("Your deliverable is the artifact itself.");
  });

  test("spawn tool definition declares output_contract", () => {
    const def = findTool("subagent_spawn");
    expect(def.input_schema.properties.output_contract).toBeDefined();
    expect(def.input_schema.properties.output_contract.type).toBe("string");
    expect(def.input_schema.properties.output_contract.enum).toEqual([
      "report",
      "verdict",
      "artifact",
    ]);
    expect(def.input_schema.required).not.toContain("output_contract");
  });
});
