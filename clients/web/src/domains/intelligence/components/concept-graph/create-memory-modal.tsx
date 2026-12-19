import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";

import { createMemory } from "@/domains/intelligence/memory-graph/create-memory";
import { memoryGraphOptions } from "@/domains/intelligence/memory-graph/get-memory-graph";
import { memoryStatsOptions } from "@/domains/intelligence/memory-graph/get-memory-stats";
import { useTranslation } from "@/i18n";
import { Button, Modal, toast, Typography } from "@mycadet/design-library";
import { Textarea } from "@mycadet/design-library/components/input";

export interface CreateMemoryModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  assistantId: string;
  onCreated?: (pendingNodeId: string | undefined) => void;
}

export function CreateMemoryModal({
  open,
  onOpenChange,
  assistantId,
  onCreated,
}: CreateMemoryModalProps) {
  const { t } = useTranslation("intelligence");
  const queryClient = useQueryClient();
  const [content, setContent] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  const handleCreate = useCallback(async () => {
    const trimmed = content.trim();
    if (!trimmed) {
      return;
    }

    setIsSaving(true);
    try {
      const result = await createMemory(assistantId, trimmed);
      if (!result.success) {
        toast.error(result.message || t("createMemoryModal.saveError"));
        return;
      }
      // When the daemon returns the pending node id the map flies to it, so
      // the toast just confirms; otherwise it sets the "look for it" tone.
      toast.success(
        result.pendingNodeId
          ? t("createMemoryModal.savedFoundToast")
          : t("createMemoryModal.savedPendingToast"),
      );
      setContent("");
      onOpenChange(false);
      // Hand the id to the page before the refetch: the graph view parks the
      // fly-to request until a layout containing the node lands.
      onCreated?.(result.pendingNodeId);
      // Invalidate the graph so the refetch shows the fact as a pending node
      // immediately (it becomes a concept node once consolidation files it),
      // and the stats query so the identity Memory card's count refreshes too
      // (a separate query with a 5-min staleTime that wouldn't otherwise refire).
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: memoryGraphOptions(assistantId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: memoryStatsOptions(assistantId).queryKey,
        }),
      ]);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : t("createMemoryModal.createError");
      toast.error(message);
    } finally {
      setIsSaving(false);
    }
  }, [assistantId, content, onOpenChange, onCreated, queryClient, t]);

  return (
    <Modal.Root open={open} onOpenChange={onOpenChange}>
      <Modal.Content size="sm">
        <Modal.Header>
          <Modal.Title>{t("createMemoryModal.title")}</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          <div className="flex flex-col gap-4">
            <Textarea
              label={t("createMemoryModal.contentLabel")}
              placeholder={t("createMemoryModal.contentPlaceholder")}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              disabled={isSaving}
              rows={3}
              fullWidth
            />
            <Typography
              as="p"
              variant="body-medium-lighter"
              className="text-(--content-secondary)"
            >
              {t("createMemoryModal.helperText")}
            </Typography>
          </div>
        </Modal.Body>
        <Modal.Footer>
          <Modal.Close asChild>
            <Button variant="outlined" disabled={isSaving}>
              {t("createMemoryModal.cancel")}
            </Button>
          </Modal.Close>
          <Button
            variant="primary"
            onClick={handleCreate}
            disabled={isSaving || !content.trim()}
            loading={isSaving}
          >
            {isSaving
              ? t("createMemoryModal.creating")
              : t("createMemoryModal.create")}
          </Button>
        </Modal.Footer>
      </Modal.Content>
    </Modal.Root>
  );
}
