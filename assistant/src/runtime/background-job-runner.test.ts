import { beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";
import { z } from "zod";

import { useClientPresence } from "../__tests__/helpers/client-presence.js";
import { seedHistory } from "../__tests__/helpers/conversation-history.js";
import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { useMessageTurns } from "../__tests__/helpers/message-turns.js";
import {
  clearSignals,
  recordedSignals,
} from "../__tests__/helpers/notifications.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import { getMessages } from "../persistence/conversation-crud.js";
import { getSqlite } from "../persistence/db-connection.js";
import { getDb } from "../persistence/db-connection.js";
import { conversations } from "../persistence/schema/conversations.js";
import type { TurnFailure } from "../persistence/turn-outcome.js";
import { _resetPreFirstMessageGateCacheForTests } from "./pre-first-message-gate.js";

const registerTurn = useMessageTurns();

useMemorySecureKeys();
/**
 * Tests for `runBackgroundJob()`.
 *
 * Exercise the wrapper with stubbed conversation execution and real notification storage.
 *  - bootstrap is called once
 *  - processMessage is awaited (or raced against a timeout)
 *  - failure paths emit `activity.failed` (unless suppressed)
 *  - the result is always a structured value, never a thrown error
 */

// ── Module mocks ─────────────────────────────────────────────────────

const capturedStringSchema = z.string();

function jobs() {
  return getDb()
    .select()
    .from(conversations)
    .where(eq(conversations.source, "test-source"))
    .all();
}
function job() {
  const rows = jobs();
  expect(rows).toHaveLength(1);
  return rows[0];
}
let focusJob = false;

useWorkspaceDatabase();

function sandwichMessages() {
  return getMessages(job().id);
}

let processMessageImpl: (
  conversationId: string,
  content: string,
  options: Record<string, unknown> | undefined,
) => Promise<{
  messageId: string;
  turnFailure?: TurnFailure;
}> = async () => ({ messageId: "msg-1" });
const processMessageCalls: Array<{
  conversationId: string;
  content: string;
  options: Record<string, unknown> | undefined;
}> = [];

function setReceived(value: boolean) {
  _resetPreFirstMessageGateCacheForTests();
  getSqlite().exec("DELETE FROM messages");
  seedHistory(
    "standard",
    value ? [{ id: "first", role: "user", content: "hi" }] : [],
  );
}

const presence = useClientPresence();

// Import after mocks are in place.
const { runBackgroundJob } = await import("./background-job-runner.js");

// ── Shared fixtures ──────────────────────────────────────────────────

const TRUST_CONTEXT: TrustContext = {
  sourceChannel: "cadet",
  trustClass: "guardian",
};

function registerJob(id: string) {
  registerTurn(id, async (id, content, options) => {
    processMessageCalls.push({ conversationId: id, content, options });
    return processMessageImpl(id, content, options);
  });
}
function baseOpts(
  overrides: Record<string, unknown> & {
    onConversationCreated?: (id: string) => void;
  } = {},
) {
  return {
    jobName: "test-job",
    source: "test-source",
    prompt: "do the test",
    trustContext: TRUST_CONTEXT,
    callSite: "heartbeatAgent" as const,
    timeoutMs: 5_000,
    origin: "heartbeat" as const,
    ...overrides,
    onConversationCreated: (id: string) => {
      registerJob(id);
      if (focusJob) {
        presence.focusedConversationId = id;
      }
      overrides.onConversationCreated?.(id);
    },
  };
}

beforeEach(() => {
  focusJob = false;
  getDb()
    .delete(conversations)
    .where(eq(conversations.source, "test-source"))
    .run();
  processMessageCalls.length = 0;
  clearSignals();
  getSqlite().exec("DROP TRIGGER IF EXISTS fail_sandwich");
  setReceived(true);

  processMessageImpl = async () => ({ messageId: "msg-1" });
});

// ── Tests ────────────────────────────────────────────────────────────

describe("runBackgroundJob", () => {
  test("success path: returns ok=true and emits no notification", async () => {
    processMessageImpl = async () => ({ messageId: "msg-success" });

    const result = await runBackgroundJob(baseOpts());

    expect(result.ok).toBe(true);
    expect(result.conversationId).toBe(job().id);
    expect(result.error).toBeUndefined();
    expect(result.errorKind).toBeUndefined();
    expect(jobs()).toHaveLength(1);
    expect(
      getSqlite()
        .query("SELECT group_id FROM conversations WHERE id=?")
        .get(result.conversationId),
    ).toEqual({ group_id: "system:background" });
    expect(job()).toMatchObject({
      conversationType: "background",
      source: "test-source",
    });
    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].options).toMatchObject({
      trustContext: TRUST_CONTEXT,
      callSite: "heartbeatAgent",
    });
    // No requestOrigin set on baseOpts → none threaded to processMessage, so no
    // origin-scoped permission grant can fire for an ordinary background job.
    expect(processMessageCalls[0].options?.requestOrigin).toBeUndefined();
    expect(recordedSignals()).toHaveLength(0);
  });

  test("threads requestOrigin into processMessage options when set", async () => {
    await runBackgroundJob(baseOpts({ requestOrigin: "memory_consolidation" }));

    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].options).toMatchObject({
      trustContext: TRUST_CONTEXT,
      callSite: "heartbeatAgent",
      requestOrigin: "memory_consolidation",
    });
  });

  test("threads allowedTools + toolGateMode into processMessage options when set", async () => {
    await runBackgroundJob(
      baseOpts({
        allowedTools: ["file_read", "bash"],
        toolGateMode: "wire",
      }),
    );

    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].options).toMatchObject({
      allowedTools: ["file_read", "bash"],
      toolGateMode: "wire",
    });
  });

  test("omits allowedTools/toolGateMode from processMessage options when unset (ordinary jobs unchanged)", async () => {
    await runBackgroundJob(baseOpts());

    expect(processMessageCalls).toHaveLength(1);
    const opts = processMessageCalls[0].options;
    expect(opts?.allowedTools).toBeUndefined();
    expect(opts?.toolGateMode).toBeUndefined();
  });

  test("threads skipPromptIndexing as skipIndexing when set", async () => {
    await runBackgroundJob(baseOpts({ skipPromptIndexing: true }));

    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].options).toMatchObject({
      skipIndexing: true,
    });
  });

  test("omits skipIndexing when skipPromptIndexing is unset (prompts index by default)", async () => {
    await runBackgroundJob(baseOpts());

    expect(processMessageCalls).toHaveLength(1);
    const opts = processMessageCalls[0].options;
    expect(opts?.skipIndexing).toBeUndefined();
  });

  test("generic exception: returns ok=false with errorKind=exception and emits activity.failed with dedupeKey", async () => {
    processMessageImpl = async () => {
      throw new Error("boom");
    };

    const result = await runBackgroundJob(baseOpts());

    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe("exception");
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error?.message).toBe("boom");
    expect(result.conversationId).toBe(job().id);

    expect(recordedSignals()).toHaveLength(1);
    const emitted = recordedSignals()[0];
    expect(emitted.sourceEventName).toBe("activity.failed");
    expect(emitted.sourceChannel).toBe("assistant_tool");
    expect(emitted.sourceContextId).toBe(job().id);
    expect(emitted.contextPayload).toMatchObject({
      jobName: "test-job",
      errorMessage: "boom",
      errorKind: "exception",
    });
    expect(emitted.attentionHints).toMatchObject({
      requiresAction: false,
      urgency: "medium",
      isAsyncBackground: true,
      visibleInSourceNow: false,
    });
    // Dedupe key collapses repeated failures of the same job per UTC day.
    expect(typeof emitted.dedupeKey).toBe("string");
    expect(capturedStringSchema.parse(emitted.dedupeKey)).toMatch(
      /^activity-failed:test-job:\d{4}-\d{2}-\d{2}$/,
    );
  });

  test("non-throwing turn failure: returns ok=false with errorKind=model_provider and emits activity.failed", async () => {
    // A failed LLM call (e.g. an invalid provider) does NOT throw — the turn
    // persists a synthetic error message and processMessage resolves with a
    // `turnFailure`. The runner must surface this as a failure, not ok=true.
    processMessageImpl = async () => ({
      messageId: "msg-failed-turn",
      turnFailure: { failureCode: "PROVIDER_BILLING" },
    });

    const result = await runBackgroundJob(baseOpts());

    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe("model_provider");
    expect(result.error?.message).toContain("PROVIDER_BILLING");
    expect(result.conversationId).toBe(job().id);
    // The stable classified code rides the result so callers can branch on
    // the failure class without parsing the error message.
    expect(result.turnFailure?.failureCode).toBe("PROVIDER_BILLING");

    expect(recordedSignals()).toHaveLength(1);
    expect(recordedSignals()[0].sourceEventName).toBe("activity.failed");
    expect(
      jsonObjectSchema.parse(recordedSignals()[0].contextPayload).errorKind,
    ).toBe("model_provider");
    // A provider-scoped failure code keys the notification on the cause and
    // the resolved provider scope, not the job. Unpinned call sites inherit
    // the balanced anchor, so every job failing on this code through that
    // route collapses into one notification per UTC day.
    expect(capturedStringSchema.parse(recordedSignals()[0].dedupeKey)).toMatch(
      /^activity-failed:cause:PROVIDER_BILLING:balanced:\d{4}-\d{2}-\d{2}$/,
    );
  });

  test("a usable overrideProfile scopes the cause-keyed dedupe", async () => {
    processMessageImpl = async () => ({
      messageId: "msg-failed-turn",
      turnFailure: { failureCode: "PROVIDER_BILLING" },
    });

    await runBackgroundJob(baseOpts({ overrideProfile: "balanced" }));

    expect(recordedSignals()).toHaveLength(1);
    expect(capturedStringSchema.parse(recordedSignals()[0].dedupeKey)).toMatch(
      /^activity-failed:cause:PROVIDER_BILLING:balanced:\d{4}-\d{2}-\d{2}$/,
    );
  });

  test("carried turn attribution scopes the dedupe and rides the payload", async () => {
    processMessageImpl = async () => ({
      messageId: "msg-failed-turn",
      turnFailure: {
        failureCode: "PROVIDER_BILLING",
        userMessage: "You're out of credits.",
        errorCategory: "credits_exhausted",
        connectionName: "conn-a",
        profileName: "balanced",
      },
    });

    const result = await runBackgroundJob(baseOpts());

    expect(result.ok).toBe(false);
    expect(result.turnFailure?.userMessage).toBe("You're out of credits.");
    expect(recordedSignals()).toHaveLength(1);
    // The carried connection outranks the call site's recomputed profile.
    expect(capturedStringSchema.parse(recordedSignals()[0].dedupeKey)).toMatch(
      /^activity-failed:cause:PROVIDER_BILLING:conn-a:\d{4}-\d{2}-\d{2}$/,
    );
    expect(recordedSignals()[0].contextPayload).toMatchObject({
      failureSummary: "You're out of credits.",
      errorCategory: "credits_exhausted",
      connectionName: "conn-a",
    });
  });

  test("job-specific failure code keeps the per-job dedupe key", async () => {
    // CONTEXT_TOO_LARGE names a defect in this job's own prompt; collapsing
    // it across jobs would hide a second job's unrelated failure.
    processMessageImpl = async () => ({
      messageId: "msg-failed-turn",
      turnFailure: { failureCode: "CONTEXT_TOO_LARGE" },
    });

    const result = await runBackgroundJob(baseOpts());

    expect(result.ok).toBe(false);
    expect(result.turnFailure?.failureCode).toBe("CONTEXT_TOO_LARGE");
    expect(recordedSignals()).toHaveLength(1);
    expect(capturedStringSchema.parse(recordedSignals()[0].dedupeKey)).toMatch(
      /^activity-failed:test-job:\d{4}-\d{2}-\d{2}$/,
    );
  });

  test("code-less provider failure dedupes on the shared model_provider cause", async () => {
    processMessageImpl = async () => {
      throw new Error("provider returned 401");
    };

    const result = await runBackgroundJob(baseOpts());

    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe("model_provider");
    expect(recordedSignals()).toHaveLength(1);
    expect(capturedStringSchema.parse(recordedSignals()[0].dedupeKey)).toMatch(
      /^activity-failed:cause:model_provider:balanced:\d{4}-\d{2}-\d{2}$/,
    );
  });

  test("timeout: returns ok=false with errorKind=timeout and emits activity.failed", async () => {
    // Never resolve — force timeout to win the race.
    processMessageImpl = () => new Promise(() => {});

    const result = await runBackgroundJob(baseOpts({ timeoutMs: 50 }));

    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe("timeout");
    expect(result.error?.message).toContain("timed out after 50ms");
    expect(recordedSignals()).toHaveLength(1);
    expect(recordedSignals()[0].sourceEventName).toBe("activity.failed");
    expect(
      jsonObjectSchema.parse(recordedSignals()[0].contextPayload).errorKind,
    ).toBe("timeout");
    // A timeout is job-specific, so it keeps the per-job dedupe key.
    expect(capturedStringSchema.parse(recordedSignals()[0].dedupeKey)).toMatch(
      /^activity-failed:test-job:\d{4}-\d{2}-\d{2}$/,
    );
  });

  test("suppressFailureNotifications: failure returns ok=false but emits nothing", async () => {
    processMessageImpl = async () => {
      throw new Error("suppressed");
    };

    const result = await runBackgroundJob(
      baseOpts({ suppressFailureNotifications: true }),
    );

    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe("exception");
    expect(result.error?.message).toBe("suppressed");
    expect(recordedSignals()).toHaveLength(0);
  });

  test("onConversationCreated fires synchronously after bootstrap, BEFORE processMessage", async () => {
    let processMessageStarted = false;
    let callbackFiredBeforeProcessMessage = false;

    processMessageImpl = async () => {
      processMessageStarted = true;
      // Delay completion so we can observe the ordering — even with the
      // delay, the callback should already have fired.
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      return { messageId: "msg-after" };
    };

    const seenConversationIds: string[] = [];
    const onConversationCreated = (conversationId: string) => {
      seenConversationIds.push(conversationId);
      callbackFiredBeforeProcessMessage = !processMessageStarted;
    };

    const result = await runBackgroundJob(baseOpts({ onConversationCreated }));

    expect(result.ok).toBe(true);
    expect(seenConversationIds).toEqual([job().id]);
    expect(callbackFiredBeforeProcessMessage).toBe(true);
  });

  test("onConversationCreated callback throws are swallowed and the job still runs", async () => {
    const result = await runBackgroundJob(
      baseOpts({
        onConversationCreated: () => {
          throw new Error("callback boom");
        },
      }),
    );

    expect(result.ok).toBe(true);
    expect(processMessageCalls).toHaveLength(1);
  });

  test("conversationType=scheduled and scheduleJobId are propagated to bootstrapConversation", async () => {
    await runBackgroundJob(
      baseOpts({
        conversationType: "scheduled",
        scheduleJobId: "job-abc",
      }),
    );

    expect(job()).toMatchObject({
      conversationType: "scheduled",
      scheduleJobId: "job-abc",
    });
  });

  test("default conversationType is 'background' when not specified", async () => {
    await runBackgroundJob(baseOpts());
    expect(job()).toMatchObject({ conversationType: "background" });
    // No scheduleJobId by default.
    expect(job().scheduleJobId).toBeNull();
  });

  test("empty sandwich prompt uses the postamble as the processMessage kickoff", async () => {
    let addMessageCountAtProcessMessageStart = -1;
    processMessageImpl = async () => {
      addMessageCountAtProcessMessageStart = sandwichMessages().length;
      return { messageId: "msg-final" };
    };

    await runBackgroundJob(
      baseOpts({
        prompt: "",
        assistantSandwich: {
          preamble: "TRUSTED_PRE",
          content: "UNTRUSTED_PAYLOAD",
          postamble: "TRUSTED_POST",
        },
      }),
    );

    // persistUserMessage rejects empty content, so the trusted postamble is
    // the kickoff rather than a third addMessage plus an empty prompt.
    expect(sandwichMessages()).toHaveLength(2);
    expect(sandwichMessages()[0]).toMatchObject({
      conversationId: job().id,
      role: "user",
      content: [{ type: "text", text: "TRUSTED_PRE" }],
    });
    expect(sandwichMessages()[1]).toMatchObject({
      conversationId: job().id,
      role: "assistant",
      content: [{ type: "text", text: "UNTRUSTED_PAYLOAD" }],
    });
    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].content).toBe("TRUSTED_POST");
    expect(processMessageCalls[0].options).toMatchObject({
      skipIndexing: true,
    });
    expect(addMessageCountAtProcessMessageStart).toBe(2);
    expect(recordedSignals()).toHaveLength(0);
  });

  test("non-empty sandwich prompt still seeds all three sandwich messages before processMessage", async () => {
    let addMessageCountAtProcessMessageStart = -1;
    processMessageImpl = async () => {
      addMessageCountAtProcessMessageStart = sandwichMessages().length;
      return { messageId: "msg-final" };
    };

    await runBackgroundJob(
      baseOpts({
        prompt: "do the test",
        assistantSandwich: {
          preamble: "TRUSTED_PRE",
          content: "UNTRUSTED_PAYLOAD",
          postamble: "TRUSTED_POST",
        },
      }),
    );

    expect(sandwichMessages()).toHaveLength(3);
    expect(sandwichMessages()[0]).toMatchObject({
      conversationId: job().id,
      role: "user",
      content: [{ type: "text", text: "TRUSTED_PRE" }],
    });
    expect(sandwichMessages()[1]).toMatchObject({
      conversationId: job().id,
      role: "assistant",
      content: [{ type: "text", text: "UNTRUSTED_PAYLOAD" }],
    });
    expect(sandwichMessages()[2]).toMatchObject({
      conversationId: job().id,
      role: "user",
      content: [{ type: "text", text: "TRUSTED_POST" }],
    });
    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].content).toBe("do the test");
    expect(addMessageCountAtProcessMessageStart).toBe(3);
  });

  describe("pre-first-message gate", () => {
    test("gate closed: no bootstrap, no processMessage, no notification — result reports skipReason", async () => {
      setReceived(false);

      const result = await runBackgroundJob(baseOpts());

      expect(result.ok).toBe(true);
      expect(result.skipReason).toBe("pre_first_user_message");
      expect(result.conversationId).toBe("");
      expect(jobs()).toHaveLength(0);
      expect(processMessageCalls).toHaveLength(0);
      expect(recordedSignals()).toHaveLength(0);
    });

    test("gate closed but allowPreFirstUserMessage=true: runs normally", async () => {
      setReceived(false);

      const result = await runBackgroundJob(
        baseOpts({ allowPreFirstUserMessage: true }),
      );

      expect(result.ok).toBe(true);
      expect(result.skipReason).toBeUndefined();
      expect(jobs()).toHaveLength(1);
      expect(processMessageCalls).toHaveLength(1);
    });
  });
});

describe("runBackgroundJob presence suppression", () => {
  beforeEach(() => {
    focusJob = true;
    presence.focusedConversationId = "standard";
  });

  function emittedHint(): Record<string, unknown> {
    expect(recordedSignals()).toHaveLength(1);
    return jsonObjectSchema.parse(recordedSignals()[0].attentionHints);
  }

  test("a carried turn failure lets a focused conversation suppress the alert", async () => {
    // Every path that stamps a failed turn outcome emits `conversation_error`
    // first, so the focused conversation is already showing this failure.
    processMessageImpl = async () => ({
      messageId: "msg-failed-turn",
      turnFailure: { failureCode: "PROVIDER_BILLING" },
    });

    const result = await runBackgroundJob(baseOpts());

    expect(result.ok).toBe(false);
    expect(emittedHint()).toMatchObject({ visibleInSourceNow: true });
    expect(presence.reads).toEqual(["web"]);
  });

  test("a timeout alerts even when the conversation is focused", async () => {
    // The timeout does not abort `processMessage`, so the transcript still
    // reads as an in-progress turn and there is no rendered error to duplicate.
    processMessageImpl = () => new Promise(() => {});

    const result = await runBackgroundJob(baseOpts({ timeoutMs: 20 }));

    expect(result.errorKind).toBe("timeout");
    expect(emittedHint()).toMatchObject({ visibleInSourceNow: false });
    expect(presence.reads).not.toContain("web");
  });

  test("a throw out of processMessage alerts even when the conversation is focused", async () => {
    // Message preparation and persistence run before the agent loop, so a
    // throw from there never reaches the code that renders a failure.
    processMessageImpl = async () => {
      throw new Error("failed to persist the user message");
    };

    const result = await runBackgroundJob(baseOpts());

    expect(result.errorKind).toBe("exception");
    expect(result.turnFailure).toBeUndefined();
    expect(emittedHint()).toMatchObject({ visibleInSourceNow: false });
    expect(presence.reads).not.toContain("web");
  });

  test("a sandwich persistence failure alerts even when the conversation is focused", async () => {
    // The conversation exists and is focused, but nothing has run in it yet.
    const db = getSqlite();
    db.exec(
      "CREATE TEMP TRIGGER fail_sandwich BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'sandwich write failed'); END",
    );

    const result = await runBackgroundJob(
      baseOpts({
        assistantSandwich: {
          preamble: "TRUSTED_PRE",
          content: "UNTRUSTED_PAYLOAD",
          postamble: "TRUSTED_POST",
        },
      }),
    );

    expect(result.ok).toBe(false);
    expect(result.conversationId).toBe(job().id);
    expect(processMessageCalls).toHaveLength(0);
    expect(emittedHint()).toMatchObject({ visibleInSourceNow: false });
    expect(presence.reads).not.toContain("web");
  });

  test("a bootstrap failure alerts even when a conversation is focused", async () => {
    const db = getSqlite();
    db.exec(
      "CREATE TEMP TRIGGER fail_bootstrap BEFORE INSERT ON conversations BEGIN SELECT RAISE(ABORT,'bootstrap boom'); END",
    );

    try {
      const result = await runBackgroundJob(baseOpts());

      expect(result.ok).toBe(false);
      expect(result.conversationId).toBe("");
      expect(emittedHint()).toMatchObject({ visibleInSourceNow: false });
      expect(presence.reads).not.toContain("web");
    } finally {
      db.exec("DROP TRIGGER fail_bootstrap");
    }
  });
});
