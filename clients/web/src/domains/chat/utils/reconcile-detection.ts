import { messageIdentityKeys } from "@/domains/chat/utils/message-identity";
import { messagePlainText } from "@/domains/chat/utils/message-plain-text";
import { liveAssistantRowId } from "@/domains/chat/utils/stream-updaters/shared";
import type { DisplayMessage } from "@/domains/chat/types/types";

function serverHasNewAttachments(
  serverMessage: DisplayMessage,
  localMessage: DisplayMessage,
): boolean {
  if (!serverMessage.attachments?.length) {
    return false;
  }
  const localAttachmentIds = new Set(
    localMessage.attachments?.map((attachment) => attachment.id),
  );
  return serverMessage.attachments.some(
    (attachment) => !localAttachmentIds.has(attachment.id),
  );
}

/**
 * Whether the server snapshot carries content the local view does not yet have:
 * a row absent locally, changed text, a newly hydrated attachment, or a
 * deletion on the row's channel (which leaves the stored text intact).
 */
export function serverSnapshotHasNewContent(
  serverMessages: DisplayMessage[],
  localView: DisplayMessage[],
): boolean {
  const localByKey = new Map<string, DisplayMessage>();
  for (const m of localView) {
    for (const key of messageIdentityKeys(m)) {
      if (!localByKey.has(key)) {
        localByKey.set(key, m);
      }
    }
  }
  for (const sm of serverMessages) {
    const match = sm.id ? localByKey.get(sm.id) : undefined;
    if (!match) {
      return true;
    }
    if (
      messagePlainText(match) !== messagePlainText(sm) ||
      serverHasNewAttachments(sm, match) ||
      sm.contentBlocks?.some((block, index) => {
        if (!("messageId" in block)) {
          return false;
        }
        const previous = match.contentBlocks?.[index];
        return (
          previous?.type !== block.type ||
          previous.messageId !== block.messageId
        );
      })
    ) {
      return true;
    }
  }
  return false;
}

export function serverHasAssistantProgress(
  localMessages: DisplayMessage[],
  serverMessages: DisplayMessage[],
  isProcessing: boolean,
): boolean {
  const liveRowId = liveAssistantRowId(localMessages, isProcessing);
  const lastLocalUserIndex = localMessages.findLastIndex(
    (message) => message.role === "user",
  );
  const currentTurnLocalMessages =
    lastLocalUserIndex >= 0
      ? localMessages.slice(lastLocalUserIndex + 1)
      : localMessages;
  const localAssistants = currentTurnLocalMessages.filter(
    (message) => message.role === "assistant",
  );
  const localAssistantById = new Map<string, DisplayMessage>();
  const claimedLocal = new Set<DisplayMessage>();

  for (const message of localAssistants) {
    if (message.id) {
      localAssistantById.set(message.id, message);
    }
  }

  let serverSearchStartIndex = 0;
  if (lastLocalUserIndex >= 0) {
    const lastLocalUser = localMessages[lastLocalUserIndex]!;
    const lastLocalUserText = messagePlainText(lastLocalUser);
    const serverUserIndex = serverMessages.findLastIndex((message) => {
      if (message.role !== "user") {
        return false;
      }
      if (lastLocalUser.id && message.id === lastLocalUser.id) {
        return true;
      }
      return messagePlainText(message) === lastLocalUserText;
    });
    if (serverUserIndex === -1) {
      return false;
    }
    serverSearchStartIndex = serverUserIndex + 1;
  }

  for (const serverMessage of serverMessages.slice(serverSearchStartIndex)) {
    if (serverMessage.role !== "assistant") {
      continue;
    }

    const serverMessageText = messagePlainText(serverMessage);
    const localById = serverMessage.id
      ? localAssistantById.get(serverMessage.id)
      : undefined;
    if (localById) {
      claimedLocal.add(localById);
      if (localById.id === liveRowId) {
        return true;
      }
      if (messagePlainText(localById) !== serverMessageText) {
        return true;
      }
      continue;
    }

    const localByContent = localAssistants.find(
      (message) =>
        !claimedLocal.has(message) &&
        messagePlainText(message) === serverMessageText,
    );
    if (localByContent) {
      claimedLocal.add(localByContent);
      if (localByContent.id === liveRowId) {
        return true;
      }
      continue;
    }

    return true;
  }

  return false;
}
