import type { DisplayMessage } from "@/domains/chat/types/types";

/** A mixed reply can still carry visible text and attachments. */
export function isChannelDeleted(message: DisplayMessage): boolean {
  return (
    message.contentBlocks?.length === 1 &&
    message.contentBlocks[0]?.type === "deleted"
  );
}
