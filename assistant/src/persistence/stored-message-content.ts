import { pickReactionEmojiFields } from "@mycadet/service-contracts/reactions";

import { readProviderMetadata } from "../messaging/read-provider-metadata.js";
import type { ContentBlock } from "../providers/types.js";
import { safeParseRecord } from "../util/json.js";
import {
  isNoResponseMetadata,
  isProviderErrorMetadata,
  isSystemCardMetadata,
} from "./conversation-types.js";
import { resolveMessageContentBlocks } from "./message-content-file.js";

// Inserts and late channel updates share this boundary. Ordinary messages
// (including streaming file refs) pass through without decoding their content.
export function storedMessageContent(row: {
  id: string;
  role: string;
  createdAt: number;
  content: string;
  metadata?: string | null;
}): string {
  const { metadata, content } = row;
  if (!metadata || !/messageKind|reaction|deletedAt/.test(metadata)) {
    return content;
  }
  const meta = safeParseRecord(metadata);
  const provider = readProviderMetadata(metadata);
  const source = {
    messageId: row.id,
    timestamp: new Date(
      typeof meta.sentAt === "number" ? meta.sentAt : row.createdAt,
    ).toISOString(),
  };
  const encode = (block: ContentBlock) => JSON.stringify([block]);
  const blocks = resolveMessageContentBlocks(content);
  const text = () =>
    blocks.flatMap((b) => ("text" in b ? [b.text] : [])).join("\n");
  if (provider?.deletedAt !== undefined) {
    if (blocks[0]?.type === "deleted") {
      return content;
    }
    return encode({
      ...source,
      type: "deleted",
      deletedAt: provider.deletedAt,
      text: text(),
    });
  }
  if (provider?.eventKind === "reaction" && provider.reaction) {
    const r = provider.reaction;
    return encode({
      ...source,
      type: "reaction",
      reaction: {
        emoji: r.emoji,
        ...pickReactionEmojiFields(r),
        op: r.op,
        targetMessageId: r.targetMessageId,
        actorDisplayName: r.actorDisplayName,
        selfAuthored: row.role === "assistant" || undefined,
      },
    });
  }
  if (isSystemCardMetadata(meta)) {
    return encode({ ...source, type: "system_card", text: text() });
  }
  if (isNoResponseMetadata(meta)) {
    if (blocks.some((block) => block.type === "no_response")) {
      return content;
    }
    const silence: ContentBlock = { ...source, type: "no_response" };
    return JSON.stringify([
      ...blocks.filter((block) => block.type !== "text"),
      silence,
    ]);
  }
  if (isProviderErrorMetadata(meta)) {
    return encode({
      ...source,
      type: "provider_error",
      text: text(),
      providerError: {
        code:
          typeof meta.providerErrorCode === "string"
            ? meta.providerErrorCode
            : undefined,
        category:
          typeof meta.providerErrorCategory === "string"
            ? meta.providerErrorCategory
            : undefined,
      },
    });
  }
  return content;
}
