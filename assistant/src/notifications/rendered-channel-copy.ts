import { z } from "zod";

/**
 * The per-channel rendered presentation of a notification, as the copy
 * composers produce it and the channel adapters consume it. Its own leaf
 * module because every layer of the notification pipeline — schema hub, copy
 * composers, render utils — speaks this shape, and a shared type that lives in
 * any one of them drags the others into a cycle.
 */
export const RenderedChannelCopySchema = z.object({
  title: z.string(),
  body: z.string(),
  deliveryText: z.string().optional(),
  conversationTitle: z.string().optional(),
  conversationSeedMessage: z.string().optional(),
  seedContentBlocks: z.array(z.unknown()).optional(),
});
export type RenderedChannelCopy = z.infer<typeof RenderedChannelCopySchema>;
