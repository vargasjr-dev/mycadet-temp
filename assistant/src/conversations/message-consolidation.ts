/**
 * Message consolidation — shared logic that maps the raw DB row sequence
 * onto the displayed transcript.
 *
 * A single "display turn" in the UI can span multiple DB rows. During
 * streaming the agent loop persists each API call as a separate
 * assistant row (deferred consolidation, for prefix-cache stability),
 * and intervening user rows often carry only tool_result blocks that
 * are suppressed at display time. The two-pass collapse here is what
 * turns the raw sequence into the rows the user actually sees.
 *
 *   Pass 1 — `mergeToolResultsIntoAssistantMessages`
 *     For each user row, lift its `tool_result` (and `web_search_tool_result`)
 *     blocks onto the preceding assistant row. If the user row had
 *     nothing else (only tool_result + system_notice blocks), drop the
 *     row entirely. Otherwise keep its non-tool-result content as a
 *     real user message.
 *
 *   Pass 2 — `mergeConsecutiveAssistantMessages`
 *     After pass 1 removes tool-result-only user separators, fold runs
 *     of adjacent assistant rows onto the first row of the run
 *     ("anchor"). Anchors keep their id, createdAt, and metadata;
 *     subagent-notification metadata is promoted from later rows when
 *     the anchor lacks it.
 *
 * `findDisplayTurnEndIndex` is the primitive any write-path needs when
 * it has a single DB-row id and wants to know "which DB rows make up
 * the display turn that this row anchors". It uses the same
 * `isToolResultOnlyUserMessage` predicate that pass 1 uses to decide
 * which user rows are suppressed, so the read-path and write-path
 * agree on cluster boundaries without duplicating the merge code.
 */

import type { MessageRow } from "../persistence/conversation-crud.js";
import type { ContentBlock } from "../providers/types.js";
import { getLogger } from "../util/logger.js";

const log = getLogger("message-consolidation");

// ── Block predicates ────────────────────────────────────────────────

function isToolResultType(type: string): boolean {
  return type === "tool_result" || type === "web_search_tool_result";
}

function isSystemNoticeText(block: ContentBlock): boolean {
  return (
    block.type === "text" &&
    block.text.startsWith("<system_notice>") &&
    block.text.endsWith("</system_notice>")
  );
}

/**
 * True when a user row's content is exclusively tool_result blocks
 * (and optional system_notice text). Such rows are suppressed by the
 * read-path collapse — they exist in the DB to satisfy the LLM's
 * tool_use ↔ tool_result pairing requirement but are never displayed
 * to the user. Any write-path that walks DB rows in display order
 * must treat them as part of the surrounding assistant turn.
 *
 * `excludesToolResultRows()` in `persistence/conversation-crud.ts` mirrors
 * this predicate in SQL for the attachment listing; the two must change
 * together.
 */
export function isToolResultOnlyUserMessage(
  msg: Pick<MessageRow, "role" | "content">,
): boolean {
  if (msg.role !== "user") {
    return false;
  }
  let sawToolResult = false;
  for (const block of msg.content) {
    if (isToolResultType(block.type)) {
      sawToolResult = true;
      continue;
    }
    if (isSystemNoticeText(block)) {
      continue;
    }
    return false;
  }
  return sawToolResult;
}

/** A user input opens a turn. Tool outputs continue the current turn. */
export function isTurnStart(
  row: Pick<MessageRow, "role" | "content">,
): boolean {
  return row.role === "user" && !isToolResultOnlyUserMessage(row);
}

/** Forking at a user prompt preserves that exact prompt. For an assistant
 * reply, include the rest of the reply through the next input boundary. */
export function findDisplayTurnEndIndex(
  messages: MessageRow[],
  startIdx: number,
): number {
  if (messages[startIdx]?.role !== "assistant") {
    return startIdx;
  }
  let end = startIdx;
  while (end + 1 < messages.length) {
    const next = messages[end + 1]!;
    if (isTurnStart(next)) {
      break;
    }
    end++;
  }
  return end;
}

// ── Pass 1: tool-result merging ─────────────────────────────────────

/**
 * Merge tool_result blocks from user messages into the preceding assistant
 * message's content array. This lets renderHistoryContent's pendingToolUses
 * map pair tool_use and tool_result blocks, preventing "unknown" tool names.
 *
 * User messages that consist entirely of tool_result blocks (and optional
 * system_notice text) are removed from the output. Mixed messages (tool_result
 * + real user text) keep only the non-tool-result blocks.
 */
export function mergeToolResultsIntoAssistantMessages(
  messages: MessageRow[],
  mergedIdsByAssistant?: Map<string, string[]>,
): MessageRow[] {
  // Index of the most recent assistant message in the output array.
  let lastAssistantIdx = -1;
  // Parsed content caches — lazily populated per assistant message.
  const parsedAssistantContent = new Map<number, ContentBlock[]>();

  const result: MessageRow[] = [];

  for (const msg of messages) {
    if (msg.role === "assistant") {
      lastAssistantIdx = result.length;
      result.push(msg);
      continue;
    }

    // Only process user messages — other roles pass through.
    if (msg.role !== "user") {
      result.push(msg);
      continue;
    }

    // Separate tool-result blocks from real user content.
    const toolResultBlocks: ContentBlock[] = [];
    const otherBlocks: ContentBlock[] = [];
    for (const block of msg.content) {
      if (isToolResultType(block.type)) {
        toolResultBlocks.push(block);
      } else {
        otherBlocks.push(block);
      }
    }

    // No tool results → pass through unchanged. System notices are only
    // injected alongside tool results in the agent loop, so a pure user
    // message (no tool_result blocks) should never be filtered — even if
    // the user's text happens to look like a system_notice tag.
    if (toolResultBlocks.length === 0) {
      result.push(msg);
      continue;
    }

    // Append tool_result blocks to the preceding assistant message's content.
    // No-op at pagination boundaries (lastAssistantIdx < 0); orphan tool_results
    // are silently dropped by renderHistoryContent downstream either way.
    const assistant =
      lastAssistantIdx >= 0 ? result[lastAssistantIdx] : undefined;
    const canMerge = assistant !== undefined;
    if (canMerge) {
      let assistantContent = parsedAssistantContent.get(lastAssistantIdx);
      if (!assistantContent) {
        assistantContent = [...assistant.content];
        parsedAssistantContent.set(lastAssistantIdx, assistantContent);
      }
      assistantContent.push(...toolResultBlocks);
      const mergedIds = mergedIdsByAssistant?.get(assistant.id) ?? [];
      mergedIds.push(msg.id);
      mergedIdsByAssistant?.set(assistant.id, mergedIds);
    }

    // If the user message had only tool_result (+ system_notice) blocks,
    // suppress it entirely. Otherwise keep the non-tool-result content.
    // System notices don't count as real user content — they are only
    // injected alongside tool results in the agent loop.
    const realUserContent = otherBlocks.filter((b) => !isSystemNoticeText(b));
    if (realUserContent.length > 0) {
      result.push({ ...msg, content: otherBlocks });
    }
    if (!canMerge) {
      lastAssistantIdx = -1;
    }
    // else: tool-result-only → suppressed
  }

  // Write back any modified assistant message content.
  for (const [idx, content] of parsedAssistantContent) {
    result[idx] = { ...result[idx], content };
  }

  return result;
}

// ── Pass 2: consecutive-assistant merging ───────────────────────────

/**
 * Promote metadata fields from a donor message to the surviving message
 * when the survivor lacks them. Currently promotes `subagentNotification`.
 * Returns a new MessageRow if promotion occurred, otherwise the original.
 */
function promoteMetadata(survivor: MessageRow, donor: MessageRow): MessageRow {
  if (donor.metadata?.includes("subagentNotification")) {
    try {
      const survivorMeta = survivor.metadata
        ? JSON.parse(survivor.metadata)
        : {};
      const donorMeta = JSON.parse(donor.metadata);
      if (
        !survivorMeta.subagentNotification &&
        donorMeta.subagentNotification
      ) {
        survivorMeta.subagentNotification = donorMeta.subagentNotification;
        return { ...survivor, metadata: JSON.stringify(survivorMeta) };
      }
    } catch (err) {
      log.warn(
        { err },
        "Failed to parse metadata during assistant message merge",
      );
    }
  }
  return survivor;
}

/**
 * Merge consecutive assistant messages into a single message at query time.
 *
 * During streaming, all assistant turns within one agent loop accumulate on
 * a single client-side message. In the DB, each API turn is stored as a
 * separate assistant row (consolidation is deferred to compaction for
 * prefix-cache stability). This produces N separate assistant messages that
 * the client would otherwise render as N individual rows — each showing
 * "Completed 1 step" instead of one grouped "Completed N steps" accordion.
 *
 * This function concatenates the content block arrays of consecutive
 * assistant messages (no intervening user messages after tool-result
 * merging) into the first message of each run. The merged messages are
 * removed from the output. This is query-time only — the DB is not
 * modified.
 *
 * The first message in each run keeps its id, createdAt, and metadata so
 * that attachment lookups, display timestamps, and subagent notifications
 * continue to work. Metadata from later messages in the run (e.g.
 * subagentNotification) is preserved by promoting it to the surviving
 * message when the surviving message has no metadata of its own for that
 * field.
 */
export function mergeConsecutiveAssistantMessages(messages: MessageRow[]): {
  messages: MessageRow[];
  /** Maps each surviving message ID → all original message IDs merged into it. */
  mergedIdMap: Map<string, string[]>;
} {
  const result: MessageRow[] = [];
  // Key = index in `result`, value = accumulated content blocks.
  const pendingMerges = new Map<number, ContentBlock[]>();
  // Key = index in `result`, value = IDs of messages merged into the target.
  const mergedIds = new Map<number, string[]>();

  for (const msg of messages) {
    const lastIdx = result.length - 1;
    const isConsecutiveAssistant =
      msg.role === "assistant" && result[lastIdx]?.role === "assistant";

    if (!isConsecutiveAssistant) {
      result.push(msg);
      continue;
    }

    // Track the donor message ID.
    let ids = mergedIds.get(lastIdx);
    if (!ids) {
      ids = [];
      mergedIds.set(lastIdx, ids);
    }
    ids.push(msg.id);

    // Lazily parse the target's content on first merge.
    let targetContent = pendingMerges.get(lastIdx);
    if (!targetContent) {
      targetContent = [...result[lastIdx].content];
      pendingMerges.set(lastIdx, targetContent);
    }

    targetContent.push(...msg.content);
    result[lastIdx] = promoteMetadata(result[lastIdx], msg);
  }

  // Write back merged content for any messages that were targets.
  for (const [idx, content] of pendingMerges) {
    result[idx] = { ...result[idx], content };
  }

  // Build the merged ID map keyed by surviving message ID.
  const mergedIdMap = new Map<string, string[]>();
  for (const [idx, ids] of mergedIds) {
    mergedIdMap.set(result[idx].id, ids);
  }

  return { messages: result, mergedIdMap };
}

export function consolidateMessageRows(messages: MessageRow[]): {
  messages: MessageRow[];
  mergedIdMap: Map<string, string[]>;
} {
  const toolMergedIds = new Map<string, string[]>();
  const toolMerged = mergeToolResultsIntoAssistantMessages(
    messages,
    toolMergedIds,
  );
  const consolidated = mergeConsecutiveAssistantMessages(toolMerged);
  const mergedIdMap = new Map<string, string[]>();

  for (const message of consolidated.messages) {
    const assistantDonors = consolidated.mergedIdMap.get(message.id) ?? [];
    const aliases = [
      ...(toolMergedIds.get(message.id) ?? []),
      ...assistantDonors.flatMap((id) => [
        id,
        ...(toolMergedIds.get(id) ?? []),
      ]),
    ];
    if (aliases.length > 0) {
      mergedIdMap.set(message.id, aliases);
    }
  }

  return { messages: consolidated.messages, mergedIdMap };
}
