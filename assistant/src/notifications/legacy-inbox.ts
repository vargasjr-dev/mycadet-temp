import { z } from "zod";

import { FeedItemSchema } from "../api/responses/notification-inbox.js";

/** Workspace migration 079 normalizes pre-v2 files before import. */
export interface LegacyInboxFile {
  version: 2;
  items: z.infer<typeof FeedItemSchema>[];
  updatedAt: string;
}

/**
 * Envelope schema for the on-disk `home-feed.json` file. Items stay
 * unvalidated here so `parseFeedFile` can validate them one at a time.
 */
const notificationInboxEnvelopeSchema = z.object({
  version: z.literal(2),
  items: z.array(z.unknown()),
  updatedAt: z.string(),
});

/** Recover valid rows even when an individual notification is malformed. */
export function parseFeedFile(
  raw: unknown,
): LegacyInboxFile & { droppedCount: number } {
  const envelope = notificationInboxEnvelopeSchema.parse(raw);

  const items: z.infer<typeof FeedItemSchema>[] = [];
  let droppedCount = 0;
  for (const rawItem of envelope.items) {
    const result = FeedItemSchema.safeParse(rawItem);
    if (result.success) {
      items.push(result.data);
    } else {
      droppedCount++;
    }
  }

  return {
    version: envelope.version,
    items,
    updatedAt: envelope.updatedAt,
    droppedCount,
  };
}
