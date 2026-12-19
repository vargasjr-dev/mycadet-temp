import { useRef } from "react";

import {
  applyTimelineEvent,
  computeSubagentSteps,
  type ToolMeta,
} from "@/domains/chat/hooks/use-subagent-card-data";
import type { ToolCallCardStep } from "@/domains/chat/utils/tool-call-card-utils";
import { classifyEventsDiff } from "@/domains/chat/subagent-projection-diff";
import type { SubagentTimelineEvent } from "@/domains/chat/subagent-store";

export interface ProjectedSteps {
  steps: ToolCallCardStep[];
  toolMeta: Array<ToolMeta | undefined>;
}

function stepsEqual(a: ToolCallCardStep, b: ToolCallCardStep): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The per-event reducer signature shared by the full and incremental paths. */
type TimelineReducer = (
  steps: ToolCallCardStep[],
  toolMeta: Array<ToolMeta | undefined>,
  event: SubagentTimelineEvent,
) => void;

export function createIncrementalStepProjection(
  reducer: TimelineReducer = applyTimelineEvent,
) {
  let prevEvents: SubagentTimelineEvent[] | null = null;
  let steps: ToolCallCardStep[] = [];
  let toolMeta: Array<ToolMeta | undefined> = [];

  function fullBuild(events: SubagentTimelineEvent[]): ProjectedSteps {
    const built = computeSubagentSteps(events);
    prevEvents = events;
    steps = built.steps;
    toolMeta = built.toolMeta;
    return { steps, toolMeta };
  }

  function project(events: SubagentTimelineEvent[]): ProjectedSteps {
    const diff = classifyEventsDiff(prevEvents, events);

    switch (diff.kind) {
      case "identity":
        return { steps, toolMeta };

      // First call / empty cache.
      case "first":
        return fullBuild(events);

      // Append: same prefix, one-or-more new events at the tail. Replay only
      // the appended events through the reducer.
      case "append": {
        const len = events.length;
        const stepsClone = steps.slice();
        const toolMetaClone = toolMeta.slice();
        for (let i = diff.from; i < len; i++) {
          reducer(stepsClone, toolMetaClone, events[i]!);
        }
        prevEvents = events;
        steps = stepsClone;
        toolMeta = toolMetaClone;
        return { steps, toolMeta };
      }

      // Mutate-last: text-delta coalescing. Re-derive only the grown tail.
      case "mutate-last": {
        const len = events.length;
        const stepsClone = steps.slice();
        const toolMetaClone = toolMeta.slice();

        // A text event contributes 0 or 1 trailing thinking step and never
        // mutates earlier steps, so popping the keyed tail (if present) and
        // re-deriving from the grown content reproduces the full rebuild exactly.
        const tail = stepsClone[stepsClone.length - 1];
        let poppedStep: ToolCallCardStep | undefined;
        if (
          tail &&
          tail.kind === "thinking" &&
          tail.detailKey === events[len - 1]!.id
        ) {
          poppedStep = tail;
          stepsClone.pop();
          toolMetaClone.pop();
        }

        reducer(stepsClone, toolMetaClone, events[len - 1]!);

        prevEvents = events;
        const newTail = stepsClone[stepsClone.length - 1];
        if (poppedStep && newTail && stepsEqual(poppedStep, newTail)) {
          return { steps, toolMeta };
        }
        steps = stepsClone;
        toolMeta = toolMetaClone;
        return { steps, toolMeta };
      }

      case "fallback":
        return fullBuild(events);
    }
  }

  return { project };
}

export function useSubagentSteps(
  events: SubagentTimelineEvent[],
): ProjectedSteps {
  const projectorRef = useRef<ReturnType<
    typeof createIncrementalStepProjection
  > | null>(null);
  const lastRef = useRef<ProjectedSteps | null>(null);

  /* eslint-disable react-hooks/refs -- per-instance projection cache (see above) */
  if (projectorRef.current == null) {
    projectorRef.current = createIncrementalStepProjection();
  }
  const next = projectorRef.current.project(events);
  const last = lastRef.current;
  // Stabilize the wrapper object's identity when both arrays are unchanged so
  // callers comparing the `{ steps, toolMeta }` object (not just the arrays)
  // also bail.
  if (
    last != null &&
    last.steps === next.steps &&
    last.toolMeta === next.toolMeta
  ) {
    return last;
  }
  lastRef.current = next;
  return next;
  /* eslint-enable react-hooks/refs */
}
