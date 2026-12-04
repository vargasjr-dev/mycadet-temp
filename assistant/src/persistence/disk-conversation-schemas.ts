import { z } from "zod";

/** The legacy conversation view written to meta.json and messages.jsonl. */
export const diskConversationMetaSchema = z.object({
  id: z.string(),
  // The disk view writes JSON null for an absent title/channel
  // (initConversationDir/updateMetaFile stringify `title: conv.title` and
  // `channel: conv.originChannel` verbatim), so both must accept null — a
  // plain `.optional()` rejects the whole meta.json and the recovery
  // migration silently skips the conversation.
  title: z.string().nullable().optional(),
  type: z.string().optional(),
  channel: z.string().nullable().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

export const diskConversationMessageSchema = z.object({
  role: z.enum(["user", "assistant", "system"]),
  ts: z.string().optional(),
  content: z.string().optional(),
  toolCalls: z
    .array(
      z.object({
        name: z.string().optional(),
        input: z.unknown(),
      }),
    )
    .optional(),
  toolResults: z.array(z.object({ content: z.unknown() })).optional(),
  attachments: z.array(z.unknown()).optional(),
});

export type DiskMeta = z.infer<typeof diskConversationMetaSchema>;
export type DiskMessageRecord = z.infer<typeof diskConversationMessageSchema>;
