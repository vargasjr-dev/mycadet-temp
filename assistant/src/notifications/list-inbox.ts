import { z } from "zod";

import {
  FeedItemCategorySchema,
  type FeedItemStatus,
  FeedItemStatusSchema,
  FeedItemUrgencySchema,
} from "../api/responses/notification-inbox.js";
import { enrichFeedItemsWithSource } from "./feed-source-enrichment.js";
import { readNotificationInbox } from "./inbox-store.js";

const timestamp = z
  .string()
  .refine(
    (value) => Number.isFinite(Date.parse(value)),
    "Expected an ISO-8601 timestamp",
  );
export const listNotificationInboxRequestSchema = z.object({
  includeDismissed: z.boolean().optional(),
  statuses: z.array(FeedItemStatusSchema).optional(),
  before: timestamp.optional(),
  after: timestamp.optional(),
  urgencies: z.array(FeedItemUrgencySchema).optional(),
  categories: z.array(FeedItemCategorySchema).optional(),
  conversationId: z.string().optional(),
  fromAssistant: z.boolean().optional(),
  noteworthy: z.boolean().optional(),
  limit: z.number().int().positive().max(200).optional(),
  offset: z.number().int().nonnegative().optional(),
});

export function listNotificationInbox(
  params: z.infer<typeof listNotificationInboxRequestSchema>,
) {
  const beforeMs =
    params.before === undefined ? undefined : Date.parse(params.before);
  const afterMs =
    params.after === undefined ? undefined : Date.parse(params.after);
  // `statuses` is the explicit override. Otherwise default to excluding
  // dismissed unless includeDismissed=true — the assistant's primary use
  // case is "what's still outstanding", so dismissed items are noise
  // unless explicitly requested.
  const statusFilter: Set<FeedItemStatus> | null = params.statuses
    ? new Set(params.statuses)
    : params.includeDismissed
      ? null
      : new Set<FeedItemStatus>(["new", "seen", "acted_on"]);

  const urgencySet = params.urgencies ? new Set(params.urgencies) : null;
  const categorySet = params.categories ? new Set(params.categories) : null;

  const feed = readNotificationInbox();

  const filtered = feed.items.filter((item) => {
    if (statusFilter && !statusFilter.has(item.status)) {
      return false;
    }
    if (urgencySet) {
      if (!item.urgency || !urgencySet.has(item.urgency)) {
        return false;
      }
    }
    if (categorySet) {
      if (!item.category || !categorySet.has(item.category)) {
        return false;
      }
    }
    if (
      params.conversationId !== undefined &&
      item.conversationId !== params.conversationId
    ) {
      return false;
    }
    if (
      params.fromAssistant !== undefined &&
      (item.fromAssistant ?? false) !== params.fromAssistant
    ) {
      return false;
    }
    if (
      params.noteworthy !== undefined &&
      (item.noteworthy ?? false) !== params.noteworthy
    ) {
      return false;
    }

    if (beforeMs !== undefined || afterMs !== undefined) {
      const createdMs = Date.parse(item.createdAt);
      if (Number.isNaN(createdMs)) {
        return false;
      }
      if (beforeMs !== undefined && createdMs >= beforeMs) {
        return false;
      }
      if (afterMs !== undefined && createdMs <= afterMs) {
        return false;
      }
    }

    return true;
  });

  const total = filtered.length;
  const offset = params.offset ?? 0;
  const limit = params.limit ?? 20;
  const items = enrichFeedItemsWithSource(
    filtered.slice(offset, offset + limit),
  );

  return {
    items,
    total,
    returned: items.length,
    hasMore: total > offset + items.length,
    updatedAt: feed.updatedAt,
  };
}
