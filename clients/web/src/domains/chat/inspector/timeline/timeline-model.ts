/**
 * Pure derivation of the turn timeline from the two sources the inspector
 * already fetches — the conversation transcript (user turns, tool calls with
 * names/durations/results) and the LLM request logs (model/cost/latency per
 * call). Nothing here fetches; the reshape's future data layer will replace
 * the joining heuristics, not the UI above them.
 *
 * A "turn" is headed by a user message, mirroring the inspector's existing
 * message-scope grouping. Every other event — transcript tool calls and
 * results, LLM calls — interleaves by timestamp under the turn head whose
 * timestamp it follows.
 */

import type {
  ConversationMessage,
  LLMRequestLogEntry,
} from "@mycadet/assistant-api";

import { normalizeContentBlocks } from "@/domains/chat/api/messages";

/** Unix ms for a transcript message timestamp (ISO-8601 on the wire). */
function messageTimestampMs(message: ConversationMessage): number {
  const parsed = Date.parse(message.timestamp);
  return Number.isFinite(parsed) ? parsed : 0;
}

interface TurnStats {
  calls: number;
  durationMs: number | null;
  costUsd: number | null;
}

export type TimelineRow =
  | {
      kind: "user";
      key: string;
      text: string;
      ts: number;
    }
  | {
      kind: "tool";
      key: string;
      name: string;
      durationMs: number | null;
      ts: number;
      /** The call that emitted this tool use, when one resolves. */
      logId: string | null;
    }
  | {
      kind: "result";
      key: string;
      name: string;
      isError: boolean;
      durationMs: number | null;
      ts: number;
      logId: string | null;
    }
  | {
      kind: "assistant";
      key: string;
      logId: string;
      model: string | null;
      costUsd: number | null;
      durationMs: number | null;
      inFlight: boolean;
      ts: number;
    }
  | {
      kind: "thinking";
      key: string;
      logId: string;
      model: string | null;
      durationMs: number | null;
      ts: number;
    }
  | {
      kind: "compaction";
      key: string;
      logId: string;
      model: string | null;
      tokenDetail: string | null;
      durationMs: number | null;
      ts: number;
    }
  | {
      kind: "aborted";
      key: string;
      logId: string;
      reason: string;
      model: string | null;
      durationMs: number | null;
      ts: number;
    };

export interface TimelineTurn {
  /** 1-based position among the conversation's user turns. */
  index: number;
  key: string;
  userText: string;
  rows: TimelineRow[];
  stats: TurnStats;
}

export interface TurnTimeline {
  turns: TimelineTurn[];
  totalCalls: number;
}

function firstUserText(message: ConversationMessage): string {
  const blocks = normalizeContentBlocks(message);
  if (!blocks) {
    return "";
  }
  for (const block of blocks) {
    if (block.type === "text" && block.text.trim()) {
      return block.text.trim();
    }
  }
  return "";
}

/**
 * The log's row kind. Precedence: compaction (by call site) → aborted (by
 * recorded error or loop exit reason) → thinking (the call's first token was
 * a thinking delta) → assistant. A call with no summary and no error has not
 * landed yet — an in-flight assistant row.
 *
 * A call that emitted tool calls renders as the transcript's tool/result
 * rows instead of an assistant row — the timeline's rows are content kinds
 * (board 07: text panes, tool panes), and one call contributes the kind it
 * produced. A call may contribute a thinking row AND tool rows.
 */
type LogRowKind =
  | "assistant"
  | "thinking"
  | "compaction"
  | "aborted"
  | "in-flight";

function logRowKind(log: LLMRequestLogEntry): LogRowKind {
  if (log.callSite === "compactionAgent") {
    return "compaction";
  }
  if (log.error != null || log.agentLoopExitReason != null) {
    return "aborted";
  }
  if (log.summary == null && log.responseSections == null) {
    return "in-flight";
  }
  if (log.latency?.firstTokenKind === "thinking") {
    return "thinking";
  }
  return "assistant";
}

/** Did this call produce tool calls (→ the transcript renders those rows)? */
function callEmittedTools(log: LLMRequestLogEntry): boolean {
  return (
    (log.summary?.responseToolCallCount ?? 0) > 0 ||
    (log.summary?.toolCallNames?.length ?? 0) > 0
  );
}

function compactTokenCount(value: number): string {
  if (value >= 1000) {
    return `${(value / 1000).toFixed(1)}k`;
  }
  return String(value);
}

function logRows(log: LLMRequestLogEntry): TimelineRow[] {
  const ts = log.createdAt;
  const model = log.summary?.model ?? null;
  const durationMs = log.summary?.durationMs ?? null;
  switch (logRowKind(log)) {
    case "compaction": {
      const input = log.summary?.inputTokens;
      const output = log.summary?.outputTokens;
      const tokenDetail =
        input != null && output != null
          ? `${compactTokenCount(input)} → ${compactTokenCount(output)} tokens`
          : null;
      return [
        {
          kind: "compaction",
          key: `log-${log.id}-compaction`,
          logId: log.id,
          model,
          tokenDetail,
          durationMs,
          ts,
        },
      ];
    }
    case "aborted": {
      const reason =
        log.agentLoopExitReason ??
        log.error?.message ??
        log.error?.name ??
        "error";
      return [
        {
          kind: "aborted",
          key: `log-${log.id}-aborted`,
          logId: log.id,
          reason,
          model,
          durationMs,
          ts,
        },
      ];
    }
    case "thinking":
      return [
        {
          kind: "thinking",
          key: `log-${log.id}-thinking`,
          logId: log.id,
          model,
          durationMs: log.latency?.ttftMs ?? durationMs,
          ts,
        },
      ];
    case "in-flight":
      return [
        {
          kind: "assistant",
          key: `log-${log.id}`,
          logId: log.id,
          model,
          costUsd: null,
          durationMs: null,
          inFlight: true,
          ts,
        },
      ];
    case "assistant":
      // The call's tool calls render as transcript rows below; a
      // tool-emitting call contributes no assistant row of its own.
      if (callEmittedTools(log)) {
        return [];
      }
      return [
        {
          kind: "assistant",
          key: `log-${log.id}`,
          logId: log.id,
          model,
          costUsd: log.summary?.estimatedCostUsd ?? null,
          durationMs,
          inFlight: false,
          ts,
        },
      ];
  }
}

interface TranscriptEvent {
  row: TimelineRow;
  ts: number;
}

function transcriptEvents(
  messages: ConversationMessage[],
  headIds: ReadonlySet<string>,
): TranscriptEvent[] {
  const events: TranscriptEvent[] = [];
  for (const message of messages) {
    if (headIds.has(message.id)) {
      events.push({
        ts: messageTimestampMs(message),
        row: {
          kind: "user",
          key: `msg-${message.id}`,
          text: firstUserText(message),
          ts: messageTimestampMs(message),
        },
      });
      continue;
    }
    const blocks = normalizeContentBlocks(message);
    if (!blocks) {
      continue;
    }
    for (const [blockIndex, block] of blocks.entries()) {
      if (block.type !== "tool_use") {
        continue;
      }
      const toolCall = block.toolCall;
      const ts =
        toolCall.startedAt ??
        toolCall.previewStartedAt ??
        messageTimestampMs(message);
      const durationMs =
        toolCall.startedAt != null && toolCall.completedAt != null
          ? toolCall.completedAt - toolCall.startedAt
          : null;
      events.push({
        ts,
        row: {
          kind: "tool",
          key: `msg-${message.id}-tool-${blockIndex}`,
          name: toolCall.name,
          durationMs,
          ts,
          logId: null,
        },
      });
      if (toolCall.result != null || toolCall.isError != null) {
        const resultTs = toolCall.completedAt ?? ts;
        events.push({
          ts: resultTs,
          row: {
            kind: "result",
            key: `msg-${message.id}-tool-${blockIndex}-result`,
            name: toolCall.name,
            isError: toolCall.isError === true,
            durationMs,
            ts: resultTs,
            logId: null,
          },
        });
      }
    }
  }
  return events;
}

function turnStats(rows: TimelineRow[], logs: LLMRequestLogEntry[]): TurnStats {
  const costParts = logs
    .map((log) => log.summary?.estimatedCostUsd)
    .filter((cost): cost is number => cost != null && Number.isFinite(cost));
  // Call durations come from the logs (tool-emitting calls contribute no
  // assistant row, but their time still passed); tool execution spans come
  // from the transcript rows. Result rows share the tool row's span —
  // never counted twice.
  const durationParts = [
    ...logs
      .map((log) => log.summary?.durationMs)
      .filter((ms): ms is number => ms != null && Number.isFinite(ms)),
    ...rows
      .filter((row) => row.kind === "tool")
      .map((row) => (row.kind === "tool" ? row.durationMs : null))
      .filter((ms): ms is number => ms != null && Number.isFinite(ms)),
  ];
  return {
    calls: logs.length,
    durationMs: durationParts.length
      ? durationParts.reduce((sum, ms) => sum + ms, 0)
      : null,
    costUsd: costParts.length
      ? costParts.reduce((sum, usd) => sum + usd, 0)
      : null,
  };
}

/**
 * Builds the turn timeline. Logs attach to the latest turn head at or
 * before their timestamp (logs preceding every head join the first turn —
 * e.g. calls replayed before the transcript window begins).
 */
export function buildTurnTimeline(
  messages: ConversationMessage[],
  logs: LLMRequestLogEntry[],
): TurnTimeline {
  const heads = messages.filter((message) => message.role === "user");
  const headIds = new Set(heads.map((message) => message.id));
  const events = transcriptEvents(messages, headIds);

  const turns: TimelineTurn[] = heads.map((head, index) => ({
    index: index + 1,
    key: `turn-${head.id}`,
    userText: firstUserText(head),
    rows: [],
    stats: { calls: 0, durationMs: null, costUsd: null },
  }));

  const headTimes = heads.map((head) => messageTimestampMs(head));

  const assignTurn = (ts: number): number => {
    let target = 0;
    for (let i = 0; i < headTimes.length; i += 1) {
      if (headTimes[i]! <= ts) {
        target = i;
      }
    }
    return target;
  };

  for (const event of events) {
    turns[assignTurn(event.ts)]?.rows.push(event.row);
  }
  const logsByTurn = logs.map((log) => ({
    log,
    turn: assignTurn(log.createdAt),
  }));
  for (const { log, turn } of logsByTurn) {
    turns[turn]?.rows.push(...logRows(log));
  }

  // A tool/result row's detail pane is the call that emitted the tool use —
  // the latest log at or before the row's timestamp.
  const logsByTime = [...logs].sort((a, b) => a.createdAt - b.createdAt);
  const emittingLog = (ts: number): string | null => {
    let resolved: string | null = null;
    for (const log of logsByTime) {
      if (log.createdAt <= ts) {
        resolved = log.id;
      } else {
        break;
      }
    }
    return resolved;
  };
  for (const turn of turns) {
    for (const row of turn.rows) {
      if ((row.kind === "tool" || row.kind === "result") && row.logId == null) {
        row.logId = emittingLog(row.ts);
      }
    }
  }

  for (const [index, turn] of turns.entries()) {
    turn.rows.sort((a, b) => a.ts - b.ts);
    const turnLogs = logsByTurn
      .filter(({ turn: t }) => t === index)
      .map(({ log }) => log);
    turn.stats = turnStats(turn.rows, turnLogs);
  }

  return {
    turns,
    totalCalls: logs.length,
  };
}
