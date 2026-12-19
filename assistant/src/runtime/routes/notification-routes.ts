/**
 * Route handlers for the notification pipeline and delivery acknowledgments.
 */

import { eq } from "drizzle-orm";
import { z } from "zod";

import {
  type FeedItem,
  FeedItemSchema,
  FeedItemStatusSchema,
  NotificationInboxResponseSchema,
} from "../../api/responses/notification-inbox.js";
import { editNotification } from "../../notifications/edit-notification.js";
import { emitNotificationSignal } from "../../notifications/emit-signal.js";
import { listEvents } from "../../notifications/events-store.js";
import { enrichFeedItemsWithSource } from "../../notifications/feed-source-enrichment.js";
import {
  bulkSetFeedItemStatus,
  patchFeedItemStatus,
  readNotificationInbox,
} from "../../notifications/inbox-store.js";
import {
  listNotificationInbox,
  listNotificationInboxRequestSchema,
} from "../../notifications/list-inbox.js";
import {
  AttentionHintsSchema,
  NotificationSourceChannelSchema,
  RoutingIntentSchema,
} from "../../notifications/signal.js";
import {
  NotificationDeliveryResultSchema,
  NotificationReceiptClassSchema,
} from "../../notifications/types.js";
import { UrgencySchema } from "../../notifications/urgency.js";
import {
  addMessage,
  createConversation,
} from "../../persistence/conversation-crud.js";
import { getDb } from "../../persistence/db-connection.js";
import { notificationDeliveries } from "../../persistence/schema/notifications.js";
import { getLogger } from "../../util/logger.js";
import { withSqliteRetry } from "../../util/sqlite-retry.js";
import { ACTOR_PRINCIPALS, LOCAL_PRINCIPALS } from "../auth/route-policy.js";
import { BadRequestError, InternalError, NotFoundError } from "./errors.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";

// ── Notification intent result (client delivery ack) ──────────────────

const NotificationIntentResultParams = z.object({
  deliveryId: z.string().min(1).describe("Notification delivery ID"),
  success: z.boolean().describe("Whether delivery succeeded").optional(),
  errorMessage: z
    .string()
    .describe("Error message if delivery failed")
    .optional(),
  errorCode: z.string().describe("Error code if delivery failed").optional(),
});

function handleNotificationIntentResult({ body = {} }: RouteHandlerArgs) {
  const parsed = NotificationIntentResultParams.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestError("deliveryId is required");
  }
  const validated = parsed.data;

  const db = getDb();
  const now = Date.now();

  db.update(notificationDeliveries)
    .set({
      clientDeliveryStatus: validated.success ? "delivered" : "client_failed",
      clientDeliveryAt: now,
      updatedAt: now,
      ...(validated.errorMessage
        ? { clientDeliveryError: validated.errorMessage }
        : {}),
      ...(validated.errorCode ? { errorCode: validated.errorCode } : {}),
    })
    .where(eq(notificationDeliveries.id, validated.deliveryId))
    .run();

  return { ok: true };
}

// ── Emit signal ───────────────────────────────────────────────────────

const EmitSignalParams = z.object({
  sourceEventName: z.string().min(1),
  sourceChannel: NotificationSourceChannelSchema,
  sourceContextId: z.string().min(1),
  attentionHints: AttentionHintsSchema,
  contextPayload: z.record(z.string(), z.unknown()).optional(),
  routingIntent: RoutingIntentSchema.optional(),
  conversationAffinityHint: z.record(z.string(), z.string()).optional(),
  dedupeKey: z.string().optional(),
  throwOnError: z.boolean().optional(),
});

const EmitSignalResponse = z.object({
  signalId: z.string(),
  dispatched: z.boolean(),
  deduplicated: z.boolean(),
  reason: z.string(),
  selectedChannels: z.array(z.string()),
  deliveryResults: z.array(NotificationDeliveryResultSchema),
  receiptClass: NotificationReceiptClassSchema,
});

async function handleEmitSignal({ body = {} }: RouteHandlerArgs) {
  const parsed = EmitSignalParams.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestError(
      parsed.error.issues[0]?.message ?? "Invalid signal parameters",
    );
  }
  const result = await emitNotificationSignal(parsed.data);
  return {
    signalId: result.signalId,
    dispatched: result.dispatched,
    deduplicated: result.deduplicated,
    reason: result.reason,
    selectedChannels: result.selectedChannels,
    deliveryResults: result.deliveryResults,
    receiptClass: result.receiptClass,
  };
}

// ── Edit notification ─────────────────────────────────────────────────

const EditNotificationParams = z
  .object({
    id: z.string().min(1).describe("Feed item id (notif:<uuid>) or bare uuid"),
    title: z
      .string()
      .optional()
      .describe("New title. An empty value is ignored, never cleared."),
    body: z.string().optional(),
    urgency: UrgencySchema.optional(),
    status: FeedItemStatusSchema.optional(),
  })
  .refine(
    (v) =>
      v.title !== undefined ||
      v.body !== undefined ||
      v.urgency !== undefined ||
      v.status !== undefined,
    {
      message:
        "At least one of `title`, `body`, `urgency`, or `status` must be supplied",
    },
  );

const ChannelEditOutcomeSchema = z.object({
  channel: z.string(),
  deliveryId: z.string(),
  outcome: z.enum(["updated", "unsupported", "skipped", "failed"]),
  reason: z.string().optional(),
});

const EditNotificationResponse = z.object({
  ok: z.boolean(),
  feedItem: FeedItemSchema,
  channels: z.array(ChannelEditOutcomeSchema),
});

async function handleEditNotification({ body = {} }: RouteHandlerArgs) {
  const parsed = EditNotificationParams.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestError(
      parsed.error.issues[0]?.message ?? "Invalid notification parameters",
    );
  }
  const validated = parsed.data;
  const result = await editNotification(validated);
  if (!result) {
    throw new NotFoundError(`No notification found for id ${validated.id}`);
  }
  return {
    ok: true,
    feedItem: result.feedItem,
    channels: result.channels,
  };
}

// ── List events ───────────────────────────────────────────────────────

const ListNotificationEventsParams = z.object({
  limit: z.number().int().positive().optional(),
  sourceEventName: z.string().optional(),
});

const NotificationEventSchema = z.object({
  id: z.string(),
  sourceEventName: z.string(),
  sourceChannel: z.string(),
  sourceContextId: z.string(),
  urgency: z.string(),
  dedupeKey: z.string().nullable(),
  createdAt: z.string(),
});

function handleListEvents({ body = {} }: RouteHandlerArgs) {
  const parsed = ListNotificationEventsParams.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestError(
      parsed.error.issues[0]?.message ?? "Invalid query parameters",
    );
  }
  const validated = parsed.data;
  const rows = listEvents({
    limit: validated.limit,
    sourceEventName: validated.sourceEventName,
  });
  return rows.map((row) => {
    let urgency = "unknown";
    try {
      const hints = AttentionHintsSchema.parse(
        JSON.parse(row.attentionHintsJson),
      );
      urgency = hints.urgency;
    } catch {
      // Leave urgency as "unknown" if parsing fails.
    }
    return {
      id: row.id,
      sourceEventName: row.sourceEventName,
      sourceChannel: row.sourceChannel,
      sourceContextId: row.sourceContextId,
      urgency,
      dedupeKey: row.dedupeKey,
      createdAt: new Date(row.createdAt).toISOString(),
    };
  });
}

// ── Inbox ──────────────────────────────────────────────

const log = getLogger("notification-routes");

// ---------------------------------------------------------------------------
// Response / request schemas
// ---------------------------------------------------------------------------

const patchFeedItemRequestSchema = z.object({
  status: FeedItemStatusSchema,
});

const listNotificationInboxResponseSchema = z.object({
  items: z.array(FeedItemSchema),
  total: z.number().int().nonnegative(),
  returned: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  updatedAt: z.string(),
});

const bulkStatusRequestSchema = z.object({
  from: z.array(FeedItemStatusSchema).min(1),
  to: FeedItemStatusSchema,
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
  const status = parsed.data.status;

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
  return listNotificationInbox(parsed.data);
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
      "Return notification inbox items filtered by status, urgency, category, conversation, and date range. Defaults to excluding dismissed items.",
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

  {
    operationId: "emit_notification_signal",
    endpoint: "notifications/emit",
    method: "POST",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: LOCAL_PRINCIPALS,
    },
    handler: handleEmitSignal,
    summary: "Emit a notification signal",
    description:
      "Emit a notification signal into the pipeline for routing and delivery.",
    tags: ["notifications"],
    requestBody: EmitSignalParams,
    responseBody: EmitSignalResponse,
  },
  {
    operationId: "edit_notification",
    endpoint: "notifications/edit",
    method: "POST",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: LOCAL_PRINCIPALS,
    },
    handler: handleEditNotification,
    summary: "Edit an already-sent notification",
    description:
      "Patch the notification-inbox entry for a notification and, where supported (Slack today), update the delivered message in place.",
    tags: ["notifications"],
    requestBody: EditNotificationParams,
    responseBody: EditNotificationResponse,
    additionalResponses: {
      "404": {
        description: "No notification found for the supplied id",
      },
    },
  },
  {
    operationId: "list_notification_events",
    endpoint: "notifications/events",
    method: "POST",
    policy: {
      requiredScopes: ["settings.read"],
      allowedPrincipalTypes: LOCAL_PRINCIPALS,
    },
    handler: handleListEvents,
    summary: "List notification events",
    description:
      "List recent notification events, optionally filtered by source event name.",
    tags: ["notifications"],
    requestBody: ListNotificationEventsParams,
    responseBody: z.array(NotificationEventSchema),
  },
  {
    operationId: "notificationintentresult_post",
    endpoint: "notification-intent-result",
    method: "POST",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Report notification delivery result",
    description:
      "Client acknowledgment for local notification delivery outcome.",
    tags: ["notifications"],
    handler: handleNotificationIntentResult,
    requestBody: NotificationIntentResultParams,
    responseBody: z.object({
      ok: z.boolean(),
    }),
  },
];
