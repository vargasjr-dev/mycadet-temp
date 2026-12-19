import { useAcpRunStore } from "@/domains/chat/acp-run-store";
import { AcpAgentIcon } from "@/domains/chat/components/acp-run-inline-card/acp-agent-icon";
import { useAcpRunCardData } from "@/domains/chat/components/acp-run-inline-card/use-acp-run-card-data";
import { useActiveAcpRunIds } from "@/domains/chat/hooks/use-active-acp-run-ids";
import { MAX_VISIBLE_STACKED_CHIPS } from "@/domains/chat/process-registry/constants";
import type {
  BackgroundProcessDescriptor,
  CardSummary,
} from "@/domains/chat/process-registry/types";
import { stopAcpRun } from "@/domains/chat/utils/acp-run-actions";
import { captureError } from "@/lib/error-reporting/capture-error";
import { useConversationStore } from "@/stores/conversation-store";
import { useViewerStore } from "@/stores/viewer-store";

function useActiveIds(): string[] {
  const conversationId = useConversationStore.use.activeConversationId();
  return useActiveAcpRunIds(conversationId);
}

/**
 * Project the ACP run's card data into the shared {@link CardSummary} shape.
 * `useAcpRunCardData` already emits the `ToolProgressCardState` (including
 * `warning` for a cancelled-completed run); this only renames its fields.
 */
function useCardSummary(id: string): CardSummary | null {
  const data = useAcpRunCardData(id);
  if (!data) {
    return null;
  }
  return {
    state: data.state,
    title: data.currentStepTitle,
    info: data.currentStepInfo,
    count: data.stepCount,
  };
}

function AcpRunCardLeading({ id }: { id: string }) {
  const agent = useAcpRunStore((s) => s.byId[id]?.agent);
  return <AcpAgentIcon agent={agent} />;
}

/**
 * One stacked brand mark for the overlay pill, keyed off the run's backing
 * agent. Owns its own stacking offset via `:not(:first-child)` since the generic
 * `StackedChipsPill` maps over ids without an index.
 */
function AcpAgentChip({ id }: { id: string }) {
  const agent = useAcpRunStore((s) => s.byId[id]?.agent);
  return (
    <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--surface-base)] [&:not(:first-child)]:-ml-1 [&:not(:first-child)]:ring-2 [&:not(:first-child)]:ring-[var(--surface-lift)]">
      <AcpAgentIcon agent={agent} className="h-3 w-3" />
    </span>
  );
}

export const ACP_RUN_DESCRIPTOR: BackgroundProcessDescriptor = {
  kind: "acp-run",
  useActiveIds,
  useCardSummary,
  renderCardLeading: (id) => <AcpRunCardLeading id={id} />,
  pill: {
    variant: "stacked",
    renderChip: (id) => <AcpAgentChip key={id} id={id} />,
    max: MAX_VISIBLE_STACKED_CHIPS,
  },
  overlayTitle: (n) => `${n} Active Run${n === 1 ? "" : "s"}`,
  pillAriaLabel: () => "Active runs",
  openCardAriaLabel: "Open run",
  stopAriaLabel: "Stop run",
  onOpenDetail: (id) =>
    useViewerStore.getState().openProcessDetail({ kind: "acp-run", id }),
  // `stopAcpRun` can reject (offline / non-OK / no active assistant); report
  // instead of leaving an unhandled rejection.
  onStop: (id) =>
    void stopAcpRun(id).catch((err) => {
      captureError(err, { context: "AcpRunDescriptor.stop" });
    }),
};
