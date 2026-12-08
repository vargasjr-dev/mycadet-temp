/**
 * Model-chosen `<tail_start>` can point at an assistant turn (preview of
 * assistant text, timestamp that matches no `<turn_context>`). Preview
 * matching must accept that hit and let the tool-pairing walk land on the
 * preceding clean user message, instead of aborting the compaction.
 */
import { describe, expect, test } from "bun:test";

import { initializeDb } from "../persistence/db-init.js";

await initializeDb();

import { mock } from "bun:test";
import { beforeEach } from "bun:test";
import { beforeAll } from "bun:test";
import { it } from "bun:test";

import { z } from "zod";

import { DEFAULT_CONFIG } from "../config/defaults.js";
import { resolveCallSiteConfig } from "../config/llm-resolver.js";
import { attachInlineAttachmentToMessage } from "../persistence/attachments-store.js";
import {
  addMessage,
  createConversation,
} from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { getRequestLogsByConversationId } from "../persistence/llm-request-log-store.js";
import { ContextWindowManager } from "../plugins/defaults/compaction/window-manager.js";
import type { Message, Provider } from "../providers/types.js";
import type { ContentBlock } from "../providers/types.js";
import { runAssistantDrivenCompaction } from "./compactor.js";
import { collectImageManifest } from "./compactor.js";
import { wrapContextSummaryText } from "./compactor.js";
import { buildRetainedImageBlocks } from "./compactor.js";
import {
  adjustTailIndexForToolPairing,
  canonicalDateTimeKey,
  parseCompactionResult,
  ParsedCompactionResult,
  resolveTailStartIndex,
} from "./compactor.js";
import { runEmergencyCompaction } from "./compactor.js";
import { estimatePromptTokens } from "./token-estimator.js";

function userTurn(body: string): Message {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `<turn_context>\ncurrent_time: 2026-05-21 (Thursday) 10:00:00 -05:00 (America/Chicago)\n</turn_context>\n${body}`,
      },
    ],
  };
}

function assistantTurn(body: string): Message {
  return {
    role: "assistant",
    content: [{ type: "text", text: body }],
  };
}

function makeProvider(response: string): Provider {
  return {
    name: "mock-provider",
    sendMessage: async () => ({
      content: [{ type: "text", text: response }],
      model: "mock-model",
      usage: { inputTokens: 100, outputTokens: 50 },
      stopReason: "end_turn",
    }),
  };
}

const ASSISTANT_PREVIEW =
  "Found the duplicate. Let me fix it - replace one duplicate w";

describe("runAssistantDrivenCompaction: assistant tail_start preview", () => {
  test("compacts when the model previews an assistant turn and the timestamp misses", async () => {
    const messages: Message[] = [
      userTurn("Alice: please set this up"),
      assistantTurn("Setup is done."),
      userTurn("Alice: please dedupe the list"),
      assistantTurn(
        "Found the duplicate. Let me fix it - replace one duplicate with a single entry.",
      ),
      userTurn("Alice: thanks"),
      assistantTurn("Done."),
    ];

    const provider = makeProvider(`<compaction_result>
<summary>
Alice asked to dedupe a list. Earlier setup is complete.
</summary>
<key_state>
- Dedupe in progress
</key_state>
<tail_start timestamp="1999-01-01 00:00:00" preview="${ASSISTANT_PREVIEW}" />
</compaction_result>`);

    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider,
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 100_000,
      previousEstimatedInputTokens: 90_000,
      force: true,
    });

    expect(result.reason).not.toBe("tail_start unresolved");
    expect(result.compacted).toBe(true);
    // Assistant hit at index 3 walks back to the preceding user at index 2.
    expect(result.compactedMessages).toBe(2);
    const tail = result.messages.slice(1);
    expect(tail[0]?.role).toBe("user");
    const tailText =
      tail[0] && "content" in tail[0]
        ? tail[0].content
            .filter((b) => b.type === "text")
            .map((b) => ("text" in b ? b.text : ""))
            .join("")
        : "";
    expect(tailText).toContain("please dedupe the list");
    expect(tail[1]?.role).toBe("assistant");
  });
});

/**
 * Tests for the default compaction plugin (`defaultCompact`).
 *
 * The agent loop calls {@link defaultCompact} directly with a
 * {@link CompactionContext} rather than routing through a middleware pipeline.
 * These tests assert that the default implementation resolves the
 * conversation's {@link ContextWindowManager} from the compaction store and
 * forwards the request's conversational options verbatim. The orchestrator
 * integration path (conversation-agent-loop) is exercised by
 * `conversation-agent-loop-overflow.test.ts`.
 */

// `defaultCompact` resolves the manager from the per-conversation compaction
// store. Register each test's canned stub in a map the mocked store reads from.
const fakeContextWindowManagers = new Map<string, unknown>();

const { defaultCompact } =
  await import("../plugins/defaults/compaction/compact.js");

type ContextWindowResultShape = {
  compacted: boolean;
  summaryText: string;
  messages: Message[];
  previousEstimatedInputTokens: number;
  estimatedInputTokens: number;
  maxInputTokens: number;
  thresholdTokens: number;
  compactedMessages: number;
  compactedPersistedMessages: number;
  summaryCalls: number;
  summaryInputTokens: number;
  summaryOutputTokens: number;
  summaryModel: string;
  reason?: string;
};

function makeResult(
  overrides: Partial<ContextWindowResultShape> = {},
): ContextWindowResultShape {
  return {
    compacted: true,
    summaryText: "default-summary",
    messages: [],
    previousEstimatedInputTokens: 1000,
    estimatedInputTokens: 100,
    maxInputTokens: 100000,
    thresholdTokens: 80000,
    compactedMessages: 3,
    compactedPersistedMessages: 3,
    summaryCalls: 1,
    summaryInputTokens: 500,
    summaryOutputTokens: 120,
    summaryModel: "default-model",
    ...overrides,
  };
}

/** Register a stub manager under a conversation id and return its recorder. */
function registerManager(
  conversationId: string,
  result: ContextWindowResultShape,
) {
  const observed: {
    messages: unknown;
    signal: unknown;
    options: unknown;
  }[] = [];
  fakeContextWindowManagers.set(conversationId, {
    maybeCompact: async (
      messages: unknown,
      signal: unknown,
      options: unknown,
    ) => {
      observed.push({ messages, signal, options });
      return result;
    },
  });
  return observed;
}

describe("defaultCompact", () => {
  test("delegates to the manager and returns its result unchanged", async () => {
    // GIVEN a manager whose maybeCompact records its arguments
    const expected = makeResult({
      summaryText: "manager-summary",
      compactedMessages: 7,
    });
    const observed = registerManager("conv-delegates", expected);
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ];
    const signal = new AbortController().signal;

    // WHEN defaultCompact runs with those messages and a signal
    const result = await defaultCompact({
      conversationId: "conv-delegates",
      messages,
      signal,
    });

    // THEN the manager saw the same messages and signal
    expect(observed).toHaveLength(1);
    expect(observed[0]!.messages).toBe(messages);
    expect(observed[0]!.signal).toBe(signal);

    // AND the returned result is the manager's object, unmodified
    expect(result).toBe(expected);
    expect(result.summaryText).toBe("manager-summary");
    expect(result.compactedMessages).toBe(7);
  });

  test("forwards the request's compaction options to the manager", async () => {
    // GIVEN a manager and a fully-populated compaction context
    const observed = registerManager("conv-options", makeResult());

    // WHEN defaultCompact runs with force/profile/trust options
    await defaultCompact({
      conversationId: "conv-options",
      messages: [],
      force: true,
      overrideProfile: "fast-profile",
      precomputedEstimate: 1234,
      minKeepRecentUserTurns: 0,
      actorTrustClass: "guardian",
    });

    // THEN the manager received exactly those options, and the conversation id,
    // messages, and signal are not leaked into the options bag
    expect(observed).toHaveLength(1);
    expect(observed[0]!.options).toEqual({
      force: true,
      overrideProfile: "fast-profile",
      precomputedEstimate: 1234,
      minKeepRecentUserTurns: 0,
      actorTrustClass: "guardian",
    });
  });

  test("forwards fixedTailStartIndex to the manager", async () => {
    // GIVEN a manager and a fixed-boundary compaction context
    const observed = registerManager("conv-fixed", makeResult());

    // WHEN defaultCompact runs with a fixed tail boundary
    await defaultCompact({
      conversationId: "conv-fixed",
      messages: [],
      force: true,
      fixedTailStartIndex: 4,
    });

    // THEN the manager received the boundary in its options bag
    expect(observed).toHaveLength(1);
    expect(observed[0]!.options).toEqual({
      force: true,
      fixedTailStartIndex: 4,
    });
  });

  test("rejects overflowSignal combined with fixedTailStartIndex", async () => {
    // GIVEN a manager that records any compaction entry point
    const calls: string[] = [];
    fakeContextWindowManagers.set("conv-conflict", {
      maybeCompact: async () => {
        calls.push("maybeCompact");
        return makeResult();
      },
      recoverContextOverflow: async () => {
        calls.push("recoverContextOverflow");
        return makeResult();
      },
    });

    // WHEN defaultCompact runs with both an overflow signal and a fixed boundary
    // THEN the request is rejected before reaching the manager
    await expect(
      defaultCompact({
        conversationId: "conv-conflict",
        messages: [],
        overflowSignal: { actualTokens: 250_000, isInteractive: true },
        fixedTailStartIndex: 4,
      }),
    ).rejects.toThrow(/mutually exclusive/);
    expect(calls).toEqual([]);
  });
});

mock.module("../plugins/defaults/compaction/manager-store.js", () => ({
  createContextWindowManager: () => undefined,
  getContextWindowManager: (conversationId: string) =>
    fakeContextWindowManagers.get(conversationId),
  disposeContextWindowManager: (conversationId: string) => {
    fakeContextWindowManagers.delete(conversationId);
  },
}));

/**
 * Tests that successful compaction LLM calls land an `llm_request_logs`
 * row with `call_site = "compactionAgent"`. The compactor opts out of
 * automatic usage tracking (`usageTracking: "manual"`), so its calls
 * otherwise never reach `recordRequestLog` via the agent-loop
 * dispatcher. This test pins the explicit instrumentation in
 * `compactor.ts` so visibility doesn't silently regress.
 */

await initializeDb();

const loggedRows = () => getRequestLogsByConversationId(convId);

const TAIL_TIMESTAMP =
  "2026-05-21 (Thursday) 10:00:00 -05:00 (America/Chicago)";

const compactionResponse = `
<compaction_result>
<summary>
Earlier turns summarized here.
</summary>

<key_state>
- Nothing critical pending.
</key_state>

<tail_start timestamp="${TAIL_TIMESTAMP}" preview="tail anchor message" />
</compaction_result>
`;

const RAW_REQUEST = { model: "mock-model", messages: [] };
const RAW_RESPONSE = { id: "resp-1", content: compactionResponse };

function makeDefaultCompactProvider(): Provider {
  return {
    name: "mock-provider",
    sendMessage: async () => ({
      content: [{ type: "text", text: compactionResponse }],
      model: "mock-model",
      actualProvider: "actual-mock-provider",
      usage: { inputTokens: 100, outputTokens: 50 },
      stopReason: "end_turn",
      rawRequest: RAW_REQUEST,
      rawResponse: RAW_RESPONSE,
    }),
  };
}

function makeProviderWithoutRaw(): Provider {
  return {
    name: "mock-provider",
    sendMessage: async () => ({
      content: [{ type: "text", text: compactionResponse }],
      model: "mock-model",
      usage: { inputTokens: 100, outputTokens: 50 },
      stopReason: "end_turn",
      // rawRequest/rawResponse intentionally absent — best-effort skip path.
    }),
  };
}

let convSeq = 0;

const userText = (text: string): Message => ({
  role: "user",
  content: [{ type: "text", text }],
});

const userTextWithTurnContext = (text: string, timestamp: string): Message => ({
  role: "user",
  content: [
    {
      type: "text",
      text: `<turn_context>\ncurrent_time: ${timestamp}\n</turn_context>\n${text}`,
    },
  ],
});

const assistantText = (text: string): Message => ({
  role: "assistant",
  content: [{ type: "text", text }],
});

function buildMessages(): Message[] {
  return [
    userText("old user turn 1"),
    assistantText("old assistant reply 1"),
    userText("old user turn 2"),
    assistantText("old assistant reply 2"),
    userTextWithTurnContext("tail anchor message", TAIL_TIMESTAMP),
    assistantText("tail assistant reply"),
  ];
}

let convId = "";
const args = (provider: Provider) => ({
  conversationId: (convId = `conv-compaction-log-${++convSeq}`),
  messages: buildMessages(),
  provider,
  systemPrompt: "you are a test assistant",
  compaction: { enabled: true, autoThreshold: 0.7 },
  maxInputTokens: 1000,
  // Above threshold so the auto-check fires.
  previousEstimatedInputTokens: 900,
});

describe("compactor records llm_request_logs with call_site=compactionAgent", () => {
  test("successful compaction call stamps call_site = compactionAgent", async () => {
    const result = await runAssistantDrivenCompaction(
      args(makeDefaultCompactProvider()),
    );

    const rows = loggedRows();
    expect(rows.length).toBe(1);
    expect(rows[0]!.callSite).toBe("compactionAgent");
    expect(result.summaryCallSite).toBe("compactionAgent");
    expect(result.summaryResolutionCallSite).toBe("mainAgent");
    expect(rows[0]!.conversationId).toBe(convId);
    // Provider name comes from actualProvider when present.
    expect(rows[0]!.provider).toBe("actual-mock-provider");
    // Payloads should be JSON-stringified.
    expect(rows[0]!.requestPayload).toBe(JSON.stringify(RAW_REQUEST));
    expect(rows[0]!.responsePayload).toBe(JSON.stringify(RAW_RESPONSE));
  });

  test("skips persistence when provider returns no rawRequest/rawResponse", async () => {
    await runAssistantDrivenCompaction(args(makeProviderWithoutRaw()));

    // Helper short-circuits when raw payloads are absent — non-fatal.
    expect(loggedRows().length).toBe(0);
  });

  test("uses provider.name when actualProvider is absent", async () => {
    const provider: Provider = {
      name: "fallback-provider-name",
      sendMessage: async () => ({
        content: [{ type: "text", text: compactionResponse }],
        model: "mock-model",
        usage: { inputTokens: 100, outputTokens: 50 },
        stopReason: "end_turn",
        rawRequest: RAW_REQUEST,
        rawResponse: RAW_RESPONSE,
      }),
    };

    await runAssistantDrivenCompaction(args(provider));

    const rows = loggedRows();
    expect(rows.length).toBe(1);
    expect(rows[0]!.provider).toBe("fallback-provider-name");
    expect(rows[0]!.callSite).toBe("compactionAgent");
  });
});

describe("compaction result reports what actually served the summary", () => {
  test("rerouted summary carries the backup provider and profile", async () => {
    // `RetryProvider` escalated the summary call to a backup profile on
    // another provider and stamped the response, so the result must report
    // the backup even though the compactor resolved `primaryProfile`.
    const provider: Provider = {
      name: "openai",
      sendMessage: async () => ({
        content: [{ type: "text", text: compactionResponse }],
        model: "claude-sonnet-5",
        actualProvider: "anthropic",
        actualInferenceProfile: "backupProfile",
        usage: { inputTokens: 100, outputTokens: 50 },
        stopReason: "end_turn",
        rawRequest: RAW_REQUEST,
        rawResponse: RAW_RESPONSE,
      }),
    };

    const result = await runAssistantDrivenCompaction({
      ...args(provider),
      overrideProfile: "primaryProfile",
    });

    expect(result.summaryModel).toBe("claude-sonnet-5");
    expect(result.summaryActualProvider).toBe("anthropic");
    expect(result.summaryActualInferenceProfile).toBe("backupProfile");
    // The primary's resolution is still reported, just outranked downstream.
    expect(result.summaryOverrideProfile).toBe("primaryProfile");
    // Request log and usage attribution share the observability call site.
    expect(result.summaryCallSite).toBe("compactionAgent");
    expect(result.summaryResolutionCallSite).toBe("mainAgent");
    expect(loggedRows()[0]!.callSite).toBe("compactionAgent");
    // Same value the request log recorded: one source of truth, not two.
    expect(loggedRows()[0]!.provider).toBe("anthropic");
  });

  test("non-rerouted summary carries the configured provider and no profile", async () => {
    const provider: Provider = {
      name: "openai",
      sendMessage: async () => ({
        content: [{ type: "text", text: compactionResponse }],
        model: "mock-model",
        usage: { inputTokens: 100, outputTokens: 50 },
        stopReason: "end_turn",
        rawRequest: RAW_REQUEST,
        rawResponse: RAW_RESPONSE,
      }),
    };

    const result = await runAssistantDrivenCompaction({
      ...args(provider),
      overrideProfile: "primaryProfile",
    });

    expect(result.summaryActualProvider).toBe("openai");
    expect(result.summaryActualInferenceProfile).toBeUndefined();
    expect(result.summaryOverrideProfile).toBe("primaryProfile");
  });
});

/**
 * Caller-fixed tail boundary in `runAssistantDrivenCompaction`.
 *
 * With `fixedTailStartIndex` set, the caller pins the cut: the model writes
 * the summary but does not choose a `<tail_start>`, and no token-budget
 * forward-cut applies. Only the tool-pairing back-walk still adjusts the
 * boundary, as defense-in-depth.
 */

await initializeDb();

function turnTimestamp(turn: number): string {
  const hour = String(10 + Math.floor(turn / 60)).padStart(2, "0");
  const minute = String(turn % 60).padStart(2, "0");
  return `2026-05-21 (Thursday) ${hour}:${minute}:00 -05:00 (America/Chicago)`;
}

function servedSummaryUserTurn(turn: number, body: string): Message {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `<turn_context>\ncurrent_time: ${turnTimestamp(
          turn,
        )}\n</turn_context>\n[U${turn}] ${body}`,
      },
    ],
  };
}

function servedSummaryAssistantTurn(turn: number, body: string): Message {
  return {
    role: "assistant",
    content: [{ type: "text", text: `[A${turn}] ${body}` }],
  };
}

const SUMMARY =
  "Alice and Bob discussed onboarding at user@example.com — summarized in my own voice.";

/** Fixed-boundary responses carry no `<tail_start>` — the caller owns the cut. */
const FIXED_RESPONSE = `<compaction_result>
<summary>
${SUMMARY}
</summary>
<key_state>
- Nothing critical pending.
</key_state>
</compaction_result>`;

function responseWithTailStart(tailTurn: number, preview: string): string {
  return `<compaction_result>
<summary>
${SUMMARY}
</summary>
<key_state>
- Nothing critical pending.
</key_state>
<tail_start timestamp="${turnTimestamp(tailTurn)}" preview="${preview}" />
</compaction_result>`;
}

function makeServedSummaryProvider(response: string): {
  provider: Provider;
  callCount: () => number;
} {
  let calls = 0;
  const provider: Provider = {
    name: "mock-provider",
    sendMessage: async () => {
      calls++;
      return {
        content: [{ type: "text", text: response }],
        model: "mock-model",
        usage: { inputTokens: 100, outputTokens: 50 },
        stopReason: "end_turn",
      };
    },
  };
  return { provider, callCount: () => calls };
}

function plainConversation(turns: number, body = "turn body"): Message[] {
  const messages: Message[] = [];
  for (let i = 0; i < turns; i++) {
    messages.push(servedSummaryUserTurn(i, `Alice says: ${body}`));
    messages.push(
      servedSummaryAssistantTurn(i, `Bob's assistant replies: ${body}`),
    );
  }
  return messages;
}

describe("runAssistantDrivenCompaction — caller-fixed tail boundary", () => {
  test("uses the fixed index verbatim when the response has no tail_start", async () => {
    const messages = plainConversation(10);
    const fixedIndex = 12; // user turn 6 — a clean user boundary.
    const { provider } = makeServedSummaryProvider(FIXED_RESPONSE);

    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider,
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 100_000,
      previousEstimatedInputTokens: 90_000,
      force: true,
      fixedTailStartIndex: fixedIndex,
    });

    expect(result.compacted).toBe(true);
    expect(result.compactedMessages).toBe(fixedIndex);
    expect(result.preservedTailMessages).toBe(messages.length - fixedIndex);
    // Summary heads the rebuilt history; the tail follows verbatim.
    expect(result.messages[0]?.role).toBe("assistant");
    const tail = result.messages.slice(1);
    expect(tail.length).toBe(messages.length - fixedIndex);
    expect(tail[0]?.role).toBe("user");
  });

  test("ignores a model-emitted tail_start when the boundary is fixed", async () => {
    const messages = plainConversation(10);
    const fixedIndex = 12;
    // The model volunteers a cut at turn 2 (index 4) — it must be ignored.
    const { provider } = makeServedSummaryProvider(
      responseWithTailStart(2, "Alice says: turn body"),
    );

    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider,
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 100_000,
      previousEstimatedInputTokens: 90_000,
      force: true,
      fixedTailStartIndex: fixedIndex,
    });

    expect(result.compacted).toBe(true);
    expect(result.compactedMessages).toBe(fixedIndex);
    expect(result.preservedTailMessages).toBe(messages.length - fixedIndex);
  });

  test("walks the fixed boundary back when it would split a tool_use/tool_result pair", async () => {
    const toolUse: Message = {
      role: "assistant",
      content: [{ type: "tool_use", id: "X", name: "Bash", input: {} }],
    };
    const toolResult: Message = {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "X", content: "ok" }],
    };
    // [u0, a0, u1, tool_use, tool_result, a1, u2, a2]
    const messages: Message[] = [
      servedSummaryUserTurn(0, "Alice opens the conversation"),
      servedSummaryAssistantTurn(0, "greeting reply"),
      servedSummaryUserTurn(1, "Alice asks to run a command"),
      toolUse,
      toolResult,
      servedSummaryAssistantTurn(1, "command finished"),
      servedSummaryUserTurn(2, "Alice follows up"),
      servedSummaryAssistantTurn(2, "final reply"),
    ];
    const { provider } = makeServedSummaryProvider(FIXED_RESPONSE);

    // Index 4 opens on the tool_result — cutting there would orphan tool_use X.
    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider,
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 100_000,
      previousEstimatedInputTokens: 90_000,
      force: true,
      fixedTailStartIndex: 4,
    });

    expect(result.compacted).toBe(true);
    // The back-walk lands on index 2 (the user turn that opens the exchange).
    expect(result.compactedMessages).toBe(2);
    expect(result.preservedTailMessages).toBe(6);
    const tail = result.messages.slice(1);
    const opensWithToolResult =
      tail[0]?.role === "user" &&
      tail[0].content.some((b) => b.type === "tool_result");
    expect(opensWithToolResult).toBe(false);
  });

  test("applies no budget forward-cut even when the preserved tail is enormous", async () => {
    // Heavy bodies so the tail estimate dwarfs the target — the model-chosen
    // path would advance the cut; the fixed path must not.
    const messages = plainConversation(
      40,
      "a long body that carries real token weight in the estimate. ".repeat(4),
    );
    const fixedIndex = 4; // keep 76 heavy messages.
    const { provider } = makeServedSummaryProvider(FIXED_RESPONSE);

    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider,
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 100_000,
      // Unreachably tiny budget — must be ignored in fixed mode.
      targetTokens: 1,
      previousEstimatedInputTokens: 90_000,
      force: true,
      fixedTailStartIndex: fixedIndex,
    });

    expect(result.compacted).toBe(true);
    expect(result.preservedTailMessages).toBe(messages.length - fixedIndex);
    expect(result.tailFloorReached).toBe(false);
    // No span was dropped, so the summary carries no truncation notice.
    const summaryBlock = result.messages[0]?.content.find(
      (b) => b.type === "text",
    );
    expect(
      summaryBlock && "text" in summaryBlock ? summaryBlock.text : "",
    ).not.toContain("Context budget enforcement");
  });

  test.each([
    ["zero", 0],
    ["past the end", 20],
    ["non-integer", 3.5],
  ])(
    "returns a non-compacted result for an out-of-range fixed index (%s)",
    async (_label, fixedIndex) => {
      const messages = plainConversation(10);
      const { provider, callCount } = makeServedSummaryProvider(FIXED_RESPONSE);

      const result = await runAssistantDrivenCompaction({
        conversationId: "conv-test",
        messages,
        provider,
        systemPrompt: "system",
        compaction: { enabled: true, autoThreshold: 0.7 },
        maxInputTokens: 100_000,
        previousEstimatedInputTokens: 90_000,
        force: true,
        fixedTailStartIndex: fixedIndex,
      });

      expect(result.compacted).toBe(false);
      expect(result.reason).toBe("fixed boundary out of range");
      expect(result.messages).toBe(messages);
      // Validation runs before the provider call — no summary pass is burned.
      expect(callCount()).toBe(0);
    },
  );

  test("counts compactedPersistedMessages against a non-persisted prefix", async () => {
    // Message 0 is a synthetic inherited summary with no DB row.
    const inheritedSummary: Message = {
      role: "assistant",
      content: [
        { type: "text", text: "Inherited summary from a parent fork." },
      ],
    };
    const messages: Message[] = [
      inheritedSummary,
      ...plainConversation(5), // 10 persisted messages, indices 1..10
    ];
    const fixedIndex = 7; // user turn 3 — summarizes the prefix + 6 real rows.
    const { provider } = makeServedSummaryProvider(FIXED_RESPONSE);

    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider,
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 100_000,
      previousEstimatedInputTokens: 90_000,
      force: true,
      fixedTailStartIndex: fixedIndex,
      nonPersistedPrefixCount: 1,
    });

    expect(result.compacted).toBe(true);
    expect(result.compactedMessages).toBe(fixedIndex);
    expect(result.compactedPersistedMessages).toBe(fixedIndex - 1);
  });

  test("surfaces the model's summary in summaryText", async () => {
    const messages = plainConversation(6);
    const { provider } = makeServedSummaryProvider(FIXED_RESPONSE);

    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider,
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 100_000,
      previousEstimatedInputTokens: 90_000,
      force: true,
      fixedTailStartIndex: 6,
    });

    expect(result.compacted).toBe(true);
    expect(result.summaryText).toContain(SUMMARY);
    expect(result.keyState).toContain("Nothing critical pending");
    const summaryBlock = result.messages[0]?.content.find(
      (b) => b.type === "text",
    );
    expect(
      summaryBlock && "text" in summaryBlock ? summaryBlock.text : "",
    ).toContain(SUMMARY);
  });
});

/**
 * Compaction must not surface guardian-only images to untrusted actors.
 *
 * `loadFromDb` hides guardian-provenance messages (and their images) from
 * untrusted actors. The compaction image manifest reads the DB directly, so
 * without the same provenance filter an untrusted actor's compaction turn
 * could list a guardian image, retain it, and re-attach its bytes — leaking
 * content the actor was never allowed to see. `collectImageManifest` applies
 * the identical trust filter so this cannot happen.
 */

await initializeDb();

// 1x1 transparent PNG.
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function resetTables(): void {
  const db = getDb();
  db.run("DELETE FROM message_attachments");
  db.run("DELETE FROM attachments");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
}

async function addImageMessage(
  conversationId: string,
  provenanceTrustClass:
    | "guardian"
    | "trusted_contact"
    | "unverified_contact"
    | "unknown",
  filename: string,
): Promise<void> {
  const inserted = await addMessage(
    conversationId,
    "user",
    JSON.stringify([{ type: "text", text: filename }]),
    {
      metadata: { provenanceTrustClass },
      skipIndexing: true,
    },
  );
  await attachInlineAttachmentToMessage(
    inserted.id,
    0,
    filename,
    "image/png",
    PNG_1X1_BASE64,
  );
}

describe("collectImageManifest trust filtering", () => {
  beforeEach(resetTables);

  test("untrusted actor manifest excludes guardian images", async () => {
    // GIVEN a conversation with a guardian image and an unknown-actor image
    const conv = createConversation();
    await addImageMessage(conv.id, "guardian", "guardian-secret.png");
    await addImageMessage(conv.id, "unknown", "visitor.png");

    // WHEN the manifest is built for an untrusted ("unknown") actor
    const manifest = collectImageManifest(conv.id, "unknown");

    // THEN only the untrusted actor's own image is listed
    const filenames = manifest.map((e) => e.filename);
    expect(filenames).toContain("visitor.png");
    expect(filenames).not.toContain("guardian-secret.png");
  });

  test("guardian actor manifest includes all images", async () => {
    // GIVEN a conversation with a guardian image and an unknown-actor image
    const conv = createConversation();
    await addImageMessage(conv.id, "guardian", "guardian-secret.png");
    await addImageMessage(conv.id, "unknown", "visitor.png");

    // WHEN the manifest is built for the guardian
    const manifest = collectImageManifest(conv.id, "guardian");

    // THEN every image is listed
    const filenames = manifest.map((e) => e.filename);
    expect(filenames).toContain("guardian-secret.png");
    expect(filenames).toContain("visitor.png");
  });

  test("omitted trust class defaults to the untrusted filter", async () => {
    // GIVEN a conversation containing a guardian image
    const conv = createConversation();
    await addImageMessage(conv.id, "guardian", "guardian-secret.png");
    await addImageMessage(conv.id, "trusted_contact", "contact.png");

    // WHEN the manifest is built without an explicit trust class
    const manifest = collectImageManifest(conv.id);

    // THEN the guardian image is excluded (fail-closed, mirroring loadFromDb)
    const filenames = manifest.map((e) => e.filename);
    expect(filenames).toContain("contact.png");
    expect(filenames).not.toContain("guardian-secret.png");
  });

  test("unverified_contact actor manifest excludes guardian images but keeps unverified-provenance images", async () => {
    // GIVEN a conversation with a guardian image and an unverified-contact image
    const conv = createConversation();
    await addImageMessage(conv.id, "guardian", "guardian-secret.png");
    await addImageMessage(conv.id, "unverified_contact", "unverified.png");

    // WHEN the manifest is built for an unverified_contact actor
    const manifest = collectImageManifest(conv.id, "unverified_contact");

    // THEN the unverified-provenance image is listed and the guardian image
    // is excluded — unverified_contact is treated as untrusted downstream.
    const filenames = manifest.map((e) => e.filename);
    expect(filenames).toContain("unverified.png");
    expect(filenames).not.toContain("guardian-secret.png");
  });
});

describe("collectImageManifest fixed-boundary row bound", () => {
  beforeEach(resetTables);

  test("endRowIndex excludes images at and after the boundary row", async () => {
    // GIVEN three image messages (rows 0, 1, 2)
    const conv = createConversation();
    await addImageMessage(conv.id, "guardian", "head-1.png");
    await addImageMessage(conv.id, "guardian", "head-2.png");
    await addImageMessage(conv.id, "guardian", "tail.png");

    // WHEN the manifest is bounded to rows before index 2
    const manifest = collectImageManifest(conv.id, "guardian", 2);

    // THEN only head images are offered for retention
    const filenames = manifest.map((e) => e.filename);
    expect(filenames).toEqual(["head-1.png", "head-2.png"]);
  });

  test("omitted endRowIndex keeps the whole-conversation manifest", async () => {
    // GIVEN two image messages
    const conv = createConversation();
    await addImageMessage(conv.id, "guardian", "first.png");
    await addImageMessage(conv.id, "guardian", "second.png");

    // WHEN the manifest is built without a boundary (auto-compaction path)
    const manifest = collectImageManifest(conv.id, "guardian");

    // THEN every image is listed
    expect(manifest.map((e) => e.filename)).toEqual([
      "first.png",
      "second.png",
    ]);
  });

  test("boundary slices the full row list before the trust filter", async () => {
    // GIVEN guardian and unknown images interleaved across rows 0-2
    const conv = createConversation();
    await addImageMessage(conv.id, "guardian", "guardian-head.png");
    await addImageMessage(conv.id, "unknown", "visitor-head.png");
    await addImageMessage(conv.id, "unknown", "visitor-tail.png");

    // WHEN an untrusted manifest is bounded to rows before index 2
    const manifest = collectImageManifest(conv.id, "unknown", 2);

    // THEN the boundary indexes the unfiltered row list (row 2 sliced away)
    // and trust filtering still hides the guardian image from row 0
    expect(manifest.map((e) => e.filename)).toEqual(["visitor-head.png"]);
  });
});

/**
 * Deterministic low-watermark forward-cut enforcement in
 * `runAssistantDrivenCompaction`.
 *
 * When the model keeps a fat verbatim tail, the compactor advances the cut
 * forward (dropping more leading messages into the summarized region) until the
 * rebuilt-history estimate fits `targetTokens` — while never cutting past the
 * most-recent-complete-exchange floor and never orphaning tool_use/tool_result
 * pairs.
 */

await initializeDb();

function boundaryRowUserTurn(turn: number, body: string): Message {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `<turn_context>\ncurrent_time: ${turnTimestamp(
          turn,
        )}\n</turn_context>\n[U${turn}] ${body}`,
      },
    ],
  };
}

function boundaryRowAssistantTurn(turn: number, body: string): Message {
  return {
    role: "assistant",
    content: [{ type: "text", text: `[A${turn}] ${body}` }],
  };
}

const BOUNDARY_ROW_SUMMARY =
  "Earlier turns summarized in the assistant's own voice.";

function boundaryRowCompactionResponse(
  tailTurn: number,
  preview: string,
): string {
  return `<compaction_result>
<summary>
${BOUNDARY_ROW_SUMMARY}
</summary>
<key_state>
- Nothing critical pending.
</key_state>
<tail_start timestamp="${turnTimestamp(tailTurn)}" preview="${preview}" />
</compaction_result>`;
}

describe("runAssistantDrivenCompaction — low-watermark forward cut", () => {
  test("advances the model's tail forward until the rebuilt history fits the target", async () => {
    // 40 turns = 80 messages, each user body is heavy so the verbatim tail is
    // expensive. The model anchors its tail at turn 4 (keeping ~72 messages);
    // the forward-cut must advance far past that to meet the target.
    const messages: Message[] = [];
    for (let i = 0; i < 40; i++) {
      messages.push(
        boundaryRowUserTurn(
          i,
          "User message with a fairly long body so that each turn carries real token weight in the estimate. ".repeat(
            3,
          ),
        ),
      );
      messages.push(
        boundaryRowAssistantTurn(
          i,
          "Assistant reply, also reasonably long to contribute estimate weight. ".repeat(
            3,
          ),
        ),
      );
    }

    const targetTokens = 1500;
    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider: makeProvider(
        boundaryRowCompactionResponse(
          4,
          "User message with a fairly long body",
        ),
      ),
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 100_000,
      targetTokens,
      previousEstimatedInputTokens: 90_000,
    });

    expect(result.compacted).toBe(true);

    // The rebuilt history (summary + verbatim tail) lands at or below target.
    const estimate = estimatePromptTokens(result.messages, "system", {
      providerName: "mock-provider",
    });
    expect(estimate).toBeLessThanOrEqual(targetTokens);

    // The forward-cut advanced well past the model's chosen anchor (turn 4 →
    // index 8): far fewer tail messages survive than the model kept.
    expect(result.preservedTailMessages).toBeLessThan(messages.length - 8);
    expect(result.preservedTailMessages).toBeGreaterThan(0);

    // The cut found a tail that fits the budget, so the floor was not the
    // binding constraint — no futile-retry signal.
    expect(result.tailFloorReached).toBe(false);
  });

  test("never advances past the most-recent-complete-exchange floor", async () => {
    // A small conversation where the target is unreachably tiny: the cut must
    // still preserve at least the last complete user→assistant exchange.
    const messages: Message[] = [];
    for (let i = 0; i < 6; i++) {
      messages.push(boundaryRowUserTurn(i, "short user turn body here"));
      messages.push(
        boundaryRowAssistantTurn(i, "short assistant reply body here"),
      );
    }

    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider: makeProvider(
        boundaryRowCompactionResponse(1, "short user turn body here"),
      ),
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 100_000,
      // Target far below anything achievable — forces the cut to the floor.
      targetTokens: 1,
      previousEstimatedInputTokens: 90_000,
    });

    expect(result.compacted).toBe(true);
    // The last complete exchange (final user + final assistant) survives: the
    // floor is the start of that exchange, so at least 2 tail messages remain.
    expect(result.preservedTailMessages).toBeGreaterThanOrEqual(2);
    // The tail still opens on a user turn (clean forward-cut boundary).
    const tail = result.messages.slice(
      result.messages.length - (result.preservedTailMessages ?? 0),
    );
    expect(tail[0]?.role).toBe("user");
    // The cut advanced to the floor but the surviving tail is still over the
    // (unreachably tiny) target — this is the floor-dominated case the
    // window-manager uses to skip a futile retry.
    expect(result.tailFloorReached).toBe(true);
  });

  test("forward cut lands on a clean user boundary, never orphaning a tool_result", async () => {
    // Build: [u0,a0, u1,a1(tool_use X), u2(tool_result X), a2, u3,a3].
    // The model anchors at turn 0; a naive forward cut could land on the
    // tool_result-only user message and orphan tool_use X. The boundary check
    // must skip it.
    const toolUse: Message = {
      role: "assistant",
      content: [{ type: "tool_use", id: "X", name: "Bash", input: {} }],
    };
    const toolResult: Message = {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "X", content: "ok" }],
    };
    const messages: Message[] = [
      boundaryRowUserTurn(
        0,
        "first user turn with a long body to weigh the estimate. ".repeat(4),
      ),
      boundaryRowAssistantTurn(
        0,
        "first assistant reply with a long body. ".repeat(4),
      ),
      boundaryRowUserTurn(
        1,
        "second user turn, also long, to add estimate weight. ".repeat(4),
      ),
      toolUse,
      toolResult,
      boundaryRowAssistantTurn(
        2,
        "assistant continues after the tool result. ".repeat(4),
      ),
      boundaryRowUserTurn(3, "final user turn body"),
      boundaryRowAssistantTurn(3, "final assistant reply body"),
    ];

    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider: makeProvider(
        boundaryRowCompactionResponse(1, "second user turn, also long"),
      ),
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 100_000,
      // Small target to force forward advancement past the tool cluster.
      targetTokens: 200,
      previousEstimatedInputTokens: 90_000,
    });

    expect(result.compacted).toBe(true);
    const tail = result.messages.slice(
      result.messages.length - (result.preservedTailMessages ?? 0),
    );
    // The tail must not open with an orphaned tool_result.
    const opensWithToolResult =
      tail[0]?.role === "user" &&
      tail[0].content.some((b) => b.type === "tool_result");
    expect(opensWithToolResult).toBe(false);
  });

  test("keeps the model's tail untouched when it already fits the budget", async () => {
    // 10 turns = 20 messages; the model anchors its tail at turn 4 (index 8)
    // and the target is far above the rebuilt-history estimate. Enforcement
    // must not advance the cut at all — the cut is enforcement, not
    // optimization.
    const messages: Message[] = [];
    for (let i = 0; i < 10; i++) {
      messages.push(boundaryRowUserTurn(i, "short user turn body here"));
      messages.push(
        boundaryRowAssistantTurn(i, "short assistant reply body here"),
      );
    }

    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider: makeProvider(
        boundaryRowCompactionResponse(4, "short user turn body here"),
      ),
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 100_000,
      targetTokens: 50_000,
      previousEstimatedInputTokens: 90_000,
    });

    expect(result.compacted).toBe(true);
    // The model's cut (turn 4 → index 8) keeps messages 8..19 = 12 messages.
    expect(result.preservedTailMessages).toBe(12);
    // No span was dropped, so the summary carries no truncation notice.
    const summaryBlock = result.messages[0]?.content.find(
      (b) => b.type === "text",
    );
    expect(
      summaryBlock && "text" in summaryBlock ? summaryBlock.text : "",
    ).not.toContain("Context budget enforcement");
  });

  test("acknowledges the span dropped by an advanced cut in the summary message", async () => {
    // Same shape as the first test: a heavy conversation where the model's
    // tail choice overshoots the budget and the cut must advance. The span
    // between the model's cut and the enforced cut is in neither the
    // summary's detail nor the retained tail, so the summary message must
    // carry an explicit truncation notice.
    const messages: Message[] = [];
    for (let i = 0; i < 40; i++) {
      messages.push(
        boundaryRowUserTurn(
          i,
          "User message with a fairly long body so that each turn carries real token weight in the estimate. ".repeat(
            3,
          ),
        ),
      );
      messages.push(
        boundaryRowAssistantTurn(
          i,
          "Assistant reply, also reasonably long to contribute estimate weight. ".repeat(
            3,
          ),
        ),
      );
    }

    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider: makeProvider(
        boundaryRowCompactionResponse(
          4,
          "User message with a fairly long body",
        ),
      ),
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 100_000,
      targetTokens: 1500,
      previousEstimatedInputTokens: 90_000,
    });

    expect(result.compacted).toBe(true);
    const summaryBlock = result.messages[0]?.content.find(
      (b) => b.type === "text",
    );
    const summaryTextOut =
      summaryBlock && "text" in summaryBlock ? summaryBlock.text : "";
    // The notice names the dropped span (count by role) so the loss is
    // visible in-context rather than silent.
    expect(summaryTextOut).toContain("Context budget enforcement");
    expect(summaryTextOut).toMatch(
      /\d+ message\(s\) \(\d+ user, \d+ assistant\)/,
    );
    // The original summary body is preserved verbatim ahead of the notice.
    expect(summaryTextOut).toContain(BOUNDARY_ROW_SUMMARY);
    // The notice also rides the DURABLE summary — applyCompactionResult
    // persists and rehydrates from `result.summaryText`, so a notice that
    // lived only on the in-memory message would vanish on reload/fork.
    expect(result.summaryText).toContain("Context budget enforcement");
    // The in-history head is the durable text in the `<context_summary>`
    // wrapper, so rehydration from the persisted column rebuilds the head
    // byte-for-byte.
    expect(summaryTextOut).toBe(wrapContextSummaryText(result.summaryText));
  });
});

beforeAll(async () => {
  await initializeDb();
});

const OLD_SCREENSHOT_DATA = "b64-old-screenshot-bytes";
const LATEST_SCREENSHOT_DATA = "b64-latest-screenshot-bytes";
const USER_ATTACHED_IMAGE_DATA = "b64-user-attached-bytes";

const assistantToolUse = (id: string): Message => ({
  role: "assistant",
  content: [{ type: "tool_use", id, name: "screenshot", input: {} }],
});

const toolResultWithImage = (id: string, data: string): Message => ({
  role: "user",
  content: [
    {
      type: "tool_result",
      tool_use_id: id,
      content: "captured",
      contentBlocks: [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data },
        },
      ],
    },
  ],
});

const userWithAttachedImage = (): Message => ({
  role: "user",
  content: [
    { type: "text", text: "here is a mockup" },
    {
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: USER_ATTACHED_IMAGE_DATA,
      },
    },
  ],
});

function serializeBlocks(messages: Message[]): string {
  return JSON.stringify(messages);
}

// Records the exact message list the provider is asked to summarize.
function recordingProvider(sink: { sent: Message[] }): Provider {
  return {
    name: "mock-provider",
    sendMessage: async (msgs: Message[]) => {
      sink.sent = msgs;
      return {
        content: [{ type: "text", text: compactionResponse }],
        model: "mock-model",
        usage: { inputTokens: 100, outputTokens: 50 },
        stopReason: "end_turn",
      };
    },
  };
}

// The summary request must carry the same media-stripped projection the agent
// loop sends on its own model calls. An unsanitized history resends every
// screenshot in the conversation; enough of them cross Anthropic's many-image
// threshold, where a stricter per-image dimension cap rejects the whole
// summary call (and trips the compaction circuit breaker).
describe("compaction summary calls — old tool-result media stripping", () => {
  test("runAssistantDrivenCompaction strips images from older tool results, keeps the latest turn's image and user-attached images, and leaves durable history untouched", async () => {
    // GIVEN a screenshot-heavy history: older tool results with images, a
    // user-attached image, and a most-recent tool result with an image
    const messages: Message[] = [
      userWithAttachedImage(),
      assistantToolUse("tu_old_1"),
      toolResultWithImage("tu_old_1", OLD_SCREENSHOT_DATA),
      userTextWithTurnContext("tail anchor message", TAIL_TIMESTAMP),
      assistantToolUse("tu_latest"),
      toolResultWithImage("tu_latest", LATEST_SCREENSHOT_DATA),
    ];

    // AND a snapshot of the caller's array so we can assert it is not mutated
    const inputSnapshot = serializeBlocks(messages);
    const sink = { sent: [] };

    // WHEN compaction runs over that history
    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-media-strip",
      messages,
      provider: recordingProvider(sink),
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      // Large budget so the request is not front-truncated — this test
      // exercises the media-strip sanitizer, not the truncation fallback.
      maxInputTokens: 100000,
      previousEstimatedInputTokens: 90000,
    });

    // THEN older tool-result screenshots are replaced with a text marker
    const sentSerialized = serializeBlocks(sink.sent);
    expect(sentSerialized).not.toContain(OLD_SCREENSHOT_DATA);
    expect(sentSerialized).toContain("binary data removed to save context");

    // AND the most recent tool-result turn keeps its image (the model may
    // still need it), as do images the user attached directly
    expect(sentSerialized).toContain(LATEST_SCREENSHOT_DATA);
    expect(sentSerialized).toContain(USER_ATTACHED_IMAGE_DATA);

    // AND the caller's durable history array is left byte-for-byte untouched,
    // so persisted messages keep the original rich blocks
    expect(serializeBlocks(messages)).toBe(inputSnapshot);
    expect(result.compacted).toBe(true);
  });
});

beforeAll(async () => {
  await initializeDb();
});

function makeMediaStripProvider(): Provider {
  return {
    name: "mock-provider",
    sendMessage: async () => ({
      content: [{ type: "text", text: compactionResponse }],
      model: "mock-model",
      usage: { inputTokens: 100, outputTokens: 50 },
      stopReason: "end_turn",
    }),
  };
}

describe("runAssistantDrivenCompaction — preservedTailMessages count", () => {
  test("reflects the pre-strip tail size so the reported cut point matches the user-visible split", async () => {
    const messages: Message[] = [
      userText("old user turn 1"),
      assistantText("old assistant reply 1"),
      userText("old user turn 2"),
      userTextWithTurnContext("tail anchor message", TAIL_TIMESTAMP),
      userText("<system_reminder>\nstale reminder\n</system_reminder>"),
      userText("<knowledge_base>\nstale pkb\n</knowledge_base>"),
      assistantText("most recent assistant reply"),
    ];

    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider: makeMediaStripProvider(),
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 1000,
      previousEstimatedInputTokens: 900,
    });

    expect(result.compacted).toBe(true);
    expect(result.preservedTailMessages).toBe(4);
  });
});

/**
 * Compaction must never bake invalid image bytes into the rebuilt history.
 *
 * Retained images are re-hydrated from the attachment store and re-optimized
 * at compaction time. If that pipeline yields bytes that no longer parse as an
 * image (e.g. a corrupt conversion-cache entry), embedding them would make the
 * provider reject EVERY subsequent turn with a 400: the conversation wedges
 * until the block is manually removed. `buildRetainedImageBlocks` drops such
 * payloads instead.
 */

await initializeDb();

// 1x1 transparent PNG.
// Declared image/png, but the bytes are not any known image format:
// the stand-in for a corrupted payload surviving in the pipeline.
const GARBAGE_BASE64 = Buffer.from("definitely not an image").toString(
  "base64",
);

async function addPreservedTailImageMessage(
  conversationId: string,
  filename: string,
  dataBase64: string,
): Promise<void> {
  const inserted = await addMessage(
    conversationId,
    "user",
    JSON.stringify([{ type: "text", text: filename }]),
    {
      metadata: { provenanceTrustClass: "guardian" },
      skipIndexing: true,
    },
  );
  await attachInlineAttachmentToMessage(
    inserted.id,
    0,
    filename,
    "image/png",
    dataBase64,
  );
}

describe("buildRetainedImageBlocks corrupt-bytes gate", () => {
  beforeEach(resetTables);

  test("valid image bytes are retained", async () => {
    const conv = createConversation();
    await addPreservedTailImageMessage(conv.id, "good.png", PNG_1X1_BASE64);
    const manifest = collectImageManifest(conv.id, "guardian");

    const { blocks, resolved, missing } = await buildRetainedImageBlocks(
      ["good.png"],
      manifest,
    );

    expect(resolved).toEqual(["good.png"]);
    expect(missing).toEqual([]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].source.type).toBe("base64");
  });

  test("bytes that do not parse as an image are dropped, not embedded", async () => {
    const conv = createConversation();
    await addPreservedTailImageMessage(conv.id, "corrupt.png", GARBAGE_BASE64);
    await addPreservedTailImageMessage(conv.id, "good.png", PNG_1X1_BASE64);
    const manifest = collectImageManifest(conv.id, "guardian");

    const { blocks, resolved, missing } = await buildRetainedImageBlocks(
      ["corrupt.png", "good.png"],
      manifest,
    );

    // The corrupt payload is dropped (not listed as manifest-missing, since
    // it resolved fine; its bytes were the problem) and the valid one
    // survives.
    expect(resolved).toEqual(["good.png"]);
    expect(missing).toEqual([]);
    expect(blocks).toHaveLength(1);
  });

  test("a truncated JPEG (valid SOI header, no EOI) is dropped", async () => {
    // A JPEG torn mid-write keeps its SOI header, so a format sniff alone
    // accepts it; the gate must also require an EOI marker.
    const tornJpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
      Buffer.from("JFIF\0"),
      Buffer.alloc(64),
    ]).toString("base64");
    const conv = createConversation();
    await addPreservedTailImageMessage(conv.id, "torn.jpg", tornJpeg);
    const manifest = collectImageManifest(conv.id, "guardian");

    const { blocks, resolved, missing } = await buildRetainedImageBlocks(
      ["torn.jpg"],
      manifest,
    );

    expect(resolved).toEqual([]);
    expect(missing).toEqual([]);
    expect(blocks).toHaveLength(0);
  });

  test("a retained block carries the attachment id it rehydrated from", async () => {
    // The rebuilt block is inline bytes, so this id is the only handle left on
    // the row it came from. Camera-frame retention matches on it: without it a
    // frame compaction chose to keep would be invisible to every later pass.
    const conv = createConversation();
    await addPreservedTailImageMessage(conv.id, "good.png", PNG_1X1_BASE64);
    const manifest = collectImageManifest(conv.id, "guardian");

    const { blocks } = await buildRetainedImageBlocks(["good.png"], manifest);

    expect(blocks).toHaveLength(1);
    expect(blocks[0]._attachmentId).toBe(manifest[0].attachmentId);
    expect(blocks[0]._attachmentId).toBeTruthy();
  });

  test("unresolvable filenames still land in missing", async () => {
    const conv = createConversation();
    await addPreservedTailImageMessage(conv.id, "good.png", PNG_1X1_BASE64);
    const manifest = collectImageManifest(conv.id, "guardian");

    const { blocks, resolved, missing } = await buildRetainedImageBlocks(
      ["never-uploaded.png", "good.png"],
      manifest,
    );

    expect(missing).toEqual(["never-uploaded.png"]);
    expect(resolved).toEqual(["good.png"]);
    expect(blocks).toHaveLength(1);
  });
});

/**
 * The compaction summary call bounds its own input to the context window.
 *
 * With no tool pair to anchor an emergency split, an overflow recovery routes
 * the full conversation straight into `runAssistantDrivenCompaction`. If that
 * history exceeds the window, the summary call must front-truncate its own
 * request or it overflows in turn and recovery stalls. Below the window the
 * request is sent untouched so its prefix stays byte-aligned with the agent's
 * warm cache (the budget-path cache reuse must not regress).
 */

await initializeDb();

const TRUNCATION_MARKER = "summary covers only the visible portion";

function corruptGateUserTurn(turn: number, body: string): Message {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `<turn_context>\ncurrent_time: ${turnTimestamp(
          turn,
        )}\n</turn_context>\n[U${turn}] ${body}`,
      },
    ],
  };
}

function corruptGateAssistantTurn(turn: number, body: string): Message {
  return {
    role: "assistant",
    content: [{ type: "text", text: `[A${turn}] ${body}` }],
  };
}

const CORRUPT_GATE_SUMMARY =
  "Earlier turns summarized in the assistant's own voice.";

function corruptGateCompactionResponse(
  tailTurn: number,
  preview: string,
): string {
  return `<compaction_result>
<summary>
${CORRUPT_GATE_SUMMARY}
</summary>
<key_state>
- Nothing critical pending.
</key_state>
<tail_start timestamp="${turnTimestamp(tailTurn)}" preview="${preview}" />
</compaction_result>`;
}

function makeCapturingProvider(response: string): {
  provider: Provider;
  lastRequest: () => Message[] | null;
} {
  let captured: Message[] | null = null;
  const provider: Provider = {
    name: "mock-provider",
    sendMessage: async (messages: Message[]) => {
      captured = messages;
      return {
        content: [{ type: "text", text: response }],
        model: "mock-model",
        usage: { inputTokens: 100, outputTokens: 50 },
        stopReason: "end_turn",
      };
    },
  };
  return { provider, lastRequest: () => captured };
}

function estimate(messages: Message[]): number {
  return estimatePromptTokens(messages, "system", {
    providerName: "mock-provider",
  });
}

describe("runAssistantDrivenCompaction — summary call self-truncation", () => {
  test("front-truncates the outbound request when the full history exceeds the context window", async () => {
    // GIVEN a tool-pair-free history whose estimate exceeds the window, so an
    // overflow recovery would route it straight into the summary call.
    const messages: Message[] = [];
    for (let i = 0; i < 40; i++) {
      messages.push(
        corruptGateUserTurn(
          i,
          "Heavy user turn body that carries real weight. ".repeat(8),
        ),
      );
      messages.push(
        corruptGateAssistantTurn(
          i,
          "Heavy assistant reply that also carries weight. ".repeat(8),
        ),
      );
    }

    const maxInputTokens = 10_000;
    // Budget mirrors compactor.compactionPrefixBudget: window minus the
    // instruction reserve (800) and the 15% output reserve.
    const prefixBudget =
      maxInputTokens - 800 - Math.floor(maxInputTokens * 0.15);
    expect(estimate(messages)).toBeGreaterThan(prefixBudget);

    const { provider, lastRequest } = makeCapturingProvider(
      corruptGateCompactionResponse(38, "Heavy user turn body"),
    );

    // WHEN the summary call runs against that oversized history.
    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider,
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens,
      force: true,
      previousEstimatedInputTokens: 90_000,
    });

    expect(result.compacted).toBe(true);

    // THEN the request actually sent fits within the context window.
    const sent = lastRequest();
    expect(sent).not.toBeNull();
    expect(estimate(sent ?? [])).toBeLessThan(maxInputTokens);

    // AND it opens with a marker noting the dropped leading messages so the
    // model knows the summary covers only the visible portion.
    const firstBlock = sent?.[0]?.content[0];
    const firstText = firstBlock && "text" in firstBlock ? firstBlock.text : "";
    expect(firstText).toContain(TRUNCATION_MARKER);
  });

  test("sends the full history untouched when it already fits below the budget", async () => {
    // GIVEN a small history whose estimate is well under the window — the
    // common budget-triggered compaction.
    const messages: Message[] = [];
    for (let i = 0; i < 8; i++) {
      messages.push(corruptGateUserTurn(i, "short user turn body"));
      messages.push(corruptGateAssistantTurn(i, "short assistant reply body"));
    }

    const maxInputTokens = 200_000;
    const prefixBudget =
      maxInputTokens - 800 - Math.floor(maxInputTokens * 0.15);
    expect(estimate(messages)).toBeLessThan(prefixBudget);

    const { provider, lastRequest } = makeCapturingProvider(
      corruptGateCompactionResponse(6, "short user turn body"),
    );

    // WHEN the summary call runs against the below-budget history.
    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider,
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens,
      force: true,
      previousEstimatedInputTokens: 90_000,
    });

    expect(result.compacted).toBe(true);

    // THEN no truncation marker is prepended and the request carries every
    // history message plus the single instruction, with the leading message
    // byte-identical to the original — keeping the prefix cache warm.
    const sent = lastRequest();
    expect(sent).not.toBeNull();
    expect(sent?.length).toBe(messages.length + 1);
    const firstBlock = sent?.[0]?.content[0];
    const firstText = firstBlock && "text" in firstBlock ? firstBlock.text : "";
    expect(firstText).not.toContain(TRUNCATION_MARKER);
    const originalFirst = messages[0]?.content[0];
    expect(firstText).toBe(
      originalFirst && "text" in originalFirst ? originalFirst.text : "",
    );
  });
});

const userToolResult = (toolUseId: string): Message => ({
  role: "user",
  content: [{ type: "tool_result", tool_use_id: toolUseId, content: "ok" }],
});

const userToolResultAndText = (toolUseId: string, text: string): Message => ({
  role: "user",
  content: [
    { type: "tool_result", tool_use_id: toolUseId, content: "ok" },
    { type: "text", text },
  ],
});

const selfTruncationToolUse = (id: string): Message => ({
  role: "assistant",
  content: [{ type: "tool_use", id, name: "Bash", input: {} }],
});

const assistantWebSearch = (id: string): Message => ({
  role: "assistant",
  content: [
    { type: "server_tool_use", id, name: "web_search", input: {} },
    { type: "web_search_tool_result", tool_use_id: id, content: [] },
  ],
});

describe("canonicalDateTimeKey", () => {
  const stored = "2026-04-02 (Thursday) 01:52:33 -05:00 (America/Chicago)";

  it("reduces the verbatim stored format to date+time", () => {
    expect(canonicalDateTimeKey(stored)).toBe("2026-04-02T01:52:33");
  });

  it("matches when the model drops the weekday parens", () => {
    expect(
      canonicalDateTimeKey("2026-04-02 01:52:33 -05:00 (America/Chicago)"),
    ).toBe("2026-04-02T01:52:33");
  });

  it("matches when the model drops the timezone parens", () => {
    expect(canonicalDateTimeKey("2026-04-02 (Thursday) 01:52:33 -05:00")).toBe(
      "2026-04-02T01:52:33",
    );
  });

  it("matches when the model emits ISO-8601 with a T separator", () => {
    expect(canonicalDateTimeKey("2026-04-02T01:52:33-05:00")).toBe(
      "2026-04-02T01:52:33",
    );
  });

  it("matches when the model emits only date and time", () => {
    expect(canonicalDateTimeKey("2026-04-02 01:52:33")).toBe(
      "2026-04-02T01:52:33",
    );
  });

  it("returns null when no date+time pair is present", () => {
    expect(canonicalDateTimeKey("hello world")).toBeNull();
    expect(canonicalDateTimeKey("2026-04-02")).toBeNull();
    expect(canonicalDateTimeKey("01:52:33")).toBeNull();
  });
});

describe("adjustTailIndexForToolPairing", () => {
  it("returns tailIndex unchanged when the tail starts on a clean user turn", () => {
    const messages: Message[] = [
      userText("hi"),
      assistantText("hello"),
      userText("how are you"),
    ];
    expect(adjustTailIndexForToolPairing(messages, 2)).toBe(2);
  });

  it("walks back past the orphan tool_result cluster to the prior user turn", () => {
    const messages: Message[] = [
      userText("setup"),
      assistantText("ok"),
      userText("run a command"),
      selfTruncationToolUse("X"),
      userToolResult("X"),
    ];
    expect(adjustTailIndexForToolPairing(messages, 4)).toBe(2);
  });

  it("keeps walking when the candidate also leads with tool_result", () => {
    const messages: Message[] = [
      userText("first"),
      userText("second"),
      selfTruncationToolUse("X1"),
      userToolResult("X1"),
      selfTruncationToolUse("X2"),
      userToolResult("X2"),
    ];
    expect(adjustTailIndexForToolPairing(messages, 5)).toBe(1);
  });

  it("returns 0 when the walk falls off the front of the array", () => {
    const messages: Message[] = [
      userToolResult("X"),
      selfTruncationToolUse("Y"),
      userToolResult("Y"),
    ];
    expect(adjustTailIndexForToolPairing(messages, 2)).toBe(0);
  });

  it("ignores server-side web_search_tool_result blocks", () => {
    const messages: Message[] = [
      userText("look it up"),
      assistantWebSearch("WS1"),
      userText("thanks"),
    ];
    expect(adjustTailIndexForToolPairing(messages, 2)).toBe(2);
  });

  it("treats mixed tool_result + text user messages as unsafe", () => {
    const messages: Message[] = [
      userText("kick off"),
      selfTruncationToolUse("X"),
      userToolResultAndText("X", "and here is more text"),
    ];
    expect(adjustTailIndexForToolPairing(messages, 2)).toBe(0);
  });

  it("returns tailIndex unchanged when tailIndex is 0", () => {
    const messages: Message[] = [userText("only one")];
    expect(adjustTailIndexForToolPairing(messages, 0)).toBe(0);
  });
});

function parsedTail(
  timestamp: string,
  preview: string,
): ParsedCompactionResult {
  return {
    summary: "summary",
    keyState: "",
    retainedImageFilenames: [],
    tailStartTimestamp: timestamp,
    tailStartPreview: preview,
  };
}

describe("resolveTailStartIndex", () => {
  const storedTs = "2026-04-02 (Thursday) 01:52:33 -05:00 (America/Chicago)";
  const userWithTs: Message = {
    role: "user",
    content: [
      {
        type: "text",
        text: `<turn_context>\ncurrent_time: ${storedTs}\n</turn_context>\nACK received. Continue.`,
      },
    ],
  };

  it("matches a user preview", () => {
    const messages: Message[] = [
      userText("setup"),
      assistantText("ok"),
      userWithTs,
      assistantText("working"),
    ];
    const timestamps = messages.map((m) =>
      m.role === "user" && m === userWithTs ? storedTs : null,
    );
    expect(
      resolveTailStartIndex(
        messages,
        timestamps,
        parsedTail("", "ACK received. Continue."),
      ),
    ).toBe(2);
  });

  it("matches an assistant preview when the timestamp misses", () => {
    const assistant = assistantText(
      "Found the duplicate. Let me fix it - replace one duplicate with a single entry.",
    );
    const messages: Message[] = [
      userText("setup"),
      assistantText("earlier reply"),
      userText("please dedupe"),
      assistant,
      userText("thanks"),
    ];
    const timestamps = messages.map(() => null);
    expect(
      resolveTailStartIndex(
        messages,
        timestamps,
        parsedTail(
          "1999-01-01 00:00:00",
          "Found the duplicate. Let me fix it - replace one duplicate w",
        ),
      ),
    ).toBe(3);
  });

  it("returns null when neither timestamp nor preview matches", () => {
    const messages: Message[] = [userText("hello"), assistantText("hi there")];
    expect(
      resolveTailStartIndex(
        messages,
        [null, null],
        parsedTail("1999-01-01 00:00:00", "no such text in this history"),
      ),
    ).toBeNull();
  });
});

describe("parseCompactionResult tail_start", () => {
  const summaryBlock = `<compaction_result>
<summary>
Earlier work, in my voice.
</summary>
<key_state>
- pending
</key_state>
`;

  it("accepts a preview-only tail_start", () => {
    const parsed = parseCompactionResult(
      `${summaryBlock}<tail_start preview="Found the duplicate. Let me fix it" />
</compaction_result>`,
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.tailStartTimestamp).toBe("");
    expect(parsed?.tailStartPreview).toBe("Found the duplicate. Let me fix it");
  });

  it("rejects a tail_start with neither timestamp nor preview", () => {
    expect(
      parseCompactionResult(`${summaryBlock}<tail_start />
</compaction_result>`),
    ).toBeNull();
  });
});

/**
 * The compaction summary call's front truncation must never split a
 * tool_use/tool_result pair, and the outbound request must be repaired
 * before the provider call.
 *
 * The token-budget drop loop advances one message at a time, so without a
 * boundary check its cut can drop an assistant `tool_use` while keeping its
 * user `tool_result` in the retained portion. Providers that validate
 * pairing (OpenAI Responses: "No tool call found for function call output
 * with call_id ...") reject such a request, and the retry ladder reproduces
 * the same rejection every pass. The cut must advance to a pair-safe user
 * boundary, and `buildCompactionRequest` runs the deterministic history
 * repair so even a malformed input history reaches the provider valid.
 */

await initializeDb();

const parseResultSummary =
  "Earlier turns summarized in the assistant's own voice.";

function parseResultUserTurn(turn: number, body: string): Message {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `<turn_context>\ncurrent_time: ${turnTimestamp(
          turn,
        )}\n</turn_context>\n[U${turn}] ${body}`,
      },
    ],
  };
}

function parseResultCompactionResponse(
  tailTurn: number,
  preview: string,
): string {
  return `<compaction_result>
<summary>
${parseResultSummary}
</summary>
<key_state>
- Nothing critical pending.
</key_state>
<tail_start timestamp="${turnTimestamp(tailTurn)}" preview="${preview}" />
</compaction_result>`;
}

/**
 * Fake provider enforcing the same pairing contract the OpenAI Responses
 * serialization is subject to: a `tool_result` may only reference a
 * `tool_use` emitted earlier in the same request (a `function_call_output`
 * with no preceding matching `function_call` is a 400). Rejects with the
 * provider's live error phrasing so a regression reproduces the real
 * failure mode.
 */
function makeValidatingProvider(response: string): {
  provider: Provider;
  lastRequest: () => Message[] | null;
} {
  let captured: Message[] | null = null;
  const provider: Provider = {
    name: "mock-provider",
    sendMessage: async (messages: Message[]) => {
      const emittedToolUseIds = new Set<string>();
      for (const msg of messages) {
        for (const block of msg.content) {
          if (msg.role === "assistant" && block.type === "tool_use") {
            emittedToolUseIds.add(block.id);
          }
          if (block.type === "tool_result") {
            // guard:allow-tool-result-only: the fake validates client-side pairing only
            const toolUseId = z
              .looseObject({ tool_use_id: z.string() })
              .parse(block).tool_use_id;
            if (!emittedToolUseIds.has(toolUseId)) {
              throw new Error(
                `No tool call found for function call output with call_id ${toolUseId}.`,
              );
            }
          }
        }
      }
      captured = messages;
      return {
        content: [{ type: "text", text: response }],
        model: "mock-model",
        usage: { inputTokens: 100, outputTokens: 50 },
        stopReason: "end_turn",
      };
    },
  };
  return { provider, lastRequest: () => captured };
}

/** Mirror of the compactor's pair-safe cut predicate for fixture guards. */
function isCleanUserBoundary(message: Message | undefined): boolean {
  return (
    message != null &&
    message.role === "user" &&
    // guard:allow-tool-result-only: mirrors the compactor's boundary predicate
    !message.content.some((block) => block.type === "tool_result")
  );
}

/**
 * Replay the token-budget drop loop without the pairing advance, to locate
 * where the raw budget cut lands for a fixture.
 */
function naiveDropCount(messages: Message[], budgetTokens: number): number {
  let dropCount = 0;
  let estimated = estimate(messages);
  while (estimated > budgetTokens && dropCount < messages.length - 1) {
    dropCount++;
    estimated = estimate(messages.slice(dropCount));
  }
  return dropCount;
}

function textOfMessage(message: Message | undefined): string {
  return (message?.content ?? [])
    .map((block) => ("text" in block ? block.text : ""))
    .join("\n");
}

function requestText(messages: Message[]): string {
  return messages.map(textOfMessage).join("\n");
}

describe("compaction summary call: pair-safe front truncation", () => {
  // Rounds of [user text, assistant tool_use (heavy), user tool_result,
  // assistant text]: the heavy tool_use messages dominate the estimate, so
  // the raw budget loop settles right after dropping one of them, landing
  // the cut on its orphaned tool_result (or the assistant text behind it),
  // never on a clean user boundary.
  function buildToolHeavyHistory(rounds: number, idPrefix: string): Message[] {
    const messages: Message[] = [];
    for (let i = 0; i < rounds; i++) {
      messages.push(
        parseResultUserTurn(i, "please inspect the next data batch"),
      );
      messages.push({
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: `${idPrefix}_${i}`,
            name: "inspect_batch",
            input: { payload: `batch ${i} `.repeat(600) },
          },
        ],
      });
      messages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: `${idPrefix}_${i}`,
            content: `inspection ${i} complete. `.repeat(8),
          },
        ],
      });
      messages.push({
        role: "assistant",
        content: [
          { type: "text", text: `[A${i}] batch ${i} looks consistent.` },
        ],
      });
    }
    return messages;
  }

  /** tool_result blocks in `messages` with no tool_use anywhere in `messages`. */
  function orphanedResultIds(messages: Message[]): string[] {
    const toolUseIds = new Set<string>();
    for (const msg of messages) {
      for (const block of msg.content) {
        if (msg.role === "assistant" && block.type === "tool_use") {
          toolUseIds.add(block.id);
        }
      }
    }
    const orphans: string[] = [];
    for (const msg of messages) {
      for (const block of msg.content) {
        if (block.type === "tool_result") {
          // guard:allow-tool-result-only: counting client-side orphans
          const toolUseId = z
            .looseObject({ tool_use_id: z.string() })
            .parse(block).tool_use_id;
          if (!toolUseIds.has(toolUseId)) {
            orphans.push(toolUseId);
          }
        }
      }
    }
    return orphans;
  }

  // Pairing must be id-format-agnostic, so the fixture runs across both
  // persisted tool id shapes: Anthropic-style `toolu_` ids and OpenAI
  // Responses-native `call_` ids.
  for (const idPrefix of ["toolu", "call"] as const) {
    test(`advances the cut to a pair-safe boundary and succeeds against a pairing-validating provider (${idPrefix}_ ids)`, async () => {
      const rounds = 30;
      const messages = buildToolHeavyHistory(rounds, idPrefix);

      const maxInputTokens = 20_000;
      // Mirrors compactor.compactionPrefixBudget: window minus the
      // instruction reserve (800) and the 15% output reserve.
      const prefixBudget =
        maxInputTokens - 800 - Math.floor(maxInputTokens * 0.15);
      expect(estimate(messages)).toBeGreaterThan(prefixBudget);

      // Fixture guard: without the pairing advance, the budget cut lands on
      // an unsafe index and the retained tail carries a tool_result whose
      // tool_use sits in the dropped prefix (the exact shape the provider
      // rejects). If token-estimation changes ever make this land safely,
      // the fixture must be re-tuned or this test proves nothing.
      const rawCut = naiveDropCount(messages, prefixBudget);
      expect(rawCut).toBeGreaterThan(0);
      expect(isCleanUserBoundary(messages[rawCut])).toBe(false);
      expect(orphanedResultIds(messages.slice(rawCut)).length).toBeGreaterThan(
        0,
      );

      const { provider, lastRequest } = makeValidatingProvider(
        parseResultCompactionResponse(rounds - 2, "please inspect the next"),
      );

      const result = await runAssistantDrivenCompaction({
        conversationId: "conv-test",
        messages,
        provider,
        systemPrompt: "system",
        compaction: { enabled: true, autoThreshold: 0.7 },
        maxInputTokens,
        force: true,
        previousEstimatedInputTokens: 90_000,
      });

      // The pairing-validating provider accepted the request and the pass
      // applied.
      expect(result.compacted).toBe(true);

      const sent = lastRequest();
      expect(sent).not.toBeNull();
      const sentMessages = sent ?? [];

      // Every tool_result in the outbound request is preceded by its
      // tool_use.
      expect(orphanedResultIds(sentMessages)).toEqual([]);

      // The cut itself was pair-safe: nothing needed the repair pass's
      // orphan downgrade, and the retained pairs survive intact.
      const sentText = requestText(sentMessages);
      expect(sentText).not.toContain("[orphaned");

      // The request still fits the window and announces the truncation.
      expect(estimate(sentMessages)).toBeLessThan(maxInputTokens);
      expect(sentText).toContain("summary covers only the visible portion");

      // Recent valid content is retained verbatim: the last round's user
      // turn, tool pair, and assistant reply all reach the provider.
      const lastRound = rounds - 1;
      expect(sentText).toContain(`[U${lastRound}] please inspect`);
      expect(sentText).toContain(`[A${lastRound}] batch ${lastRound}`);
      const sentToolUseIds = new Set<string>();
      for (const msg of sentMessages) {
        for (const block of msg.content) {
          if (msg.role === "assistant" && block.type === "tool_use") {
            sentToolUseIds.add(block.id);
          }
        }
      }
      expect(sentToolUseIds.has(`${idPrefix}_${lastRound}`)).toBe(true);
    });
  }

  test("repairs a malformed below-budget history before the provider call", async () => {
    // Orphan tool_result (its tool_use exists nowhere in the history) and a
    // consecutive same-role user run, below the truncation budget so the
    // request-build repair is the only transform in play.
    const messages: Message[] = [
      parseResultUserTurn(0, "start the job"),
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_missing",
            content: "stale result payload",
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "[A0] acknowledged." }],
      },
      parseResultUserTurn(1, "carry on with the job"),
      {
        role: "assistant",
        content: [{ type: "text", text: "[A1] done." }],
      },
    ];

    const { provider, lastRequest } = makeValidatingProvider(
      parseResultCompactionResponse(1, "carry on with the job"),
    );

    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-test",
      messages,
      provider,
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 200_000,
      force: true,
      previousEstimatedInputTokens: 90_000,
    });

    expect(result.compacted).toBe(true);

    const sentMessages = lastRequest() ?? [];
    // The orphan was downgraded to text: no tool_result blocks reach the
    // provider, and the payload is preserved in the degraded form.
    const hasToolResult = sentMessages.some((msg) =>
      // guard:allow-tool-result-only: asserting the repair removed them
      msg.content.some((block: ContentBlock) => block.type === "tool_result"),
    );
    expect(hasToolResult).toBe(false);
    const sentText = requestText(sentMessages);
    expect(sentText).toContain("stale result payload");
    expect(sentText).toContain("orphaned tool_result");

    // Same-role runs were merged: roles strictly alternate in the history
    // portion of the request (everything before the trailing instruction).
    const historyPortion = sentMessages.slice(0, -1);
    for (let i = 1; i < historyPortion.length; i++) {
      expect(historyPortion[i].role).not.toBe(historyPortion[i - 1].role);
    }

    // Valid user text survives the repair verbatim.
    expect(sentText).toContain("[U0] start the job");
    expect(sentText).toContain("[U1] carry on with the job");
  });
});

beforeAll(async () => {
  await initializeDb();
});

// The emergency prompt asks for summary + key_state only — no tail_start —
// so the emergency test's canned response mirrors a prompt-following model.
const emergencyCompactionResponse = `
<compaction_result>
<summary>
Earlier turns summarized here.
</summary>

<key_state>
- Nothing critical pending.
</key_state>
</compaction_result>
`;

const ENCRYPTED_TOKEN = "expired_encrypted_token_abc123";

const assistantWithWebSearch = (): Message => ({
  role: "assistant",
  content: [
    {
      type: "server_tool_use",
      id: "stu_1",
      name: "web_search",
      input: { query: "cats" },
    },
    {
      type: "web_search_tool_result",
      tool_use_id: "stu_1",
      content: [
        {
          type: "web_search_result",
          url: "https://cats.example",
          title: "All About Cats",
          encrypted_content: ENCRYPTED_TOKEN,
        },
      ],
    },
  ],
});

const pairSafeToolUse = (): Message => ({
  role: "assistant",
  content: [
    { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } },
  ],
});

const toolResult = (): Message => ({
  role: "user",
  content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }],
});

// Records the exact message list the provider is asked to summarize.
function pairSafeRecordingProvider(
  sink: { sent: Message[] },
  response: string,
): Provider {
  return {
    name: "mock-provider",
    sendMessage: async (msgs: Message[]) => {
      sink.sent = msgs;
      return {
        content: [{ type: "text", text: response }],
        model: "mock-model",
        usage: { inputTokens: 100, outputTokens: 50 },
        stopReason: "end_turn",
      };
    },
  };
}

// Expired Anthropic web-search tokens must never reach the summarization LLM:
// both compaction provider calls funnel through the same request builder, so
// each is guarded here.
describe("compaction summary calls — historical web-search sanitization", () => {
  test("runAssistantDrivenCompaction strips expired encrypted_content from the request while leaving durable history untouched", async () => {
    // GIVEN a history whose older turn contains a native web_search_tool_result
    // block carrying an opaque, expired `encrypted_content` token
    const messages: Message[] = [
      userText("old user turn"),
      assistantWithWebSearch(),
      userTextWithTurnContext("tail anchor message", TAIL_TIMESTAMP),
      assistantWithWebSearch(),
    ];

    // AND a snapshot of the caller's array so we can assert it is not mutated
    const inputSnapshot = serializeBlocks(messages);
    const sink = { sent: [] };

    // WHEN compaction runs over that history
    const result = await runAssistantDrivenCompaction({
      conversationId: "conv-web-search",
      messages,
      provider: pairSafeRecordingProvider(sink, compactionResponse),
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      maxInputTokens: 1000,
      previousEstimatedInputTokens: 900,
    });

    // THEN the summary request the provider received carries no expired token
    // and no native web_search blocks, but keeps the search content as text
    const sentSerialized = serializeBlocks(sink.sent);
    expect(sentSerialized).not.toContain(ENCRYPTED_TOKEN);
    expect(sentSerialized).not.toContain("web_search_tool_result");
    expect(sentSerialized).not.toContain("server_tool_use");
    expect(sentSerialized).toContain("All About Cats");
    expect(sentSerialized).toContain("https://cats.example");

    // AND the caller's durable history array is left byte-for-byte untouched,
    // so persisted messages keep the original rich blocks
    expect(serializeBlocks(messages)).toBe(inputSnapshot);
    expect(result.compacted).toBe(true);
  });

  test("runEmergencyCompaction strips expired encrypted_content from the prefix request", async () => {
    // GIVEN a mid-turn history whose prefix (before the last tool pair) holds a
    // web_search_tool_result block with an expired token
    const messages: Message[] = [
      userText("old user turn"),
      assistantWithWebSearch(),
      userText("keep going"),
      pairSafeToolUse(),
      toolResult(),
    ];

    const inputSnapshot = serializeBlocks(messages);
    const sink = { sent: [] };

    // WHEN emergency compaction splits at the last tool pair and summarizes the
    // prefix
    const result = await runEmergencyCompaction({
      conversationId: "conv-web-search-emergency",
      messages,
      provider: pairSafeRecordingProvider(sink, emergencyCompactionResponse),
      systemPrompt: "system",
      compaction: { enabled: true, autoThreshold: 0.7 },
      // Large budget so the prefix is not front-truncated — this test exercises
      // the web-search sanitizer, not the truncation fallback.
      maxInputTokens: 100000,
      previousEstimatedInputTokens: 90000,
    });

    // THEN the prefix sent to the provider carries no expired token
    const sentSerialized = serializeBlocks(sink.sent);
    expect(sentSerialized).not.toContain(ENCRYPTED_TOKEN);
    expect(sentSerialized).not.toContain("web_search_tool_result");
    expect(sentSerialized).not.toContain("server_tool_use");
    expect(sentSerialized).toContain("All About Cats");

    // AND the caller's durable history is untouched
    expect(serializeBlocks(messages)).toBe(inputSnapshot);
    expect(result.compacted).toBe(true);
  });
});

/**
 * Context Window Compaction Benchmark
 *
 * Measures compaction cost with a mock provider:
 * - compaction latency under threshold pressure
 * - no-op fast path for below-threshold histories
 * - token reduction below the low-watermark target budget
 * - single-pass summarization (exactly 1 call)
 */

await initializeDb();

// The compactor reads the conversation's image attachments from the DB to
// build its manifest; with no images these return empty.

// Synthetic per-turn timestamp so the model's tail_start resolves to a message
// index. Turn 10 anchors a fat verbatim tail near the front, forcing the
// deterministic forward-cut to advance to meet the low-watermark budget.
function webSearchStripCompactionResponse(callIndex: number): string {
  return `<compaction_result>
<summary>
Compacted summary, pass ${callIndex}. Goals preserved, constraints noted.
</summary>
<key_state>
- Nothing critical pending.
</key_state>
<tail_start timestamp="${turnTimestamp(10)}" preview="[U10] User message with enough" />
</compaction_result>`;
}

function makeSummaryProvider(counter: { calls: number }): Provider {
  return {
    name: "mock",
    async sendMessage() {
      counter.calls += 1;
      return {
        content: [
          {
            type: "text",
            text: webSearchStripCompactionResponse(counter.calls),
          },
        ],
        model: "mock-model",
        usage: { inputTokens: 420, outputTokens: 85 },
        stopReason: "end_turn",
      };
    },
  };
}

function makeLongMessages(turns: number): Message[] {
  const rows: Message[] = [];
  for (let i = 0; i < turns; i++) {
    rows.push({
      role: "user",
      content: [
        {
          type: "text",
          text: `<turn_context>\ncurrent_time: ${turnTimestamp(
            i,
          )}\n</turn_context>\n[U${i}] User message with enough content to estimate tokens. Topic ${
            i % 9
          }.`,
        },
      ],
    });
    rows.push({
      role: "assistant",
      content: [
        {
          type: "text",
          text: `[A${i}] Assistant response with relevant content. Result ${
            i % 7
          }.`,
        },
      ],
    });
  }
  return rows;
}

function makeConfig() {
  return {
    ...resolveCallSiteConfig("mainAgent", DEFAULT_CONFIG.llm).contextWindow,
    maxInputTokens: 6000,
    targetBudgetRatio: 0.4,
    compactThreshold: 0.6,
    summaryBudgetRatio: 0.05,
  };
}

function makeManager(provider: Provider): ContextWindowManager {
  return new ContextWindowManager({
    provider,
    config: makeConfig(),
    conversationId: "conv-benchmark",
  });
}

describe("Compaction benchmark", () => {
  test("compaction with mock provider completes under 500ms", async () => {
    const counter = { calls: 0 };
    const provider = makeSummaryProvider(counter);
    const config = makeConfig();
    const manager = makeManager(provider);

    // 90 turns = 180 messages, well above 60% of 6000 = 3600 threshold
    const messages = makeLongMessages(90);
    const before = estimatePromptTokens(messages, "system prompt", {
      providerName: "mock",
    });
    // Real loader's default compaction.autoThreshold is 0.7.
    expect(before).toBeGreaterThan(config.maxInputTokens * 0.7);

    const start = performance.now();
    const result = await manager.maybeCompact(messages);
    const elapsed = performance.now() - start;

    expect(result.compacted).toBe(true);
    expect(elapsed).toBeLessThan(500);
  });

  test("below-threshold check returns in under 50ms (no-op)", async () => {
    const counter = { calls: 0 };
    const provider = makeSummaryProvider(counter);
    const manager = makeManager(provider);

    // 3 turns = 6 messages, well below threshold
    const messages = makeLongMessages(3);

    const start = performance.now();
    const result = await manager.maybeCompact(messages);
    const elapsed = performance.now() - start;

    expect(result.compacted).toBe(false);
    expect(result.reason).toBe("below auto threshold");
    expect(elapsed).toBeLessThan(50);
    expect(counter.calls).toBe(0);
  });

  test("compaction reduces tokens below target budget", async () => {
    const counter = { calls: 0 };
    const provider = makeSummaryProvider(counter);
    const config = makeConfig();
    const manager = makeManager(provider);

    const messages = makeLongMessages(90);
    const result = await manager.maybeCompact(messages);

    expect(result.compacted).toBe(true);
    expect(result.estimatedInputTokens).toBeLessThan(
      result.previousEstimatedInputTokens,
    );
    // The deterministic forward-cut drives the rebuilt history at or below the
    // low-watermark budget: maxInputTokens * (targetBudgetRatio -
    // summaryBudgetRatio).
    const targetTokens = Math.floor(
      config.maxInputTokens *
        (config.targetBudgetRatio - config.summaryBudgetRatio),
    );
    expect(result.estimatedInputTokens).toBeLessThanOrEqual(targetTokens);
  });

  test("single-pass summarization makes exactly 1 summary call", async () => {
    const counter = { calls: 0 };
    const provider = makeSummaryProvider(counter);
    const manager = makeManager(provider);

    const messages = makeLongMessages(90);
    const result = await manager.maybeCompact(messages);

    expect(result.compacted).toBe(true);
    expect(result.summaryCalls).toBe(1);
    expect(result.summaryCalls).toBe(counter.calls);
  });
});
