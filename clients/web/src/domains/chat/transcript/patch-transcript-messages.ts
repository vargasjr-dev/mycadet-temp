import { useChatSessionStore } from "@/domains/chat/chat-session-store";
import type { DisplayMessage } from "@/domains/chat/types/types";

export type MessagesUpdater = (messages: DisplayMessage[]) => DisplayMessage[];

let historyCachePatcher: ((updater: MessagesUpdater) => void) | null = null;

export function registerHistoryCachePatcher(
  fn: ((updater: MessagesUpdater) => void) | null,
): void {
  historyCachePatcher = fn;
}

export function patchTranscriptMessages(updater: MessagesUpdater): void {
  useChatSessionStore.getState().patchSnapshotMessages(updater);
  historyCachePatcher?.(updater);
}
