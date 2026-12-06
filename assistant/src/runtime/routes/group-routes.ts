/**
 * Route handlers for conversation group management.
 *
 * GET    /v1/groups              — list all groups
 * POST   /v1/groups              — create a custom group
 * PATCH  /v1/groups/:groupId     — update a group
 * DELETE /v1/groups/:groupId     — delete a group
 * POST   /v1/groups/reorder      — reorder groups
 * PUT    /v1/conversations/:id/group — file a conversation into a group
 */
import { z } from "zod";

import {
  batchSetConversationPlacement,
  getConversation,
  getDisplayMetaForConversations,
} from "../../persistence/conversation-crud.js";
import {
  createGroup,
  deleteGroup,
  getGroup,
  listGroups,
  reorderGroups,
  updateGroup,
} from "../../persistence/group-crud.js";
import { resolveGroupReference } from "../../persistence/group-reference.js";
import { ACTOR_PRINCIPALS } from "../auth/route-policy.js";
import {
  publishConversationListAndMetadataChanged,
  publishConversationListChanged,
} from "../sync/resource-sync-events.js";
import { BadRequestError, ForbiddenError, NotFoundError } from "./errors.js";
import { parseBody } from "./parse-body.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";

const groupSchema = z.object({
  id: z.string(),
  name: z.string(),
  icon: z
    .string()
    .nullable()
    .optional()
    .describe("Client-chosen icon name; null when the group has none"),
  sortPosition: z.number(),
  isSystemGroup: z.boolean(),
});

/**
 * Validate an `icon` field from a request body. Returns the normalized value:
 * `undefined` = field absent (leave unchanged), `null` = clear the icon,
 * string = set it. Icon names are client-defined identifiers, not free text.
 */
function parseIconField(value: unknown): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== "string" || value.length > 100) {
    throw new BadRequestError(
      "icon must be a string of at most 100 characters or null",
    );
  }
  return value;
}

function serializeGroup(group: ReturnType<typeof getGroup>) {
  if (!group) {
    return null;
  }
  return {
    id: group.id,
    name: group.name,
    icon: group.icon,
    sortPosition: group.sortPosition,
    isSystemGroup: group.isSystemGroup,
  };
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

function handleListGroups() {
  const groups = listGroups();
  return { groups: groups.map(serializeGroup) };
}

function handleCreateGroup({ body = {}, headers }: RouteHandlerArgs) {
  const name = body.name;
  if (!name || typeof name !== "string") {
    throw new BadRequestError("Missing or invalid name");
  }
  const icon = parseIconField(body.icon);
  try {
    const group = createGroup(name, icon);
    publishConversationListChanged(
      "created",
      headers?.["x-cadet-client-id"]?.trim() || undefined,
    );
    return serializeGroup(group);
  } catch (err) {
    if (
      err instanceof Error &&
      err.message.includes("sort_position must be >= 4")
    ) {
      throw new BadRequestError(
        "Too many custom groups — sort_position ceiling reached",
      );
    }
    throw err;
  }
}

function handleUpdateGroup({
  pathParams = {},
  body = {},
  headers,
}: RouteHandlerArgs) {
  const groupId = pathParams.groupId;
  const existing = getGroup(groupId);
  if (!existing) {
    throw new NotFoundError("Group not found");
  }
  const name = typeof body.name === "string" ? body.name : undefined;
  const sortPosition = body.sortPosition;
  if (name !== undefined && typeof name !== "string") {
    throw new BadRequestError("name must be a string");
  }
  const icon = parseIconField(body.icon);
  if (sortPosition !== undefined && typeof sortPosition !== "number") {
    throw new BadRequestError("sortPosition must be a number");
  }
  if (existing.isSystemGroup && sortPosition !== undefined) {
    throw new ForbiddenError("System group sort position cannot be changed");
  }
  if (
    sortPosition !== undefined &&
    (typeof sortPosition !== "number" ||
      !isFinite(sortPosition) ||
      sortPosition < 4)
  ) {
    throw new BadRequestError("Custom group sort_position must be >= 4");
  }
  const updated = updateGroup(groupId, { name, icon, sortPosition });
  if (!updated) {
    throw new NotFoundError("Group not found");
  }
  publishConversationListChanged(
    "reordered",
    headers?.["x-cadet-client-id"]?.trim() || undefined,
  );
  return serializeGroup(updated);
}

function handleDeleteGroup({ pathParams = {}, headers }: RouteHandlerArgs) {
  const groupId = pathParams.groupId;
  const existing = getGroup(groupId);
  if (!existing) {
    throw new NotFoundError("Group not found");
  }
  if (existing.isSystemGroup) {
    throw new ForbiddenError("System groups cannot be deleted");
  }
  deleteGroup(groupId);
  publishConversationListChanged(
    "reordered",
    headers?.["x-cadet-client-id"]?.trim() || undefined,
  );
}

function handleReorderGroups({ body = {}, headers }: RouteHandlerArgs) {
  const request = parseBody(reorderGroupsRequestSchema, body);
  const updates = request.updates;
  if (!Array.isArray(updates)) {
    throw new BadRequestError("Missing updates array");
  }
  for (const update of updates) {
    const group = getGroup(update.groupId);
    if (!group) {
      continue;
    }
    if (group.isSystemGroup) {
      throw new ForbiddenError(
        `Cannot reorder system group: ${update.groupId}`,
      );
    }
    if (
      typeof update.sortPosition !== "number" ||
      !isFinite(update.sortPosition) ||
      update.sortPosition < 4
    ) {
      throw new BadRequestError(
        `Custom group sort_position must be >= 4 (got ${update.sortPosition} for ${update.groupId})`,
      );
    }
  }
  reorderGroups(updates);
  publishConversationListChanged(
    "reordered",
    headers?.["x-cadet-client-id"]?.trim() || undefined,
  );
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Route definitions
// ---------------------------------------------------------------------------

const reorderGroupsRequestSchema = z.object({
  updates: z
    .array(
      z.object({
        groupId: z.string(),
        sortPosition: z.number(),
      }),
    )
    .describe("Array of { groupId, sortPosition } objects"),
});

function handleSetConversationGroup({
  pathParams = {},
  body = {},
}: RouteHandlerArgs) {
  const conversationId = pathParams.id;
  if (!conversationId || typeof conversationId !== "string") {
    throw new BadRequestError("Missing conversation id");
  }
  const ref = body.group;
  if (!ref || typeof ref !== "string" || !ref.trim()) {
    throw new BadRequestError("Missing group reference (a group name or id)");
  }
  const resolved = resolveGroupReference(ref);
  if ("error" in resolved) {
    throw new BadRequestError(resolved.error);
  }
  const group = resolved.group;
  const conversation = getConversation(conversationId);
  if (!conversation) {
    throw new NotFoundError(`No conversation found with id ${conversationId}`);
  }

  const meta = getDisplayMetaForConversations([conversationId]).get(
    conversationId,
  );
  const alreadyInGroup = meta?.groupId === group.id;
  let surfacedConversation = false;
  if (!alreadyInGroup) {
    batchSetConversationPlacement([{ id: conversationId, groupId: group.id }]);
    publishConversationListAndMetadataChanged("reordered", [conversationId]);
    const surfaces =
      group.id === "system:pinned" || !group.id.startsWith("system:");
    surfacedConversation =
      conversation.conversationType !== "standard" && surfaces;
  }

  return {
    ok: true,
    conversationId,
    groupId: group.id,
    groupName: group.name,
    alreadyInGroup,
    pinned: group.id === "system:pinned",
    demoted:
      group.id === "system:scheduled" || group.id === "system:background",
    surfacedConversation,
  };
}

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "groups_list",
    endpoint: "groups",
    method: "GET",
    policy: {
      requiredScopes: ["chat.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleListGroups,
    summary: "List groups",
    description: "Return all conversation groups.",
    tags: ["groups"],
    responseBody: z.object({ groups: z.array(groupSchema) }),
  },
  {
    operationId: "groups_create",
    endpoint: "groups",
    method: "POST",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleCreateGroup,
    responseStatus: "201",
    summary: "Create group",
    description:
      "Create a new custom conversation group. Server assigns sort_position.",
    tags: ["groups"],
    requestBody: z.object({
      name: z.string().describe("Group name"),
      icon: z
        .string()
        .nullable()
        .optional()
        .describe("Client-chosen icon name"),
    }),
    responseBody: groupSchema,
    additionalResponses: {
      "400": {
        description:
          "Missing or invalid name, or sort_position ceiling reached",
      },
    },
  },
  {
    operationId: "groups_update",
    endpoint: "groups/:groupId",
    method: "PATCH",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleUpdateGroup,
    summary: "Update group",
    description: "Update a conversation group's name, icon, or sort position.",
    tags: ["groups"],
    requestBody: z.object({
      name: z.string().optional(),
      icon: z
        .string()
        .nullable()
        .optional()
        .describe("Client-chosen icon name; null clears it"),
      sortPosition: z.number().optional(),
    }),
    responseBody: groupSchema,
    additionalResponses: {
      "403": {
        description: "System group sort position cannot be changed",
      },
      "404": {
        description: "Group not found",
      },
    },
  },
  {
    operationId: "groups_delete",
    endpoint: "groups/:groupId",
    method: "DELETE",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleDeleteGroup,
    responseStatus: "204",
    summary: "Delete group",
    description: "Delete a custom conversation group.",
    tags: ["groups"],
    additionalResponses: {
      "403": {
        description: "System groups cannot be deleted",
      },
      "404": {
        description: "Group not found",
      },
    },
  },
  {
    operationId: "groups_reorder",
    endpoint: "groups/reorder",
    method: "POST",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleReorderGroups,
    summary: "Reorder groups",
    description: "Batch-update sort positions for conversation groups.",
    tags: ["groups"],
    requestBody: reorderGroupsRequestSchema,
    responseBody: z.object({ ok: z.boolean() }),
    additionalResponses: {
      "403": {
        description: "Cannot reorder system groups",
      },
    },
  },
  {
    operationId: "setConversationGroup",
    endpoint: "conversations/:id/group",
    method: "PUT",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleSetConversationGroup,
    summary: "File a conversation into a group",
    description:
      "Resolve a group by id or case-insensitive name and move the " +
      "conversation into it. Moving into system:pinned pins the " +
      "conversation; system:scheduled and system:background demote it out " +
      "of the Recents listing.",
    tags: ["groups"],
    pathParams: [{ name: "id", type: "uuid" }],
    requestBody: z.object({
      group: z.string().describe("Group name (case-insensitive) or id"),
    }),
    responseBody: z.object({
      ok: z.boolean(),
      conversationId: z.string(),
      groupId: z.string(),
      groupName: z.string(),
      alreadyInGroup: z.boolean(),
      pinned: z.boolean(),
      demoted: z.boolean(),
      surfacedConversation: z
        .boolean()
        .describe(
          "The move surfaced a non-standard (hidden) conversation into the sidebar",
        ),
    }),
    additionalResponses: {
      "400": { description: "Unknown or ambiguous group reference" },
      "404": { description: "Conversation not found" },
    },
  },
];
