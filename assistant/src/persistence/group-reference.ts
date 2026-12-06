import { publishConversationListAndMetadataChanged } from "../runtime/sync/resource-sync-events.js";
import {
  batchSetConversationPlacement,
  getConversation,
  getDisplayMetaForConversations,
} from "./conversation-crud.js";
import { type ConversationGroupRow, listGroups } from "./group-crud.js";

/**
 * Resolve a group reference (id or name) against the current group list.
 * Name matching is case-insensitive on the trimmed input; an id match always
 * wins. Returns an error string when the reference is missing or ambiguous.
 */
export function resolveGroupReference(
  reference: string,
): { group: ConversationGroupRow } | { error: string } {
  const groups = listGroups();
  const trimmed = reference.trim();

  const byId = groups.find((g) => g.id === trimmed);
  if (byId) {
    return { group: byId };
  }

  const lowered = trimmed.toLowerCase();
  const byName = groups.filter((g) => g.name.trim().toLowerCase() === lowered);
  if (byName.length === 1) {
    return { group: byName[0] };
  }
  if (byName.length > 1) {
    return {
      error:
        `Group name "${trimmed}" is ambiguous. Matching groups:\n` +
        byName.map((g) => `- ${g.name} (id: ${g.id})`).join("\n") +
        "\nRetry with the group id.",
    };
  }

  return {
    error:
      `No group named "${trimmed}". Available groups:\n` +
      formatGroupList(groups) +
      "\nCreate the group first (assistant conversations groups create).",
  };
}

export function formatGroupList(groups: ConversationGroupRow[]): string {
  return groups
    .map(
      (g) =>
        `- ${g.name} (id: ${g.id})${g.isSystemGroup ? " [system group]" : ""}`,
    )
    .join("\n");
}

export type FileConversationResult =
  | {
      ok: true;
      conversationId: string;
      groupId: string;
      groupName: string;
      alreadyInGroup: boolean;
      pinned: boolean;
      demoted: boolean;
      surfacedConversation: boolean;
    }
  | { ok: false; status: 400 | 404; message: string };

/**
 * File a conversation into a group, resolving the group by id or
 * case-insensitive name. Shared by the setConversationGroup route and the
 * `assistant conversations groups move` CLI. Publishing rides the sync
 * event bus, which hands off to the daemon when the caller is outside the
 * daemon process (the CLI case).
 */
export function fileConversationIntoGroup(
  conversationId: string,
  groupRef: string,
): FileConversationResult {
  if (!groupRef.trim()) {
    return {
      ok: false,
      status: 400,
      message: "Missing group reference (a group name or id)",
    };
  }
  const resolved = resolveGroupReference(groupRef);
  if ("error" in resolved) {
    return { ok: false, status: 400, message: resolved.error };
  }
  const group = resolved.group;
  const conversation = getConversation(conversationId);
  if (!conversation) {
    return {
      ok: false,
      status: 404,
      message: `No conversation found with id ${conversationId}`,
    };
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
