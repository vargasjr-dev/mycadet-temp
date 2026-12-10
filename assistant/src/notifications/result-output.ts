import { isToolResultOnlyUserMessage } from "../conversations/message-consolidation.js";
import { getAttentionStateByConversationIds } from "../persistence/conversation-attention-store.js";
import {
  getMessageById,
  getMessagesAfter,
  getRecentConversationMessages,
  type MessageRow,
} from "../persistence/conversation-crud.js";
import { isStandaloneAssistantMessage } from "../persistence/conversation-types.js";
import { stringifyMessageContent } from "../persistence/message-content.js";
import { hasNotifiedSourceContextSince } from "./events-store.js";
import {
  decodeLiteralLineBreaks,
  stripMarkdownForPreview,
  truncate,
} from "./notification-utils.js";

const MAX_RESULT_BODY_CHARS = 2000;
const RUN_HISTORY_PAGE_SIZE = 200;

const DELIVERY_MARKER = '"via":"messaging-script"';

/** Notification events that mark a result as already seen by the user. */
export const RESULT_EVENT_NAMES = [
  "assistant.share",
  "activity.complete",
] as const;

/** A messaging delivery counts only when the messaging skill's send script
 * reports success in a tool result. Failed sends and missing results leave
 * the fallback available. */
export function deliveredThroughMessagingScript(
  conversationId: string,
  runRows: readonly MessageRow[],
): boolean {
  if (runRows.length === 0) {
    return false;
  }
  const [firstRunRow] = runRows;
  for (const row of getMessagesAfter(conversationId, {
    id: firstRunRow.id,
    createdAt: firstRunRow.createdAt,
  })) {
    if (row.role !== "user") {
      continue;
    }
    for (const block of row.content) {
      // guard:allow-tool-result-only: the local executor's verdict on a
      // delivery it ran. A server-side `web_search_tool_result` carries no
      // `is_error` and never delivers anything.
      if (
        block.type === "tool_result" &&
        block.is_error !== true &&
        typeof block.content === "string" &&
        block.content.includes(DELIVERY_MARKER)
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Whether the child run already got its result to the user: a notification
 * event fired for the child since the run started, or the messaging script's
 * send reported success in the child's latest run rows. */
export function childDeliveredResult(
  childId: string,
  startedAt: number,
): boolean {
  if (hasNotifiedSourceContextSince(childId, startedAt, RESULT_EVENT_NAMES)) {
    return true;
  }
  const latest = resolveLatestRunRow(childId, startedAt);
  return (
    latest !== undefined &&
    deliveredThroughMessagingScript(
      childId,
      collectRunRows(latest, childId, startedAt),
    )
  );
}

/** Read the assistant rows of one turn, bounded by the run start. */
export function collectRunRows(
  latestRow: MessageRow,
  conversationId: string,
  runStartedAt: number,
): MessageRow[] {
  if (latestRow.createdAt < runStartedAt) {
    return [];
  }
  const rows: MessageRow[] = [latestRow];
  if (isStandaloneAssistantMessage(latestRow.role, latestRow.metadata)) {
    return rows;
  }
  let beforeMessageId = latestRow.id;
  while (true) {
    const history = getRecentConversationMessages(
      conversationId,
      RUN_HISTORY_PAGE_SIZE,
      beforeMessageId,
    );
    for (let index = history.length - 1; index >= 0; index--) {
      const row = history[index];
      if (
        isStandaloneAssistantMessage(row.role, row.metadata) ||
        (row.role === "user" && !isToolResultOnlyUserMessage(row))
      ) {
        return rows.reverse();
      }
      if (row.role === "assistant" && row.createdAt >= runStartedAt) {
        rows.push(row);
      }
    }
    if (history.length < RUN_HISTORY_PAGE_SIZE) {
      return rows.reverse();
    }
    beforeMessageId = history[0].id;
  }
}

/** Read the persisted result. Keep markdown for the feed detail panel;
 * flatten only to check emptiness. */
export function resolveRunResult(
  runRows: readonly MessageRow[],
): { body: string; row: MessageRow } | undefined {
  for (let i = runRows.length - 1; i >= 0; i--) {
    const row = runRows[i];
    const text = stringifyMessageContent(row.content);
    const flattened = stripMarkdownForPreview(text).replace(/\s+/g, " ").trim();
    if (flattened) {
      return {
        body: truncate(
          decodeLiteralLineBreaks(text.trim()),
          MAX_RESULT_BODY_CHARS,
        ),
        row,
      };
    }
    return undefined;
  }
  return undefined;
}

export function resolveRunOutput(
  runRows: readonly MessageRow[],
): string | undefined {
  return resolveRunResult(runRows)?.body;
}

/** Read the final assistant row only when it belongs to this run. */
export function resolveLatestRunRow(
  conversationId: string,
  runStartedAt: number,
): MessageRow | undefined {
  const attention = getAttentionStateByConversationIds([conversationId]).get(
    conversationId,
  );
  const assistantMessageId = attention?.latestAssistantMessageId;
  if (!assistantMessageId) {
    return undefined;
  }
  const row = getMessageById(assistantMessageId, conversationId);
  if (!row || row.createdAt < runStartedAt) {
    return undefined;
  }
  return row;
}
