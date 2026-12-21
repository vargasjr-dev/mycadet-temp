import type {
  ConversationContentBlock,
  ConversationEventBlock,
} from "@mycadet/assistant-api";
import { mapRuntimeToolCalls } from "@/domains/chat/api/messages";
import type { DisplayMessage } from "@/domains/chat/types/types";
import { wireSurfaceToDisplay } from "@/domains/chat/utils/map-runtime-message";

function isEvent(
  block: ConversationContentBlock,
): block is ConversationEventBlock {
  return "messageId" in block;
}

const cache = new WeakMap<DisplayMessage, DisplayMessage[]>();

// A single turn can contain several kinds of output. Keep the canonical
// message intact for reconciliation and split it only for the transcript.
export function expandMessageEvents(message: DisplayMessage): DisplayMessage[] {
  const blocks = message.contentBlocks;
  if (!blocks?.some(isEvent)) {
    return [message];
  }
  const cached = cache.get(message);
  if (cached) {
    return cached;
  }
  const rows: DisplayMessage[] = [];
  let run: ConversationContentBlock[] = [];
  let id = message.id;
  function flush() {
    if (!run.length) {
      return;
    }
    const tools = run.flatMap((b) =>
      b.type === "tool_use" ? [b.toolCall] : [],
    );
    const attachmentIds = new Set(
      run.flatMap((b) => (b.type === "attachment" ? [b.attachment.id] : [])),
    );
    rows.push({
      ...message,
      id,
      clientMessageId: undefined,
      mergedMessageIds: undefined,
      slackMessage: id === message.id ? message.slackMessage : undefined,
      contentBlocks: run,
      contentOrder: undefined,
      textSegments: run.flatMap((b) => (b.type === "text" ? [b.text] : [])),
      thinkingSegments: run.flatMap((b) =>
        b.type === "thinking" ? [b.thinking] : [],
      ),
      toolCalls: mapRuntimeToolCalls(tools, id),
      surfaces: run.flatMap((b) =>
        b.type === "surface" ? [wireSurfaceToDisplay(b.surface)] : [],
      ),
      attachments: message.attachments?.filter((a) => attachmentIds.has(a.id)),
    });
    run = [];
  }
  for (const block of blocks) {
    if (!isEvent(block)) {
      run.push(block);
      continue;
    }
    flush();
    const text = "text" in block ? block.text : undefined;
    const row: DisplayMessage = {
      id: block.messageId,
      role: message.role,
      timestamp: Date.parse(block.timestamp),
      slackMessage:
        block.messageId === message.id ? message.slackMessage : undefined,
      contentBlocks: text ? [{ type: "text", text }] : [],
      textSegments: text ? [text] : [],
    };
    switch (block.type) {
      case "system_card":
        row.isSystemCard = true;
        break;
      case "provider_error":
        row.providerError = block.providerError;
        break;
      case "reaction":
        row.reaction = block.reaction;
        break;
      case "no_response":
        row.isNoResponse = true;
        break;
      case "deleted":
        row.deletedAt = block.deletedAt;
        break;
    }
    rows.push(row);
    // The next source row after an event is the anchor of the next run.
    const ids = message.mergedMessageIds ?? [];
    id = ids[ids.indexOf(block.messageId) + 1] ?? message.id;
  }
  flush();
  cache.set(message, rows);
  return rows;
}
