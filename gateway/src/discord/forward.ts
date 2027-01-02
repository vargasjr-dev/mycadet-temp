/**
 * Builds the Discord Gateway callback that ingests and forwards messages.
 */
import type { Logger } from "pino";

import { readSavedIngressPublicBaseUrl } from "../remote-web/public-base-url.js";
import {
  appendFailedAttachmentNotice,
  ingestAttachments,
} from "../attachments/ingest.js";
import { sendDiscordReply } from "../channels/intercept-reply.js";
import type { ConversationTaskQueue } from "../channels/conversation-queue.js";
import type { DiscordGatewayEventHandler } from "./gateway-socket.js";
import { downloadDiscordFile } from "./download.js";
import { uploadAttachment } from "../runtime/client.js";
import { handleInbound } from "../handlers/handle-inbound.js";
import { upsertContactChannel } from "../verification/contact-helpers.js";

export function createDiscordInboundEventHandler(options: {
  botToken: string;
  log: Logger;
  forwardQueue: ConversationTaskQueue;
}): DiscordGatewayEventHandler {
  const { log, forwardQueue } = options;

  return (event, attachmentRefs) => {
    // A guild channel is a room the actor is standing in, not their private
    // delivery address. Recording it as externalChatId would post private
    // notices in public, so only DMs carry that field. Only the two
    // admission-gated, user-authored kinds seed a contact: every other kind
    // (reactions, button presses, unattributed deletes) rides ungated, and
    // seeding from one would mint a contact record for any stranger who
    // touches a visible channel, which the trust resolver then reads as an
    // existing unverified contact.
    const eventKind = event.message.eventKind;
    if (
      !event.source.actorUnattributed &&
      (eventKind === "message" || eventKind === "edit")
    ) {
      void upsertContactChannel({
        sourceChannel: "discord",
        externalUserId: event.actor.actorExternalId,
        ...(event.source.chatType === "dm"
          ? { externalChatId: event.message.conversationExternalId }
          : {}),
        displayName: event.actor.displayName,
        username: event.actor.username,
      }).catch(() => {});
    }

    // The event's conversation address is the parent channel for threaded
    // messages, and a Discord thread is itself a channel. Include the thread
    // snowflake so replies stay inside the thread.
    const threadId = event.source.threadId;
    const replyCallbackUrl = threadId
      ? `${readSavedIngressPublicBaseUrl()}/deliver/discord?${new URLSearchParams({ threadId })}`
      : `${readSavedIngressPublicBaseUrl()}/deliver/discord`;

    const sendInterceptReply = (text: string) =>
      sendDiscordReply(
        options.botToken,
        threadId || event.message.conversationExternalId,
        text,
      );
    const forward = async () => {
      try {
        let attachmentIds: string[] | undefined;
        const eventAttachments = event.message.attachments;
        if (eventAttachments && eventAttachments.length > 0 && attachmentRefs) {
          const result = await ingestAttachments(
            "discord",
            eventAttachments,
            log,
            {
              download: (attachment, maxBytes) => {
                const reference = attachmentRefs.get(attachment.fileId);
                if (!reference) {
                  throw new Error(
                    `No Discord attachment found for ${attachment.fileId}`,
                  );
                }
                return downloadDiscordFile(reference, maxBytes, log);
              },
              upload: (downloaded) =>
                uploadAttachment(downloaded, {
                  skipCircuitBreaker: true,
                }),
              failurePolicy: { mode: "skip" },
            },
          );
          attachmentIds = result.attachmentIds;
          event.message.content = appendFailedAttachmentNotice(
            event.message.content,
            result,
          );
        }

        await handleInbound(event, {
          replyCallbackUrl,
          sendInterceptReply,
          ...(attachmentIds && attachmentIds.length > 0
            ? { attachmentIds }
            : {}),
        }).catch((err) => {
          log.error(
            {
              err,
              conversationExternalId: event.message.conversationExternalId,
            },
            "Failed to forward Discord event to runtime",
          );
        });
      } catch (err) {
        log.error(
          {
            err,
            conversationExternalId: event.message.conversationExternalId,
          },
          "Failed to process Discord event, delivering without attachments",
        );
        await handleInbound(event, {
          replyCallbackUrl,
          sendInterceptReply,
        }).catch((fwdErr) => {
          log.error(
            {
              err: fwdErr,
              conversationExternalId: event.message.conversationExternalId,
            },
            "Failed to forward Discord event to runtime (fallback)",
          );
        });
      }
    };

    void forwardQueue
      .enqueue(event.message.conversationExternalId, forward)
      .catch((err) => {
        log.error(
          {
            err,
            conversationExternalId: event.message.conversationExternalId,
          },
          "Unhandled error in Discord forward",
        );
      });
  };
}
