import { describe, expect, test } from "bun:test";

import type {
  ConversationMessage,
  LLMRequestLogEntry,
} from "@mycadet/assistant-api";

import { buildTurnTimeline } from "./timeline-model";

// Sparse fixtures built through honest partials: the wire types mark most
// fields nullish/optional, so a builder that fills the required fields and
// spreads caller overrides types cleanly without assertions.
function userMessage(
  id: string,
  timestamp: string,
  text: string,
): ConversationMessage {
  return {
    id,
    role: "user",
    timestamp,
    attachments: [],
    contentBlocks: [{ type: "text", text }],
  };
}

function assistantMessage(
  id: string,
  timestamp: string,
  toolCalls: Array<{
    name: string;
    startedAt?: number;
    completedAt?: number;
    isError?: boolean;
    result?: string;
  }>,
): ConversationMessage {
  return {
    id,
    role: "assistant",
    timestamp,
    attachments: [],
    contentBlocks: toolCalls.map((toolCall) => ({
      type: "tool_use",
      toolCall: { input: {}, ...toolCall },
    })),
  };
}

function log(
  input: { id: string; createdAt: number } & Partial<LLMRequestLogEntry>,
): LLMRequestLogEntry {
  return {
    requestPayload: null,
    responsePayload: null,
    ...input,
  };
}

const T0 = Date.parse("2026-12-08T14:00:00Z");
const T1 = T0 + 1_000;
const T2 = T0 + 2_000;

describe("buildTurnTimeline", () => {
  test("groups logs and transcript events under their turn head", () => {
    const timeline = buildTurnTimeline(
      [
        userMessage(
          "u1",
          new Date(T0).toISOString(),
          "why did my deploy fail?",
        ),
        assistantMessage("a1", new Date(T1).toISOString(), [
          {
            name: "shell.run",
            startedAt: T1,
            completedAt: T1 + 12,
            isError: true,
            result: "boom",
          },
        ]),
        userMessage("u2", new Date(T2).toISOString(), "retry with full logs"),
      ],
      [
        log({
          id: "log-1",
          createdAt: T1,
          summary: {
            model: "glm-5p3-flash",
            estimatedCostUsd: 0.0031,
            durationMs: 612,
            responseToolCallCount: 1,
          },
        }),
        log({
          id: "log-2",
          createdAt: T1 + 100,
          summary: {
            model: "glm-5p3-flash",
            estimatedCostUsd: 0.0018,
            durationMs: 480,
          },
        }),
        log({
          id: "log-3",
          createdAt: T2 + 1,
          summary: {
            model: "glm-5p3-flash",
            estimatedCostUsd: 0.0026,
            durationMs: 540,
          },
        }),
      ],
    );

    expect(timeline.totalCalls).toBe(3);
    expect(timeline.turns).toHaveLength(2);

    const [turn1, turn2] = timeline.turns;
    expect(turn1!.userText).toBe("why did my deploy fail?");
    expect(turn1!.rows.map((row) => row.kind)).toEqual([
      "user",
      "tool",
      "result",
      "assistant",
    ]);
    // The tool row's detail pane is the call that emitted the tool use.
    const toolRow = turn1!.rows.find((row) => row.kind === "tool");
    expect(toolRow).toMatchObject({ logId: "log-1" });
    expect(turn1!.stats).toEqual({
      calls: 2,
      durationMs: 612 + 12 + 480,
      costUsd: 0.0031 + 0.0018,
    });

    expect(turn2!.rows.map((row) => row.kind)).toEqual(["user", "assistant"]);
    expect(turn2!.stats.calls).toBe(1);
  });

  test("renders compaction, aborted, and thinking logs as their own row kinds", () => {
    const timeline = buildTurnTimeline(
      [userMessage("u1", new Date(T0).toISOString(), "go")],
      [
        log({
          id: "log-c",
          createdAt: T1,
          callSite: "compactionAgent",
          summary: { inputTokens: 14200, outputTokens: 6100, durationMs: 412 },
        }),
        log({
          id: "log-x",
          createdAt: T1 + 1,
          agentLoopExitReason: "tool_loop_hit_cap",
          summary: { model: "glm-5p3-flash", durationMs: 1800 },
        }),
        log({
          id: "log-t",
          createdAt: T1 + 2,
          latency: { phases: [], ttftMs: 1900, firstTokenKind: "thinking" },
          summary: { model: "glm-5p3-flash" },
        }),
      ],
    );

    expect(timeline.turns[0]!.rows.map((row) => row.kind)).toEqual([
      "user",
      "compaction",
      "aborted",
      "thinking",
    ]);
    const [compaction, aborted, thinking] = timeline.turns[0]!.rows.slice(1);
    expect(compaction).toMatchObject({
      tokenDetail: "14.2k → 6.1k tokens",
    });
    expect(aborted).toMatchObject({ reason: "tool_loop_hit_cap" });
    expect(thinking).toMatchObject({ durationMs: 1900 });
  });

  test("calls without a summary or error render as in-flight assistant rows", () => {
    const timeline = buildTurnTimeline(
      [userMessage("u1", new Date(T0).toISOString(), "go")],
      [log({ id: "log-live", createdAt: T1 })],
    );

    expect(timeline.turns[0]!.rows[1]).toMatchObject({
      kind: "assistant",
      inFlight: true,
      durationMs: null,
    });
  });

  test("logs preceding the first turn head join the first turn", () => {
    const timeline = buildTurnTimeline(
      [userMessage("u1", new Date(T1).toISOString(), "go")],
      [log({ id: "log-early", createdAt: T0 })],
    );

    expect(timeline.turns[0]!.rows.map((row) => row.kind)).toEqual([
      "assistant",
      "user",
    ]);
  });

  test("an empty conversation produces an empty timeline", () => {
    expect(buildTurnTimeline([], [])).toEqual({
      turns: [],
      totalCalls: 0,
    });
  });
});
