import { useCallback } from "react";

import { toast } from "@mycadet/design-library";

import { useWorkflowStore } from "@/domains/chat/workflow-store";
import { useTranslation } from "@/i18n";

/** Resumes an interrupted workflow run, saying why when it cannot be resumed. */
export function useResumeWorkflow(): (runId: string) => Promise<void> {
  const { t } = useTranslation("chat");
  return useCallback(
    async (runId: string) => {
      const outcome = await useWorkflowStore.getState().resumeRun(runId);
      if (outcome === "needs_approval") {
        toast.info(t("workflowDetailPanel.resumeNeedsApproval"));
      } else if (outcome === "failed") {
        toast.error(t("workflowDetailPanel.resumeFailed"));
      }
    },
    [t],
  );
}
