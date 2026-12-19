import { messageMatchKeys } from "@/domains/chat/utils/message-identity";
import type { DisplayMessage } from "@/domains/chat/types/types";

/**
 * Merge cached server history with the client-owned in-flight turn into the
 * flat `DisplayMessage[]` the transcript renders. Returns the `history`
 * reference unchanged when there is no live turn, so the steady-state render
 * stays referentially stable.
 */
export function selectTranscriptMessages(
  history: DisplayMessage[],
  live: DisplayMessage[],
): DisplayMessage[] {
  if (live.length === 0) {
    return history;
  }

  const liveByKey = new Map<string, DisplayMessage>();
  for (const row of live) {
    for (const key of messageMatchKeys(row)) {
      if (!liveByKey.has(key)) {
        liveByKey.set(key, row);
      }
    }
  }

  const merged: DisplayMessage[] = [];
  const placed = new Set<DisplayMessage>();

  for (const historyRow of history) {
    let liveRow: DisplayMessage | undefined;
    for (const key of messageMatchKeys(historyRow)) {
      const found = liveByKey.get(key);
      if (found) {
        liveRow = found;
        break;
      }
    }
    if (liveRow) {
      if (!placed.has(liveRow)) {
        merged.push(liveRow);
        placed.add(liveRow);
      }
      continue;
    }
    merged.push(historyRow);
  }

  for (const row of live) {
    if (!placed.has(row)) {
      merged.push(row);
    }
  }

  return merged;
}
