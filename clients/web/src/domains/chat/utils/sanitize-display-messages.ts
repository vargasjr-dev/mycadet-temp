import { DEFAULT_TOOL_EXECUTION_TIMEOUT_SEC } from "@mycadet/assistant-api";

import type { ChatMessageToolCall } from "@/domains/chat/api/event-types";
import { isToolCallRunning } from "@/domains/chat/utils/tool-call-status";
import { mapMessageToolCalls } from "@/domains/chat/utils/map-message-tool-calls";
import { isChannelDeleted } from "@/domains/chat/utils/is-channel-deleted";
import { getMessageRenderKind } from "@/domains/chat/transcript/message-render-kind";
import type { DisplayMessage } from "@/domains/chat/types/types";

export function sanitizeDisplayMessages(
  messages: DisplayMessage[],
): DisplayMessage[] {
  const pipeline = [
    removeInvalidMessages,
    removeDuplicateTrailingAssistant,
    repairDanglingToolCalls,
    failStaleToolCalls,
  ];
  return pipeline.reduce((msgs, step) => step(msgs), messages);
}

// -----------------------------------------------------------------------------
// Drop blank / phantom user rows
// -----------------------------------------------------------------------------
// Why it exists: two upstream emission patterns leave us with user rows that
// have nothing to render:
//   - At a history-pagination boundary the runtime keeps `tool_result`-only
//     user rows even when their parent `tool_use` lives on a previous page
//     (to avoid permanent data loss). The daemon's renderer then drops the
//     orphan `tool_result` block, leaving a blank user bubble on the wire.
//   - The assistant synthesises tool calls with `toolName === "unknown"` when a
//     `tool_result` has no matching `tool_use`. Those arrive as empty user
//     messages whose only payload is a list of "unknown" tools and would
//     otherwise render as a confusing "Used unknown" chip.
//
// SHORT TERM until: the assistant stops emitting orphan `tool_result` rows and
// phantom unknown-tool placeholders at history boundaries.
// -----------------------------------------------------------------------------
function removeInvalidMessages(messages: DisplayMessage[]): DisplayMessage[] {
  let result: DisplayMessage[] | null = null;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (isInvalidMessage(m)) {
      if (!result) {
        result = messages.slice(0, i);
      }
      continue;
    }
    if (result) {
      result.push(m);
    }
  }
  return result ?? messages;
}

function isInvalidMessage(message: DisplayMessage): boolean {
  // Assistant rows always render; queued user rows render in the queue drawer.
  if (message.role !== "user") {
    return false;
  }
  if (message.queueStatus === "queued") {
    return false;
  }
  // A row deleted on its channel renders as a tombstone whatever its content
  // holds, so it is never a blank bubble.
  if (isChannelDeleted(message)) {
    return false;
  }

  // Any meaningful signal short-circuits as valid. Without one of these the
  // row is a blank bubble (e.g. an orphan tool_result at a pagination boundary
  // that the daemon's renderer already stripped).
  if (message.textSegments?.some((s) => s.trim().length > 0)) {
    return false;
  }
  if (message.surfaces && message.surfaces.length > 0) {
    return false;
  }
  if (message.attachments && message.attachments.length > 0) {
    return false;
  }
  if (message.slackMessage) {
    return false;
  }
  if (message.toolCalls?.some((tc) => tc.name !== "unknown")) {
    return false;
  }

  return true;
}

function removeDuplicateTrailingAssistant(
  messages: DisplayMessage[],
): DisplayMessage[] {
  if (messages.length < 2) {
    return messages;
  }

  const last = messages[messages.length - 1]!;
  const prev = messages[messages.length - 2]!;

  // A standalone row (a tombstone, a reaction record, a silence marker) is a
  // boundary the daemon and the cross-page fold both keep; dropping either
  // side here would hide it or the reply beside it. Two reaction records in
  // a row share the same stored sentinel text, so they read as twins.
  if (
    getMessageRenderKind(last) !== "assistant" ||
    getMessageRenderKind(prev) !== "assistant"
  ) {
    return messages;
  }
  // A matching legacy text/tool summary can hide distinct blocks. Only
  // deduplicate when the ordered content also identifies the same reply.
  const a = prev.contentBlocks ?? [];
  const b = last.contentBlocks ?? [];
  if (
    a.length !== b.length ||
    !a.every((block, index) => {
      const other = b[index];
      if (block.type === "text" && other?.type === "text") {
        return block.text === other.text;
      }
      if (block.type === "tool_use" && other?.type === "tool_use") {
        return (
          !!block.toolCall.id &&
          block.toolCall.id === other.toolCall.id &&
          block.toolCall.result === other.toolCall.result
        );
      }
      return false;
    })
  ) {
    return messages;
  }
  if (!hasSubstantiveContent(last)) {
    return messages;
  }
  if (!textSegmentsMatch(prev, last)) {
    return messages;
  }
  if (!toolCallsMatch(prev, last)) {
    return messages;
  }

  return messages.slice(0, -1);
}

function hasSubstantiveContent(message: DisplayMessage): boolean {
  if (message.textSegments && message.textSegments.length > 0) {
    return true;
  }
  if (message.toolCalls && message.toolCalls.length > 0) {
    return true;
  }
  return false;
}

function textSegmentsMatch(a: DisplayMessage, b: DisplayMessage): boolean {
  const aSegs = a.textSegments ?? [];
  const bSegs = b.textSegments ?? [];
  if (aSegs.length !== bSegs.length) {
    return false;
  }
  for (let i = 0; i < aSegs.length; i++) {
    if (aSegs[i] !== bSegs[i]) {
      return false;
    }
  }
  return true;
}

function toolCallsMatch(a: DisplayMessage, b: DisplayMessage): boolean {
  const aTcs = a.toolCalls ?? [];
  const bTcs = b.toolCalls ?? [];
  if (aTcs.length !== bTcs.length) {
    return false;
  }
  for (let i = 0; i < aTcs.length; i++) {
    const aTc = aTcs[i]!;
    const bTc = bTcs[i]!;
    if (aTc.name !== bTc.name) {
      return false;
    }
    if (aTc.result !== bTc.result) {
      return false;
    }
  }
  return true;
}

const SYNTHETIC_DANGLING_RESULT =
  "Tool call completed on the server, but the result never reached the client. Subsequent assistant activity confirms the tool returned. This is a client-side data loss, not a tool failure.";

function repairDanglingToolCalls(messages: DisplayMessage[]): DisplayMessage[] {
  const lastAssistantIdx = findLastAssistantIndex(messages);
  // No subsequent-assistant evidence anywhere → nothing to repair against.
  if (lastAssistantIdx <= 0) {
    return messages;
  }

  let result: DisplayMessage[] | null = null;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const isPatchable =
      m.role === "assistant" && i < lastAssistantIdx && hasDanglingToolCall(m);
    if (!isPatchable) {
      if (result) {
        result.push(m);
      }
      continue;
    }
    if (!result) {
      result = messages.slice(0, i);
    }
    result.push(withRepairedToolCalls(m));
  }
  return result ?? messages;
}

function findLastAssistantIndex(messages: DisplayMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant") {
      return i;
    }
  }
  return -1;
}

function hasDanglingToolCall(message: DisplayMessage): boolean {
  return message.toolCalls?.some((tc) => isToolCallRunning(tc)) ?? false;
}

function withRepairedToolCalls(message: DisplayMessage): DisplayMessage {
  return mapMessageToolCalls(message, repairIfDangling);
}

function repairIfDangling(tc: ChatMessageToolCall): ChatMessageToolCall {
  if (!isToolCallRunning(tc)) {
    return tc;
  }
  return {
    ...tc,
    isError: true,
    result: SYNTHETIC_DANGLING_RESULT,
  };
}

const SYNTHETIC_STALE_RESULT =
  "Tool call exceeded the execution timeout with no result. The assistant may have restarted while the tool was in flight. This is a client-side timeout, not a tool failure.";

const STALE_GRACE_MS = 30_000;

function failStaleToolCalls(messages: DisplayMessage[]): DisplayMessage[] {
  // Read the wall clock once at the top of this step so every tool
  // call in this pass is evaluated against the same instant. Tests
  // mock `Date.now` via `spyOn(Date, "now")` for deterministic
  // stale-detection windows.
  const nowMs = Date.now();
  let result: DisplayMessage[] | null = null;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "assistant" || !hasStaleToolCall(m, nowMs)) {
      if (result) {
        result.push(m);
      }
      continue;
    }
    if (!result) {
      result = messages.slice(0, i);
    }
    result.push(withStaleToolCallsFailed(m, nowMs));
  }
  return result ?? messages;
}

function hasStaleToolCall(message: DisplayMessage, nowMs: number): boolean {
  return message.toolCalls?.some((tc) => isStale(tc, nowMs)) ?? false;
}

function withStaleToolCallsFailed(
  message: DisplayMessage,
  nowMs: number,
): DisplayMessage {
  return mapMessageToolCalls(message, (tc) =>
    isStale(tc, nowMs) ? markStale(tc) : tc,
  );
}

function isStale(tc: ChatMessageToolCall, nowMs: number): boolean {
  if (!isToolCallRunning(tc)) {
    return false;
  }
  if (tc.pendingConfirmation) {
    return false;
  }
  if (tc.startedAt === undefined) {
    return false;
  }
  const effectiveTimeoutMs = DEFAULT_TOOL_EXECUTION_TIMEOUT_SEC * 1000;
  return nowMs - tc.startedAt > effectiveTimeoutMs + STALE_GRACE_MS;
}

function markStale(tc: ChatMessageToolCall): ChatMessageToolCall {
  return {
    ...tc,
    isError: true,
    result: SYNTHETIC_STALE_RESULT,
  };
}
