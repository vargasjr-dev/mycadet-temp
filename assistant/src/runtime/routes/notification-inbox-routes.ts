/**
 * Notification inbox routes.
 *
 * The notification bell and CLI share the same feed. The writer handles
 * persistence, expiry and publication of feed updates.
 */

import { z } from "zod";

import {
  type FeedItem,
  FeedItemSchema,
  type FeedItemStatus,
  NotificationInboxResponseSchema,
} from "../../api/responses/notification-inbox.js";
import { enrichFeedItemsWithSource } from "../../notifications/feed-source-enrichment.js";
import {
  bulkSetFeedItemStatus,
  patchFeedItemStatus,
  readNotificationInbox,
} from "../../notifications/inbox-store.js";
import {
  addMessage,
  createConversation,
} from "../../persistence/conversation-crud.js";
import { getLogger } from "../../util/logger.js";
import { withSqliteRetry } from "../../util/sqlite-retry.js";
import { ACTOR_PRINCIPALS } from "../auth/route-policy.js";
import { BadRequestError, InternalError, NotFoundError } from "./errors.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";

const log = getLogger("notification-inbox-routes");

// ---------------------------------------------------------------------------
// Response / request schemas
// ---------------------------------------------------------------------------

const patchFeedItemRequestSchema = z.object({
  status: z.enum(["new", "seen", "acted_on", "dismissed"]),
});

const listNotificationInboxRequestSchema = z.object({
  includeDismissed: z.boolean().optional(),
  statuses: z
    .array(z.enum(["new", "seen", "acted_on", "dismissed"]))
    .optional(),
  before: z.string().optional(),
  after: z.string().optional(),
  urgencies: z.array(z.enum(["low", "medium", "high", "critical"])).optional(),
  categories: z
    .array(z.enum(["security", "scheduling", "background", "email", "system"]))
    .optional(),
  conversationId: z.string().optional(),
  fromAssistant: z.boolean().optional(),
  noteworthy: z.boolean().optional(),
  limit: z.number().int().positive().max(200).optional(),
  offset: z.number().int().nonnegative().optional(),
});

const listNotificationInboxResponseSchema = z.object({
  items: z.array(FeedItemSchema),
  total: z.number().int().nonnegative(),
  returned: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  updatedAt: z.string(),
});

const bulkStatusRequestSchema = z.object({
  from: z.array(z.enum(["new", "seen", "acted_on", "dismissed"])).min(1),
  to: z.enum(["new", "seen", "acted_on", "dismissed"]),
  ids: z.array(z.string()).optional(),
});

const bulkStatusResponseSchema = z.object({
  updatedCount: z.number().int().min(0),
  updatedAt: z.string(),
});

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export function handleGetNotificationInbox() {
  const feed = readNotificationInbox();
  return {
    items: enrichFeedItemsWithSource(feed.items),
    updatedAt: feed.updatedAt,
  };
}

export async function handlePatchFeedItem({
  pathParams = {},
  body,
}: RouteHandlerArgs): Promise<Record<string, unknown>> {
  const itemId = pathParams.id;

  const parsed = patchFeedItemRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestError("Invalid request body");
  }
  const status: FeedItemStatus = parsed.data.status;

  const currentFeed = readNotificationInbox();
  const existing = currentFeed.items.find((i) => i.id === itemId);
  if (!existing) {
    throw new NotFoundError(`Feed item not found: ${itemId}`);
  }

  const updated = await patchFeedItemStatus(itemId, status);
  if (!updated) {
    log.warn(
      { itemId, status },
      "patchFeedItemStatus returned null despite pre-check — treating as write failure",
    );
    throw new InternalError("Failed to persist feed item status");
  }

  return updated;
}

export function handleListNotificationInbox({ body = {} }: RouteHandlerArgs) {
  const parsed = listNotificationInboxRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestError(
      `Invalid list request: ${parsed.error.issues
        .map((i) => `${i.path.join(".")} ${i.message}`)
        .join("; ")}`,
    );
  }
  const params = parsed.data;

  const beforeMs =
    params.before !== undefined ? Date.parse(params.before) : undefined;
  if (beforeMs !== undefined && Number.isNaN(beforeMs)) {
    throw new BadRequestError(
      `Invalid 'before' timestamp; expected ISO-8601 (got "${params.before}")`,
    );
  }
  const afterMs =
    params.after !== undefined ? Date.parse(params.after) : undefined;
  if (afterMs !== undefined && Number.isNaN(afterMs)) {
    throw new BadRequestError(
      `Invalid 'after' timestamp; expected ISO-8601 (got "${params.after}")`,
    );
  }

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

export async function handleBulkSetFeedItemStatus({ body }: RouteHandlerArgs) {
  const parsed = bulkStatusRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestError(
      `Invalid request body: ${parsed.error.issues
        .map((i) => `${i.path.join(".")} ${i.message}`)
        .join("; ")}`,
    );
  }

  const { from, to, ids } = parsed.data;
  const updatedCount = await bulkSetFeedItemStatus(from, to, ids);
  if (updatedCount === -1) {
    throw new InternalError("Failed to persist bulk feed item status update");
  }

  const { updatedAt } = readNotificationInbox();

  log.info({ from, to, updatedCount }, "POST /v1/notifications/inbox/mark-all");

  return { updatedCount, updatedAt };
}

export async function handlePostFeedAction({
  pathParams = {},
}: RouteHandlerArgs): Promise<Record<string, unknown>> {
  const itemId = pathParams.id;
  const actionId = pathParams.actionId;

  const feed = readNotificationInbox();
  const item: FeedItem | undefined = feed.items.find((i) => i.id === itemId);
  if (!item) {
    throw new NotFoundError(`Feed item not found: ${itemId}`);
  }

  const action = item.actions?.find((a) => a.id === actionId);
  if (!action) {
    throw new NotFoundError(`Action not found on item ${itemId}: ${actionId}`);
  }

  try {
    const conversation = await withSqliteRetry(
      () =>
        createConversation({
          title: action.label,
          source: "notification-inbox",
        }),
      { op: "notificationInbox.createConversation" },
    );
    await addMessage(
      conversation.id,
      "user",
      JSON.stringify([{ type: "text", text: action.prompt }]),
    );
    return { conversationId: conversation.id };
  } catch (err) {
    log.warn(
      { err, itemId, actionId },
      "Failed to create conversation from feed action",
    );
    throw new InternalError("Failed to create conversation for feed action");
  }
}

// ---------------------------------------------------------------------------
// Route definitions
// ---------------------------------------------------------------------------

const inboxRoutes: RouteDefinition[] = [
  {
    operationId: "get_notification_inbox",
    endpoint: "notifications/inbox",
    method: "GET",
    policy: {
      requiredScopes: ["settings.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleGetNotificationInbox,
    summary: "Get notification inbox",
    description: "Return notification feed items with their source details.",
    tags: ["notifications"],
    queryParams: [
      {
        name: "timeAwaySeconds",
        type: "integer",
        required: false,
        description:
          "Ignored. Older daemons require clients to send this value.",
      },
    ],
    responseBody: NotificationInboxResponseSchema,
  },
  {
    operationId: "patch_notification_inbox_item",
    endpoint: "notifications/inbox/:id",
    method: "PATCH",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handlePatchFeedItem,
    summary: "Patch notification inbox item status",
    description:
      "Update the `status` field of a single feed item (e.g. mark it seen or acted_on). Returns the updated item on success, 404 if the item does not exist, 500 if the underlying write fails.",
    tags: ["notifications"],
    requestBody: patchFeedItemRequestSchema,
    responseBody: FeedItemSchema,
    additionalResponses: {
      "404": { description: "Feed item not found" },
      "500": { description: "Failed to persist feed item status" },
    },
  },
  {
    operationId: "list_notification_inbox",
    endpoint: "notifications/inbox/query",
    method: "POST",
    policy: {
      requiredScopes: ["settings.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleListNotificationInbox,
    summary: "List notification inbox items with filters",
    description:
      "Return notification inbox items filtered by status, urgency, category, conversation, and date range. Defaults to excluding dismissed items. Used by the assistant CLI to inspect what notifications have been surfaced to the user.",
    tags: ["notifications"],
    requestBody: listNotificationInboxRequestSchema,
    responseBody: listNotificationInboxResponseSchema,
  },
  {
    operationId: "mark_all_notification_inbox",
    endpoint: "notifications/inbox/mark-all",
    method: "POST",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleBulkSetFeedItemStatus,
    summary: "Bulk update notification inbox item statuses",
    description:
      "Flip every notification inbox item currently at one of the `from` statuses to the single `to` status. Returns the count of items whose status actually changed (items already at `to`, or outside `from`, are left untouched). Used to implement 'Mark all as read' (from=['new'], to='seen') and 'Clear all' (from=['new','seen','acted_on'], to='dismissed').",
    tags: ["notifications"],
    requestBody: bulkStatusRequestSchema,
    responseBody: bulkStatusResponseSchema,
    additionalResponses: {
      "500": { description: "Failed to persist bulk status update" },
    },
  },
  {
    operationId: "trigger_notification_inbox_action",
    endpoint: "notifications/inbox/:id/actions/:actionId",
    method: "POST",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handlePostFeedAction,
    summary: "Trigger notification inbox action",
    description:
      "Create a new conversation pre-seeded with the action's prompt as the first user message. Returns the new `conversationId`.",
    tags: ["notifications"],
    responseBody: z.object({
      conversationId: z.string(),
    }),
    additionalResponses: {
      "404": { description: "Feed item or action not found" },
      "500": { description: "Failed to create conversation" },
    },
  },
];

// Older web builds and CLIs use the original URLs and IPC operation ids.
// Share the same handlers and authorization policies.
export const ROUTES: RouteDefinition[] = [
  ...inboxRoutes,
  ...inboxRoutes.map((route) => ({
    ...route,
    endpoint: route.endpoint.replace("notifications/inbox", "home/feed"),
    operationId: route.operationId.replace("notification_inbox", "home_feed"),
  })),
];
