import { useMemo } from "react";

import {
  acpStepsToCarousel,
  useAcpRunSteps,
  type AcpTimelineStep,
} from "@/domains/chat/acp-run-step-projection";
import {
  useAcpRunStore,
  type AcpRunRawEvent,
} from "@/domains/chat/acp-run-store";
import type { AcpRunStatus } from "@/utils/acp-run-status";
import type { ToolProgressCardState } from "@/domains/chat/components/tool-progress-card/tool-progress-card-shell";

/**
 * Stable shared empty buffer for the spawn-race window (no entry yet). A stable
 * reference keeps the projector's identity check happy so the hook doesn't
 * churn while waiting for the spawn event.
 */
const EMPTY_EVENTS: AcpRunRawEvent[] = [];

export interface AcpRunCardData {
  state: ToolProgressCardState;
  currentStepTitle: string;
  currentStepInfo: string;
  /** Pre-formatted tool-step count, e.g. `"2 steps"`. */
  stepCount: string;
  agent: string;
}

/**
 * Translate the run status to a shell-compatible visual state. A `completed`
 * run that was cancelled reads as a `warning` (partial work).
 */
function deriveCardState(
  status: AcpRunStatus,
  stopReason: string | undefined,
): ToolProgressCardState {
  switch (status) {
    case "initializing":
    case "running":
      return "loading";
    case "completed":
      return stopReason === "cancelled" ? "warning" : "complete";
    case "failed":
    case "cancelled":
      return "error";
    default:
      return "loading";
  }
}

function deriveCurrentStepInfo(steps: AcpTimelineStep[]): string {
  const latest = steps[steps.length - 1];
  if (!latest) {
    return "";
  }
  switch (latest.kind) {
    case "tool":
      // The title already drives `currentStepTitle`; repeating it duplicates.
      return "";
    case "message":
    case "thought":
      return latest.content;
    case "plan":
      return "";
  }
}

/**
 * React hook: subscribe to the ACP run store entry for `acpSessionId` and
 * project it into card props. Returns `null` when no entry exists yet (spawn
 * race) so callers can short-circuit rendering.
 */
export function useAcpRunCardData(acpSessionId: string): AcpRunCardData | null {
  const entry = useAcpRunStore((s) => s.byId[acpSessionId]);
  const steps = useAcpRunSteps(entry?.events ?? EMPTY_EVENTS);

  return useMemo(() => {
    if (!entry) {
      return null;
    }

    const carousel = acpStepsToCarousel(steps);
    const latest = carousel[carousel.length - 1];
    const toolStepCount = steps.reduce(
      (n, step) => (step.kind === "tool" ? n + 1 : n),
      0,
    );

    return {
      state: deriveCardState(entry.status, entry.stopReason),
      currentStepTitle: latest?.label ?? "Working",
      currentStepInfo: deriveCurrentStepInfo(steps),
      stepCount: `${toolStepCount} step${toolStepCount === 1 ? "" : "s"}`,
      agent: entry.agent,
    };
  }, [entry, steps]);
}
