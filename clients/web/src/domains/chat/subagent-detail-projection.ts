import { useRef } from "react";

import { applyDetailEvent } from "@/domains/chat/hooks/use-subagent-card-data";
import { classifyEventsDiff } from "@/domains/chat/subagent-projection-diff";
import type { SubagentTimelineEvent } from "@/domains/chat/subagent-store";
import type { ToolDetailPayload } from "@/stores/viewer-store";

/** Per-payload metadata tracked in parallel with `payloads` (indexed by position). */
type DetailMeta = { startTs: number; running: boolean };

/** The per-event reducer signature shared by the full and incremental paths. */
type DetailReducer = (
  payloads: ToolDetailPayload[],
  meta: DetailMeta[],
  event: SubagentTimelineEvent,
) => void;

/** Build the keyed `Map` from the payload array exactly as `buildSubagentStepDetails` does. */
function payloadsToMap(
  payloads: ToolDetailPayload[],
): Map<string, ToolDetailPayload> {
  return new Map(payloads.map((payload) => [payload.toolCallId, payload]));
}

export function createIncrementalDetailProjection(
  reducer: DetailReducer = applyDetailEvent,
) {
  let prevEvents: SubagentTimelineEvent[] | null = null;
  let payloads: ToolDetailPayload[] = [];
  let meta: DetailMeta[] = [];
  let map: Map<string, ToolDetailPayload> = new Map();

  function fullBuild(
    events: SubagentTimelineEvent[],
  ): Map<string, ToolDetailPayload> {
    // Re-run the reducer ourselves (rather than calling `buildSubagentStepDetails`)
    // so the cached `payloads`/`meta` stay in sync for the next incremental diff.
    const builtPayloads: ToolDetailPayload[] = [];
    const builtMeta: DetailMeta[] = [];
    for (const event of events) {
      reducer(builtPayloads, builtMeta, event);
    }

    prevEvents = events;
    payloads = builtPayloads;
    meta = builtMeta;
    map = payloadsToMap(payloads);
    return map;
  }

  function project(
    events: SubagentTimelineEvent[],
  ): Map<string, ToolDetailPayload> {
    const diff = classifyEventsDiff(prevEvents, events);

    switch (diff.kind) {
      case "identity":
        return map;

      // First call / empty cache.
      case "first":
        return fullBuild(events);

      // Append: same prefix, one-or-more new events at the tail. Replay only
      // the appended events through the reducer.
      case "append": {
        const len = events.length;
        const payloadsClone = payloads.slice();
        const metaClone = meta.slice();
        for (let i = diff.from; i < len; i++) {
          reducer(payloadsClone, metaClone, events[i]!);
        }
        prevEvents = events;
        payloads = payloadsClone;
        meta = metaClone;
        map = payloadsToMap(payloads);
        return map;
      }

      // Mutate-last: text-delta coalescing. Re-apply only the grown tail.
      case "mutate-last": {
        const len = events.length;
        const payloadsClone = payloads.slice();
        const metaClone = meta.slice();

        const tail = payloadsClone[payloadsClone.length - 1];
        if (
          tail &&
          tail.kind === "thinking" &&
          tail.toolCallId === events[len - 1]!.id
        ) {
          payloadsClone.pop();
          metaClone.pop();
        }

        reducer(payloadsClone, metaClone, events[len - 1]!);

        prevEvents = events;
        payloads = payloadsClone;
        meta = metaClone;
        map = payloadsToMap(payloads);
        return map;
      }

      case "fallback":
        return fullBuild(events);
    }
  }

  return { project };
}

export function useSubagentStepDetails(
  events: SubagentTimelineEvent[],
): Map<string, ToolDetailPayload> {
  const projectorRef = useRef<ReturnType<
    typeof createIncrementalDetailProjection
  > | null>(null);

  /* eslint-disable react-hooks/refs -- per-instance projection cache (see above) */
  if (projectorRef.current == null) {
    projectorRef.current = createIncrementalDetailProjection();
  }
  return projectorRef.current.project(events);
  /* eslint-enable react-hooks/refs */
}
