import { AlertCircle, AlertTriangle, CheckCircle2 } from "lucide-react";

import { ThreeDotIndicator } from "@/domains/chat/components/tool-progress-card/three-dot-indicator";
import type { ToolProgressCardState } from "@/domains/chat/components/tool-progress-card/tool-progress-card-shell";

export const INLINE_CARD_STATUS_TESTID = "inline-card-status-indicator";

export function InlineCardStatusIcon({
  state,
}: {
  state: ToolProgressCardState;
}) {
  switch (state) {
    case "loading":
      return (
        <ThreeDotIndicator
          data-testid={INLINE_CARD_STATUS_TESTID}
          className="shrink-0"
        />
      );
    case "complete":
      return (
        <CheckCircle2
          data-testid={INLINE_CARD_STATUS_TESTID}
          aria-hidden="true"
          data-state="complete"
          className="h-[14px] w-[14px] shrink-0 text-[var(--system-positive-strong)]"
        />
      );
    case "warning":
      return (
        <AlertTriangle
          data-testid={INLINE_CARD_STATUS_TESTID}
          aria-hidden="true"
          data-state="warning"
          className="h-[14px] w-[14px] shrink-0 text-[var(--system-mid-strong)]"
        />
      );
    case "denied":
    case "error":
    default:
      return (
        <AlertCircle
          data-testid={INLINE_CARD_STATUS_TESTID}
          aria-hidden="true"
          data-state={state}
          className="h-[14px] w-[14px] shrink-0 text-[var(--system-negative-strong)]"
        />
      );
  }
}
