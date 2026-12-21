import type { DisplayMessage } from "@/domains/chat/types/types";

function mergeStringArrays(
  current: string[] | undefined,
  incoming: string[] | undefined,
): string[] | undefined {
  const merged = [...new Set([...(current ?? []), ...(incoming ?? [])])];
  return merged.length > 0 ? merged : undefined;
}

/**
 * Concatenate two arrays, returning whichever side is populated when the
 * other is empty / undefined. Used by the adjacent-assistant fold to avoid
 * materialising `[...undefined, ...x]` and stripping the undefined slot in
 * the spread output.
 */
function concatOptionalArrays<T>(
  current: T[] | undefined,
  incoming: T[] | undefined,
): T[] | undefined {
  if (!current || current.length === 0) {
    return incoming;
  }
  if (!incoming || incoming.length === 0) {
    return current;
  }
  return [...current, ...incoming];
}

function remapAdjacentContentOrder(
  entries: Array<{ type: string; id: string }> | undefined,
  offsets: {
    text: number;
    attachment: number;
    toolCall: number;
    surface: number;
    thinking: number;
  },
): Array<{ type: string; id: string }> | undefined {
  if (!entries || entries.length === 0) {
    return entries;
  }
  if (
    offsets.text === 0 &&
    offsets.attachment === 0 &&
    offsets.toolCall === 0 &&
    offsets.surface === 0 &&
    offsets.thinking === 0
  ) {
    return entries;
  }
  return entries.map((entry) => {
    const offset = pickContentOrderOffset(entry.type, offsets);
    if (offset === 0) {
      return entry;
    }
    if (!/^\d+$/.test(entry.id)) {
      return entry;
    }
    const idx = parseInt(entry.id, 10);
    return { ...entry, id: String(idx + offset) };
  });
}

function pickContentOrderOffset(
  entryType: string,
  offsets: {
    text: number;
    attachment: number;
    toolCall: number;
    surface: number;
    thinking: number;
  },
): number {
  if (entryType === "text") {
    return offsets.text;
  }
  if (entryType === "attachment") {
    return offsets.attachment;
  }
  if (entryType === "tool" || entryType === "toolCall") {
    return offsets.toolCall;
  }
  if (entryType === "surface") {
    return offsets.surface;
  }
  if (entryType === "thinking") {
    return offsets.thinking;
  }
  return 0;
}

// Older daemons and live updates may carry facts only on the row.
// Folding those would lose them. Ordered blocks survive concatenation.
export function canMergeAssistantContent(message: DisplayMessage): boolean {
  if (
    message.role !== "assistant" ||
    message.slackMessage?.eventKind === "reaction"
  ) {
    return false;
  }
  if (message.contentBlocks?.some((block) => "messageId" in block)) {
    return true;
  }
  return (
    message.deletedAt == null &&
    !message.isSystemCard &&
    !message.isNoResponse &&
    !message.reaction &&
    !message.providerError
  );
}

function canFoldAdjacentAssistant(
  survivor: DisplayMessage,
  donor: DisplayMessage,
): boolean {
  // Optimistic ids are client UUIDs not yet echoed by the server; the
  // snapshot reconcile's optimistic echo-swap needs them to stay
  // standalone until the server snapshot lands.
  if (survivor.isOptimistic || donor.isOptimistic) {
    return false;
  }
  if (
    survivor.isSubagentNotification ||
    donor.isSubagentNotification ||
    survivor.isAcpNotification ||
    donor.isAcpNotification ||
    survivor.isBackgroundEventNotification ||
    donor.isBackgroundEventNotification
  ) {
    return false;
  }
  return canMergeAssistantContent(survivor) && canMergeAssistantContent(donor);
}

function foldAdjacentAssistant(
  survivor: DisplayMessage,
  donor: DisplayMessage,
): DisplayMessage {
  const offsets = {
    text: survivor.textSegments?.length ?? 0,
    attachment: survivor.attachments?.length ?? 0,
    toolCall: survivor.toolCalls?.length ?? 0,
    surface: survivor.surfaces?.length ?? 0,
    thinking: survivor.thinkingSegments?.length ?? 0,
  };

  const textSegments = concatOptionalArrays(
    survivor.textSegments,
    donor.textSegments,
  );
  const remappedDonorContentOrder = remapAdjacentContentOrder(
    donor.contentOrder,
    offsets,
  );
  const contentOrder = concatOptionalArrays(
    survivor.contentOrder,
    remappedDonorContentOrder,
  );
  const toolCalls = concatOptionalArrays(survivor.toolCalls, donor.toolCalls);
  const surfaces = concatOptionalArrays(survivor.surfaces, donor.surfaces);
  const attachments = concatOptionalArrays(
    survivor.attachments,
    donor.attachments,
  );
  const thinkingSegments = concatOptionalArrays(
    survivor.thinkingSegments,
    donor.thinkingSegments,
  );
  const contentBlocks = survivor.contentBlocks
    ? [...survivor.contentBlocks, ...(donor.contentBlocks ?? [])]
    : donor.contentBlocks;

  // Donor's id becomes a merged alias on the survivor so subsequent
  // reconcile / SSE lookups by donor id still resolve to the survivor.
  const mergedMessageIds = mergeStringArrays(
    survivor.mergedMessageIds,
    [donor.id, ...(donor.mergedMessageIds ?? [])].filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    ),
  );

  const merged: DisplayMessage = {
    ...survivor,
  };
  if (contentBlocks?.some((block) => "messageId" in block)) {
    delete merged.isSystemCard;
    delete merged.isNoResponse;
    delete merged.reaction;
    delete merged.deletedAt;
    delete merged.providerError;
  }
  if (textSegments) {
    merged.textSegments = textSegments;
  }
  if (contentOrder) {
    merged.contentOrder = contentOrder;
  }
  if (toolCalls) {
    merged.toolCalls = toolCalls;
  }
  if (surfaces) {
    merged.surfaces = surfaces;
  }
  if (attachments) {
    merged.attachments = attachments;
  }
  if (thinkingSegments) {
    merged.thinkingSegments = thinkingSegments;
  }
  if (contentBlocks) {
    merged.contentBlocks = contentBlocks;
  }
  if (mergedMessageIds) {
    merged.mergedMessageIds = mergedMessageIds;
  }
  return merged;
}

export function mergeAdjacentAssistantMessages(
  messages: DisplayMessage[],
): DisplayMessage[] {
  let firstFoldIdx = -1;
  for (let i = 1; i < messages.length; i++) {
    if (canFoldAdjacentAssistant(messages[i - 1]!, messages[i]!)) {
      firstFoldIdx = i;
      break;
    }
  }
  if (firstFoldIdx === -1) {
    return messages;
  }

  const result: DisplayMessage[] = messages.slice(0, firstFoldIdx);
  for (let i = firstFoldIdx; i < messages.length; i++) {
    const msg = messages[i]!;
    const survivor = result[result.length - 1];
    if (survivor && canFoldAdjacentAssistant(survivor, msg)) {
      result[result.length - 1] = foldAdjacentAssistant(survivor, msg);
    } else {
      result.push(msg);
    }
  }
  return result;
}
