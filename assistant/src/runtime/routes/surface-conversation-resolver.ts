/**
 * Shared helper for resolving the conversation that owns a surface.
 *
 * Used by both `surface-action-routes` (POST /v1/surface-actions) and
 * `surface-content-routes` (GET /v1/surfaces/:surfaceId) so the
 * in-memory-miss → DB-scan → rehydrate flow stays in one place.
 *
 * Why this exists: surfaces live on the in-memory `Conversation` object
 * (`surfaceState` is rebuilt from `ui_surface` blocks in message
 * history by `restoreSurfaceStateFromHistory()` whenever a Conversation
 * is constructed). A bare `findConversation` lookup 404s after daemon
 * restart or LRU eviction even though the surface data is still in the
 * SQLite `messages` table. The DB scan below uses the surfaceId itself
 * as the existence check so `getOrCreateConversation` can't be tricked
 * into materializing a phantom conversation for any caller-supplied id.
 */
import { coerceSurfaceDataRecord } from "../../api/surfaces.js";
import type { Conversation } from "../../daemon/conversation.js";
import {
  findConversation,
  findConversationBySurfaceId,
} from "../../daemon/conversation-registry.js";
import { getOrCreateConversation } from "../../daemon/conversation-store.js";
import {
  parseStoredActions,
  type StoredSurfaceAction,
} from "../../daemon/conversation-surface-state.js";
import { isRowVisibleToUntrustedActor } from "../../daemon/message-provenance.js";
import { rawAll, rawGet } from "../../persistence/raw-query.js";
import { isObjectRecord } from "../../util/object.js";

/**
 * Resolve the {@link Conversation} that owns the given surface.
 *
 * Lookup order:
 * 1. In-memory map keyed by `conversationId` (or by `surfaceId` when no
 *    id is supplied).
 * 2. SQLite `messages` table — find the conversation whose history
 *    contains a `ui_surface` block with this `surfaceId`. The result is
 *    validated against the caller's `conversationId` (when supplied) so
 *    a mismatched pair returns `undefined` rather than silently
 *    re-routing to a different conversation.
 * 3. `getOrCreateConversation` rehydrates the row, which triggers
 *    `restoreSurfaceStateFromHistory()` and repopulates `surfaceState`.
 *
 * Returns `undefined` when neither lookup nor DB scan turns up a
 * matching conversation. Callers are expected to translate that into
 * the route-appropriate 404.
 */
export async function resolveSurfaceConversation(
  conversationId: string | null | undefined,
  surfaceId: string,
): Promise<Conversation | undefined> {
  const found = conversationId
    ? findConversation(conversationId)
    : findConversationBySurfaceId(surfaceId);
  if (found) {
    return found;
  }

  // Escape LIKE wildcards so a `surfaceId` like "%" or "_" can't match
  // unrelated rows.
  const escaped = surfaceId.replace(/[\\%_]/g, "\\$&");
  const row = rawGet<{ conversation_id: string }>(
    "surfaceResolver:resolveConversation",
    // Unfinalized rows cannot match: their content is a { ref } pointer,
    // never inline surface JSON, so the LIKE probes below see finalized
    // content only by shape. No completeness predicate needed.
    `SELECT conversation_id FROM messages
     WHERE content LIKE ? ESCAPE '\\'
     ORDER BY created_at DESC
     LIMIT 1`,
    `%"surfaceId":"${escaped}"%`,
  );
  if (!row) {
    return undefined;
  }
  if (conversationId && conversationId !== row.conversation_id) {
    return undefined;
  }
  return await getOrCreateConversation(row.conversation_id);
}

/**
 * A `ui_surface` block extracted from persisted history for a read-only
 * content response. `surfaceType` and `data` are preserved VERBATIM — this
 * endpoint serves what was persisted so the client renders it, and the
 * client applies the canonical per-type schema itself. It deliberately does
 * NOT reuse the live `SurfaceStateEntry` restore (`restoreSurfaceStateEntry`),
 * whose canonical parse strips keys the daemon does not model and coerces
 * types it does not know (e.g. `skill_card`, `call_summary`) — which would
 * drop renderable content on the way to the client.
 */
export interface PersistedSurfaceState {
  surfaceType: string;
  data: Record<string, unknown>;
  title?: string;
  actions?: StoredSurfaceAction[];
}

/**
 * Find the `ui_surface` block for `surfaceId` in the conversation's
 * PERSISTED message history and map it to the `surfaceState` entry shape.
 *
 * Why this exists: `surfaceState` is only rebuilt from history when a
 * Conversation is constructed (`restoreSurfaceStateFromHistory`). A surface
 * appended out-of-band — `addMessage` against an already-loaded
 * conversation, as the memory retrospective's skill card does — lands in
 * the messages table without ever touching the live object's map, so an
 * in-memory registry hit resolves a conversation whose `surfaceState`
 * predates the insert and the content lookup 404s. (An evicted
 * conversation works: rehydration rescans history.)
 *
 * The newest matching message wins, mirroring
 * `restoreSurfaceStateFromHistory`'s forward scan where a later write to
 * the same `surfaceId` overwrites an earlier one. The LIKE pre-filter is an
 * index-friendly candidate probe only — the parsed block is what confirms
 * the exact `surfaceId` (a message merely quoting the id in text parses to
 * no matching block and the scan moves on).
 *
 * `liveHistoryStartRow` preserves the compaction boundary: the live history
 * is `getMessages(...).slice(contextCompactedMessageCount)` (`loadFromDb`),
 * and `restoreSurfaceStateFromHistory` deliberately never sees the
 * compacted-away prefix — stale surface ids are not globally unique, so
 * resurrecting one here would let later surface-action routing operate on
 * state the compaction dropped. The scan skips that same prefix (rows are
 * numbered in the store's `created_at ASC` order).
 *
 * `requesterCanAccessMemory` preserves actor provenance for the CALLER:
 * untrusted-actor views are built from `filterMessagesForUntrustedActor(...)`
 * (`loadFromDb`), so guardian-authored and provenance-less rows are
 * deliberately hidden from non-guardian actors. The scan applies the
 * identical per-row predicate before parsing or serving — otherwise a
 * non-guardian requester naming a hidden surface id would be handed the
 * payload the trust filter dropped. This is the trust of the REQUESTER
 * (resolved from the verified actor principal), not of whatever view the
 * cached conversation happens to be loaded under.
 */
/**
 * Parse a newest-first batch of candidate rows and return the newest
 * `ui_surface` block matching `surfaceId`, or undefined when every row in
 * the batch is a non-match (rows that merely quote the id, malformed JSON,
 * hidden rows) and the caller must page deeper.
 */
function mapPersistedSurfaceRows(
  rows: Array<{ content: string; metadata: string | null }>,
  surfaceId: string,
  requesterCanAccessMemory: boolean,
): PersistedSurfaceState | undefined {
  for (const row of rows) {
    if (
      !requesterCanAccessMemory &&
      !isRowVisibleToUntrustedActor(row.metadata)
    ) {
      continue;
    }
    let blocks: unknown;
    try {
      blocks = JSON.parse(row.content);
    } catch {
      continue;
    }
    if (!Array.isArray(blocks)) {
      continue;
    }
    for (const b of blocks) {
      if (
        !isObjectRecord(b) ||
        b.type !== "ui_surface" ||
        b.surfaceId !== surfaceId
      ) {
        continue;
      }
      // Serve verbatim: preserve the persisted `surfaceType` string and
      // `data` object as-is (the client parses them), applying only the same
      // light shared parsing for `actions` that the live restore uses.
      return {
        surfaceType:
          typeof b.surfaceType === "string" ? b.surfaceType : "dynamic_page",
        data: coerceSurfaceDataRecord(b.data),
        title: typeof b.title === "string" ? b.title : undefined,
        actions: parseStoredActions(b.actions),
      };
    }
  }
  return undefined;
}

export function findPersistedSurfaceState(
  conversationId: string,
  surfaceId: string,
  opts: {
    liveHistoryStartRow: number;
    requesterCanAccessMemory: boolean;
  },
): PersistedSurfaceState | undefined {
  // Escape LIKE wildcards so a `surfaceId` like "%" or "_" can't match
  // unrelated rows.
  const escaped = surfaceId.replace(/[\\%_]/g, "\\$&");
  // No fixed row cap: rows that merely QUOTE the surfaceId (tool results,
  // log echoes) are skipped by the parse-confirm loop below, and a cap
  // would let enough of them starve out the real block entirely. The
  // second LIKE clause keeps the candidate set to rows that can plausibly
  // hold a ui_surface block at all, so the unbounded scan stays tiny.
  //
  // The compaction boundary is a row COUNT, but the boundary seek below
  // translates it to a created_at value so the scan rides the
  // (conversation_id, created_at) index instead of materializing every row
  // of the conversation in a window function — on a six-figure-message
  // conversation the window shape cost seconds per surface fetch. A NULL
  // boundary (boundary at/past the end) propagates into the comparison and
  // matches nothing, matching the window shape's "everything skipped"
  // behavior. Rows sharing the boundary row's created_at are excluded here
  // where the window shape kept them, an accepted tie-order ambiguity at a
  // years-old timestamp.
  //
  // Candidates stream newest-first in bounded pages so a block in a recent
  // message resolves without walking the conversation, while a block buried
  // under newer quoting rows still resolves — the loop pages until the
  // candidate set is exhausted, preserving the unbounded-scan contract.
  const boundaryOffset = Math.max(0, Math.floor(opts.liveHistoryStartRow)) - 1;
  const boundaryClause =
    boundaryOffset >= 0
      ? `AND created_at > (
           SELECT created_at FROM messages
           WHERE conversation_id = ?
           ORDER BY created_at ASC, id ASC
           LIMIT 1 OFFSET ?
         )`
      : "";
  const boundaryParams =
    boundaryOffset >= 0 ? [conversationId, boundaryOffset] : [];
  const CANDIDATE_PAGE = 50;
  for (let offset = 0; ; offset += CANDIDATE_PAGE) {
    const rows = rawAll<{ content: string; metadata: string | null }>(
      "surfaceResolver:findPersistedSurface",
      `SELECT content, metadata
       FROM messages
       WHERE conversation_id = ?
         ${boundaryClause}
         AND content LIKE ? ESCAPE '\\'
         AND content LIKE '%"type":"ui_surface"%'
       ORDER BY created_at DESC
       LIMIT ${CANDIDATE_PAGE} OFFSET ${offset}`,
      conversationId,
      ...boundaryParams,
      `%"surfaceId":"${escaped}"%`,
    );
    if (rows.length === 0) {
      return undefined;
    }
    const resolved = mapPersistedSurfaceRows(
      rows,
      surfaceId,
      opts.requesterCanAccessMemory,
    );
    if (resolved) {
      return resolved;
    }
  }
}
