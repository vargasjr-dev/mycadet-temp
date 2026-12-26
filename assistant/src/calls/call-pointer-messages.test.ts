import { useConversationRegistry } from "../__tests__/helpers/conversation-registry.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
useMemorySecureKeys();
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

const registry = useConversationRegistry();
let reply = "";
let onTurn: (
  conversationId: string,
  instruction: string,
) => Promise<void> = async () => {};

function setProcessor(
  fn: (conversationId: string, instruction: string) => Promise<void>,
): void {
  onTurn = fn;
}

function resetProcessor(): void {
  reply = "";
  onTurn = async () => {};
}

import { addMessage, getMessages } from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { conversations } from "../persistence/schema/conversations.js";
import { addPointerMessage, formatDuration } from "./call-pointer-messages.js";

await initializeDb();

function ensureConversation(
  id: string,
  options?: { originChannel?: string },
): void {
  const db = getDb();
  registry.register(id, {
    toolsDisabledDepth: 0,
    isProcessing: () => false,
    ensureActorScopedHistory: async () => {},
    loadFromDb: async () => ({ rows: [], rowToHistoryIndex: null }),
    persistUserMessage: async ({ content }) => {
      const messageId = crypto.randomUUID();
      await addMessage(id, "user", content, {
        id: messageId,
        skipIndexing: true,
      });
      return { id: messageId, deduplicated: false };
    },
    runAgentLoop: async (instruction, _id, opts) => {
      await onTurn(id, instruction);
      const text = reply || instruction;
      opts?.onEvent?.({
        type: "assistant_text_delta",
        text,
        conversationId: id,
      });
      await addMessage(id, "assistant", text, { skipIndexing: true });
    },
  });
  const now = Date.now();
  db.insert(conversations)
    .values({
      id,
      title: `Conversation ${id}`,
      createdAt: now,
      updatedAt: now,
      ...(options?.originChannel
        ? { originChannel: options.originChannel }
        : {}),
    })
    .run();
}

function resetTables(): void {
  const db = getDb();
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
}

function getLatestAssistantText(conversationId: string): string {
  const rows = getMessages(conversationId).filter(
    (m) => m.role === "assistant",
  );
  expect(rows.length).toBeGreaterThan(0);
  const latest = rows[rows.length - 1];
  const parsed = latest.content;
  return parsed
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("");
}

describe("formatDuration", () => {
  test("formats seconds-only durations", () => {
    expect(formatDuration(5000)).toBe("5s");
    expect(formatDuration(30000)).toBe("30s");
    expect(formatDuration(59000)).toBe("59s");
  });

  test("formats minutes-only durations", () => {
    expect(formatDuration(60000)).toBe("1m");
    expect(formatDuration(120000)).toBe("2m");
    expect(formatDuration(300000)).toBe("5m");
  });

  test("formats minutes and seconds", () => {
    expect(formatDuration(65000)).toBe("1m 5s");
    expect(formatDuration(90000)).toBe("1m 30s");
    expect(formatDuration(125000)).toBe("2m 5s");
  });

  test("rounds sub-second durations", () => {
    expect(formatDuration(500)).toBe("1s");
    expect(formatDuration(1499)).toBe("1s");
    expect(formatDuration(1500)).toBe("2s");
  });

  test("handles zero duration", () => {
    expect(formatDuration(0)).toBe("0s");
  });
});

describe("addPointerMessage", () => {
  beforeEach(() => {
    resetTables();
  });

  afterEach(() => {
    resetProcessor();
  });

  test("adds a started pointer message", () => {
    const convId = "conv-ptr-started";
    ensureConversation(convId);
    addPointerMessage(convId, "started", "+15551234567");
    const text = getLatestAssistantText(convId);
    expect(text).toContain("Call to +15551234567 started");
    expect(text).not.toContain("See voice thread");
  });

  test("started pointer message does not set userMessageChannel metadata", () => {
    const convId = "conv-ptr-no-channel";
    ensureConversation(convId);
    addPointerMessage(convId, "started", "+15551234567");
    const rows = getMessages(convId).filter((m) => m.role === "assistant");
    expect(rows.length).toBe(1);
    const metadata = rows[0].metadata ? JSON.parse(rows[0].metadata) : null;
    // metadata should be null/undefined — no userMessageChannel set
    expect(metadata?.userMessageChannel).toBeUndefined();
  });

  test("adds a started pointer message with verification code", () => {
    const convId = "conv-ptr-started-vc";
    ensureConversation(convId);
    addPointerMessage(convId, "started", "+15551234567", {
      verificationCode: "42",
    });
    const text = getLatestAssistantText(convId);
    expect(text).toContain("Verification code: 42");
  });

  test("adds a completed pointer message without duration", () => {
    const convId = "conv-ptr-completed";
    ensureConversation(convId);
    addPointerMessage(convId, "completed", "+15559876543");
    const text = getLatestAssistantText(convId);
    expect(text).toContain("Call to +15559876543 completed");
    expect(text).not.toContain("(");
  });

  test("adds a completed pointer message with duration", () => {
    const convId = "conv-ptr-completed-d";
    ensureConversation(convId);
    addPointerMessage(convId, "completed", "+15559876543", {
      duration: "2m 30s",
    });
    const text = getLatestAssistantText(convId);
    expect(text).toContain("completed (2m 30s)");
  });

  test("adds a failed pointer message without reason", () => {
    const convId = "conv-ptr-failed";
    ensureConversation(convId);
    addPointerMessage(convId, "failed", "+15559876543");
    const text = getLatestAssistantText(convId);
    expect(text).toContain("Call to +15559876543 failed");
  });

  test("adds a failed pointer message with reason", () => {
    const convId = "conv-ptr-failed-r";
    ensureConversation(convId);
    addPointerMessage(convId, "failed", "+15559876543", {
      reason: "no answer",
    });
    const text = getLatestAssistantText(convId);
    expect(text).toContain("failed: no answer");
  });

  test("adds a verification_succeeded pointer message", () => {
    const convId = "conv-ptr-gv-success";
    ensureConversation(convId);
    addPointerMessage(convId, "verification_succeeded", "+15559876543");
    const text = getLatestAssistantText(convId);
    expect(text).toContain("Guardian verification");
    expect(text).toContain("+15559876543");
    expect(text).toContain("succeeded");
  });

  test("adds a verification_failed pointer message without reason", () => {
    const convId = "conv-ptr-gv-fail";
    ensureConversation(convId);
    addPointerMessage(convId, "verification_failed", "+15559876543");
    const text = getLatestAssistantText(convId);
    expect(text).toContain("Guardian verification");
    expect(text).toContain("+15559876543");
    expect(text).toContain("failed");
  });

  test("adds a verification_failed pointer message with reason", () => {
    const convId = "conv-ptr-gv-fail-r";
    ensureConversation(convId);
    addPointerMessage(convId, "verification_failed", "+15559876543", {
      reason: "Max attempts exceeded",
    });
    const text = getLatestAssistantText(convId);
    expect(text).toContain("failed: Max attempts exceeded");
  });

  // Trust-aware tests

  test("untrusted audience uses deterministic fallback even with processor set", () => {
    const convId = "conv-ptr-untrusted";
    ensureConversation(convId);

    const processorCalled = { value: false };
    setProcessor(async () => {
      processorCalled.value = true;
    });

    addPointerMessage(convId, "started", "+15551234567");
    const text = getLatestAssistantText(convId);
    expect(text).toContain("Call to +15551234567 started");
    // processor not called because no trusted provenance or origin is present
    expect(processorCalled.value).toBe(false);
  });

  test("explicit untrusted audience mode skips processor", () => {
    const convId = "conv-ptr-explicit-untrusted";
    ensureConversation(convId, { originChannel: "cadet" });

    const processorCalled = { value: false };
    setProcessor(async () => {
      processorCalled.value = true;
    });

    addPointerMessage(
      convId,
      "started",
      "+15551234567",
      undefined,
      "untrusted",
    );
    const text = getLatestAssistantText(convId);
    expect(text).toContain("Call to +15551234567 started");
    expect(processorCalled.value).toBe(false);
  });

  test("trusted audience routes through daemon processor with required facts", async () => {
    const convId = "conv-ptr-trusted";
    ensureConversation(convId, { originChannel: "cadet" });

    let capturedInstruction = "";
    reply = "Call to +15559876543 completed in 1m.";
    setProcessor(async (_convId, instruction) => {
      capturedInstruction = instruction;
    });

    await addPointerMessage(convId, "completed", "+15559876543", {
      duration: "1m",
    });
    // Processor was called with a structured instruction
    expect(capturedInstruction).toContain("[CALL_STATUS_EVENT]");
    expect(capturedInstruction).toContain("+15559876543");
    expect(capturedInstruction).toContain("completed");
    expect(capturedInstruction).toContain("1m");
    expect(getLatestAssistantText(convId)).toBe(reply);
  });

  test.each(["completed in 1m", "+15559876543 completed", "+15559876543 1m"])(
    "rolls back a pointer missing a required fact: %s",
    async (incomplete) => {
      const id = "missing-fact";
      ensureConversation(id, { originChannel: "cadet" });
      reply = incomplete;
      await addPointerMessage(id, "completed", "+15559876543", {
        duration: "1m",
      });
      expect(getMessages(id)).toHaveLength(1);
      expect(getLatestAssistantText(id)).toContain("+15559876543");
    },
  );
  test("trusted audience falls back to deterministic on processor failure", async () => {
    const convId = "conv-ptr-processor-fail";
    ensureConversation(convId, { originChannel: "cadet" });

    setProcessor(async () => {
      throw new Error("Daemon unavailable");
    });

    await addPointerMessage(convId, "failed", "+15559876543", {
      reason: "busy",
    });
    // Falls back to deterministic — written directly to conversation store
    const text = getLatestAssistantText(convId);
    expect(text).toContain("failed: busy");
  });

  test("cadet origin channel is detected as trusted audience", async () => {
    const convId = "conv-ptr-cadet";
    ensureConversation(convId, { originChannel: "cadet" });

    let processorCalled = false;
    setProcessor(async () => {
      processorCalled = true;
    });

    await addPointerMessage(convId, "failed", "+15559876543", {
      reason: "busy",
    });
    expect(processorCalled).toBe(true);
  });

  test("missing conversation defaults to untrusted", () => {
    const convId = "conv-ptr-no-signals";
    ensureConversation(convId);

    const processorCalled = { value: false };
    setProcessor(async () => {
      processorCalled.value = true;
    });

    addPointerMessage(convId, "started", "+15551234567");
    const text = getLatestAssistantText(convId);
    expect(text).toContain("Call to +15551234567 started");
    expect(processorCalled.value).toBe(false);
  });

  // Provenance trust class tests

  test("guardian provenance trust class is detected as trusted audience", async () => {
    const convId = "conv-ptr-guardian-provenance";
    ensureConversation(convId);
    // Add a user message with guardian provenance metadata
    await addMessage(convId, "user", "hello", {
      metadata: { provenanceTrustClass: "guardian" },
    });

    let processorCalled = false;
    setProcessor(async () => {
      processorCalled = true;
    });

    await addPointerMessage(convId, "completed", "+15559876543");
    expect(processorCalled).toBe(true);
  });

  test("trusted_contact provenance uses the deterministic fallback, not the daemon turn", async () => {
    const convId = "conv-ptr-tc-provenance";
    ensureConversation(convId);
    // Add a user message with trusted_contact provenance metadata
    await addMessage(convId, "user", "hello", {
      metadata: { provenanceTrustClass: "trusted_contact" },
    });

    let processorCalled = false;
    setProcessor(async () => {
      processorCalled = true;
    });

    await addPointerMessage(convId, "completed", "+15559876543");
    // A known contact is not the owner: routing through the daemon turn would
    // run it under the internal guardian context and leak guardian-only history
    // into the contact's conversation, so the deterministic fallback is used.
    expect(processorCalled).toBe(false);
    const text = getLatestAssistantText(convId);
    expect(text).toContain("Call to +15559876543 completed");
  });

  test("unverified_contact provenance round-trips through the metadata schema and uses the deterministic fallback", async () => {
    // Persisted unverified_contact metadata must survive the schema parse so
    // downstream consumers (e.g. memory write gate, pointer audience resolution)
    // see the durable trust snapshot rather than a silently-dropped undefined.
    const convId = "conv-ptr-uvc-provenance";
    ensureConversation(convId);
    await addMessage(convId, "user", "hello", {
      metadata: { provenanceTrustClass: "unverified_contact" },
    });

    // Confirm the durable snapshot round-trips through the schema parser.
    const { getConversationRecentProvenanceTrustClass } =
      await import("../persistence/conversation-crud.js");
    expect(getConversationRecentProvenanceTrustClass(convId)).toBe(
      "unverified_contact",
    );

    // And that pointer-audience resolution treats it identically to
    // trusted_contact: a non-owner audience that takes the deterministic
    // fallback rather than the guardian-elevated daemon turn.
    let processorCalled = false;
    setProcessor(async () => {
      processorCalled = true;
    });

    await addPointerMessage(convId, "completed", "+15559876543");
    expect(processorCalled).toBe(false);
    const text = getLatestAssistantText(convId);
    expect(text).toContain("Call to +15559876543 completed");
  });

  test("unknown provenance trust class does not grant trusted audience", () => {
    const convId = "conv-ptr-unknown-provenance";
    ensureConversation(convId);
    addMessage(convId, "user", "hello", {
      metadata: { provenanceTrustClass: "unknown" },
    });

    const processorCalled = { value: false };
    setProcessor(async () => {
      processorCalled.value = true;
    });

    addPointerMessage(convId, "started", "+15551234567");
    const text = getLatestAssistantText(convId);
    expect(text).toContain("Call to +15551234567 started");
    expect(processorCalled.value).toBe(false);
  });
});
