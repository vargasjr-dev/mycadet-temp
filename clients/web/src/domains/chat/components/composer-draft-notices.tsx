import { useEffect } from "react";

import { useTranslation } from "@/i18n";

import { Notice } from "@mycadet/design-library";

import {
  selectUploadedIds,
  selectUploadingCount,
  useComposerStore,
} from "@/domains/chat/composer-store";
import { useConversationStore } from "@/stores/conversation-store";

export function ComposerDraftNotices() {
  const { t } = useTranslation("chat");
  const hasText = useComposerStore((s) => s.input.trim().length > 0);
  const attachments = useComposerStore.use.attachments();
  const attachmentLastError = useComposerStore.use.attachmentLastError();
  const restoredDraftConversationId =
    useComposerStore.use.restoredDraftConversationId();
  const activeConversationId = useConversationStore.use.activeConversationId();

  const uploadingCount = selectUploadingCount(attachments);
  const showUploadBlocked =
    uploadingCount > 0 &&
    (hasText || selectUploadedIds(attachments).length > 0);
  const showRestoredDraft =
    restoredDraftConversationId !== null &&
    restoredDraftConversationId === activeConversationId;

  // Auto-dismiss the restored-draft notice after a few seconds.
  useEffect(() => {
    if (!showRestoredDraft) {
      return;
    }
    const id = window.setTimeout(
      () => useComposerStore.getState().clearRestoredDraftNotice(),
      5000,
    );
    return () => window.clearTimeout(id);
  }, [showRestoredDraft]);

  // Drop a stale restored-draft marker carried over from a previous conversation.
  useEffect(() => {
    if (
      restoredDraftConversationId !== null &&
      restoredDraftConversationId !== activeConversationId
    ) {
      useComposerStore.getState().clearRestoredDraftNotice();
    }
  }, [activeConversationId, restoredDraftConversationId]);

  return (
    <>
      {showUploadBlocked && (
        <div className="mb-2">
          <Notice tone="info">
            {t("composerDraftNotices.waitingUpload", { count: uploadingCount })}
          </Notice>
        </div>
      )}
      {showRestoredDraft && (
        <div className="mb-2">
          <Notice
            tone="info"
            onDismiss={() =>
              useComposerStore.getState().clearRestoredDraftNotice()
            }
          >
            {t("composerDraftNotices.draftRestored")}
          </Notice>
        </div>
      )}
      {attachmentLastError && (
        <div className="mb-2">
          <Notice
            tone="error"
            onDismiss={() =>
              useComposerStore.getState().dismissAttachmentError()
            }
          >
            {attachmentLastError}
          </Notice>
        </div>
      )}
    </>
  );
}
