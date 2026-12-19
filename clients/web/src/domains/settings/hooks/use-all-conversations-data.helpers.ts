/**
 * Pure merge/filter/sort helpers for the "View All Conversations" page,
 * split out from the React data hook so they carry no React, TanStack Query,
 * or generated-client imports and can be unit-tested in isolation.
 */

import type { Conversation } from "@/types/conversation-types";
import { displayConversationTitle } from "@/utils/conversation-title";

/** Three-way filter across the merged conversation list. Default `all`. */
export type ConversationFilter = "all" | "active" | "archived";

/** A conversation paired with its resolved archived state for the row UI. */
export interface AllConversationsRow {
  conversation: Conversation;
  archived: boolean;
}

function isArchived(
  conversation: Conversation,
  fromArchivedList: boolean,
): boolean {
  return fromArchivedList || conversation.archivedAt != null;
}

/** Most-recently-touched first, matching the sidebar's recency ordering. */
function byMostRecent(a: Conversation, b: Conversation): number {
  const aTime = a.lastMessageAt ?? a.createdAt ?? 0;
  const bTime = b.lastMessageAt ?? b.createdAt ?? 0;
  return bTime - aTime;
}

function byMostRecentlyArchived(a: Conversation, b: Conversation): number {
  const aTime = a.archivedAt ?? 0;
  const bTime = b.archivedAt ?? 0;
  return bTime - aTime || byMostRecent(a, b);
}

export function mergeConversations(
  activeLists: Conversation[][],
  archived: Conversation[],
): AllConversationsRow[] {
  const byId = new Map<string, AllConversationsRow>();

  for (const list of activeLists) {
    for (const conversation of list) {
      // A conversation can appear in more than one active list (e.g. a
      // scheduled job that also shows in the backlog); keep the first and
      // let the archived pass below override the flag if needed.
      if (!byId.has(conversation.conversationId)) {
        byId.set(conversation.conversationId, {
          conversation,
          archived: isArchived(conversation, false),
        });
      }
    }
  }

  for (const conversation of archived) {
    // The archived list is authoritative for the archived flag, so it
    // overwrites any active-list entry for the same conversation.
    byId.set(conversation.conversationId, {
      conversation,
      archived: isArchived(conversation, true),
    });
  }

  return [...byId.values()].sort((a, b) =>
    byMostRecent(a.conversation, b.conversation),
  );
}

export function bucketSources(filter: ConversationFilter): {
  needsActive: boolean;
  needsArchived: boolean;
} {
  return {
    needsActive: filter !== "archived",
    needsArchived: filter !== "active",
  };
}

/**
 * Whether the selected bucket is still waiting on a source it renders from.
 *
 * A bucket blocks only on its own source: making the archived view wait on the
 * active lists reads as hung once those drain a large backlog, even though the
 * archived rows are ready.
 */
export function isBucketLoading(
  filter: ConversationFilter,
  {
    activeLoading,
    archivedLoading,
  }: { activeLoading: boolean; archivedLoading: boolean },
): boolean {
  if (filter === "active") {
    return activeLoading;
  }
  if (filter === "archived") {
    return archivedLoading;
  }
  return activeLoading || archivedLoading;
}

export function isFatalError(
  filter: ConversationFilter,
  {
    activeError,
    archivedError,
  }: { activeError: boolean; archivedError: boolean },
): boolean {
  if (filter === "active") {
    return activeError;
  }
  if (filter === "archived") {
    return archivedError;
  }
  return activeError || archivedError;
}

/**
 * Apply the All/Active/Archived filter to the merged rows.
 *
 * `archived` re-sorts by archive time rather than inheriting the merge's
 * recency order; the other buckets keep it.
 */
export function filterByState(
  rows: AllConversationsRow[],
  filter: ConversationFilter,
): AllConversationsRow[] {
  if (filter === "active") {
    return rows.filter((row) => !row.archived);
  }
  if (filter === "archived") {
    return rows
      .filter((row) => row.archived)
      .sort((a, b) => byMostRecentlyArchived(a.conversation, b.conversation));
  }
  return rows;
}

/**
 * Case-insensitive title match against the visible label and the persisted
 * title. Empty titles render through {@link displayConversationTitle}, so
 * a query must hit that localized copy as well as the stored title.
 */
export function filterBySearch(
  rows: AllConversationsRow[],
  searchText: string,
  displayTitle: (title: string | null | undefined) => string = (title) =>
    displayConversationTitle(title),
): AllConversationsRow[] {
  const query = searchText.trim().toLowerCase();
  if (!query) {
    return rows;
  }
  return rows.filter((row) => {
    const persisted = (row.conversation.title ?? "").toLowerCase();
    const visible = displayTitle(row.conversation.title).toLowerCase();
    return persisted.includes(query) || visible.includes(query);
  });
}
