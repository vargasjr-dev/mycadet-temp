import { useEffect, useLayoutEffect } from "react";

import {
  useSubagentStore,
  type SubagentEntry,
} from "@/domains/chat/subagent-store";
import { canAddressSubagentDetail } from "@/domains/chat/store-helpers/subagent-detail-addressability";
import { useWorkflowStore } from "@/domains/chat/workflow-store";
import { isActiveStatus } from "@/utils/subagent-status";

/**
 * An entry with an empty timeline that the daemon can be asked about, and
 * that can't afford to wait for the user to open its panel:
 *
 * - **Active**: its card is on screen showing live progress, so the timeline
 *   has to be there before the next event extends it.
 * - **`hydrationPending`**: it is dropping live events until the backfill
 *   lands, so nothing else would ever un-stick it.
 *
 * A settled entry is deliberately excluded. Reconcile materializes every
 * subagent the conversation ever ran, and a GET per terminal row turns a busy
 * chat's load into a request burst for timelines nobody has asked to see; the
 * detail panel fetches those on open (`onRequestDetail`).
 */
function needsDetailFetch(entry: SubagentEntry): boolean {
  return (
    entry.events.length === 0 &&
    canAddressSubagentDetail(entry) &&
    (isActiveStatus(entry.status) || Boolean(entry.hydrationPending))
  );
}

export function useConversationChangeEffects(
  assistantId: string | null,
  activeConversationId: string | null,
): void {
  useLayoutEffect(() => {
    useSubagentStore.getState().reset();
    useWorkflowStore.getState().reset();
  }, [activeConversationId]);

  // Stable signal: changes only when the set of subagent IDs that need a
  // detail fetch changes (an entry becomes eligible, or an entry receives
  // events). Immune to loadDetail calls that update status/objective without
  // changing events, preventing retrigger loops.
  const unfetchedSubagentKey = useSubagentStore((s) => {
    const ids: string[] = [];
    for (const entry of Object.values(s.byId)) {
      if (needsDetailFetch(entry)) {
        ids.push(entry.subagentId);
      }
    }
    return ids.sort().join(",");
  });

  // Auto-fetch details for subagents reconstructed from history
  useEffect(() => {
    if (!assistantId || !unfetchedSubagentKey) {
      return;
    }
    for (const entry of Object.values(useSubagentStore.getState().byId)) {
      if (needsDetailFetch(entry)) {
        void useSubagentStore
          .getState()
          .fetchDetailIfNeeded(assistantId, entry.subagentId);
      }
    }
  }, [assistantId, unfetchedSubagentKey]);
}
