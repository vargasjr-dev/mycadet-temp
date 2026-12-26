/**
 * Saved versions of one document, beside the editor where the comments go.
 *
 * Each version is the document as it stood just before an edit replaced it,
 * so a row names who made that edit. Picking a row shows what has changed
 * since, and restoring writes the version back as a new edit. The state it
 * replaces is saved first, which is why a restore needs no confirmation.
 *
 * The server keeps the newest versions only, and a user's own typing is
 * saved at most every few minutes, so the list is never called complete.
 */

import { Button, Typography } from "@mycadet/design-library";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, History, Loader2, X } from "lucide-react";
import { useState } from "react";

import { useTranslation } from "@/i18n";
import { formatFullLocalDate, formatRelativeDate } from "@/utils/format-date";

import {
  documentRevisionContentQueryOptions,
  documentRevisionsQueryOptions,
  type DocumentRevision,
} from "../hooks/use-document-revisions";
import { FileDiffView } from "./file-diff-view";

export interface DocumentHistoryPanelProps {
  assistantId: string;
  surfaceId: string;
  /** The body on screen now, which a version is compared against. */
  currentContent: string;
  /** Editing is held, e.g. while a message about the document is being sent. */
  restoreDisabled: boolean;
  onClose: () => void;
  /** Resolves once the version is back in the editor; rejects on failure. */
  onRestore: (revision: DocumentRevision) => Promise<void>;
}

function isoDate(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

export function DocumentHistoryPanel({
  assistantId,
  surfaceId,
  currentContent,
  restoreDisabled,
  onClose,
  onRestore,
}: DocumentHistoryPanelProps) {
  const { t } = useTranslation("chat");
  const [selected, setSelected] = useState<DocumentRevision | null>(null);
  const revisions = useQuery(
    documentRevisionsQueryOptions(assistantId, surfaceId),
  );

  return (
    <div className="flex h-full w-96 max-w-full flex-col border-l border-[var(--border-base)] bg-[var(--surface-overlay)]">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-base)] px-4 py-3">
        {selected ? (
          <Button
            variant="ghost"
            size="compact"
            iconOnly={<ArrowLeft />}
            aria-label={t("documentHistoryPanel.backAria")}
            onClick={() => setSelected(null)}
          />
        ) : (
          <History size={16} style={{ color: "var(--content-secondary)" }} />
        )}
        <Typography
          variant="title-small"
          className="flex-1 truncate pb-0.5 text-[var(--content-emphasised)]"
        >
          {selected
            ? formatRelativeDate(isoDate(selected.createdAt))
            : t("documentHistoryPanel.title")}
        </Typography>
        <Button
          variant="ghost"
          size="compact"
          iconOnly={<X />}
          aria-label={t("documentHistoryPanel.closeAria")}
          onClick={onClose}
        />
      </div>

      {selected ? (
        <RevisionPreview
          key={selected.revision}
          assistantId={assistantId}
          surfaceId={surfaceId}
          revision={selected}
          currentContent={currentContent}
          restoreDisabled={restoreDisabled}
          onRestore={async () => {
            await onRestore(selected);
            setSelected(null);
          }}
        />
      ) : (
        <div className="flex-1 overflow-y-auto">
          {revisions.isPending ? (
            <Note>{t("documentHistoryPanel.loading")}</Note>
          ) : revisions.isError ? (
            <Note>{t("documentHistoryPanel.loadFailed")}</Note>
          ) : revisions.data.length === 0 ? (
            <Note>{t("documentHistoryPanel.empty")}</Note>
          ) : (
            <ul className="flex flex-col p-2">
              {revisions.data.map((revision) => (
                <li key={revision.revision}>
                  <RevisionRow
                    revision={revision}
                    onSelect={() => setSelected(revision)}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return (
    <Typography
      variant="body-small-default"
      className="block px-6 py-12 text-center text-[var(--content-tertiary)]"
    >
      {children}
    </Typography>
  );
}

function RevisionRow({
  revision,
  onSelect,
}: {
  revision: DocumentRevision;
  onSelect: () => void;
}) {
  const { t } = useTranslation("chat");
  const when = isoDate(revision.createdAt);
  return (
    <button
      type="button"
      onClick={onSelect}
      title={formatFullLocalDate(when)}
      className="flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Typography
          variant="body-medium-default"
          className="truncate pb-0.5 text-[var(--content-default)]"
        >
          {formatRelativeDate(when)}
        </Typography>
        <Typography
          variant="body-small-default"
          className="truncate pb-0.5 text-[var(--content-tertiary)]"
        >
          {revision.author === "assistant"
            ? t("documentHistoryPanel.beforeAssistantEdit")
            : t("documentHistoryPanel.beforeYourEdit")}
          {" · "}
          {t("documentViewerContainer.wordCount", {
            count: revision.wordCount,
          })}
        </Typography>
      </span>
      <ChevronRight
        size={16}
        className="shrink-0"
        style={{ color: "var(--content-tertiary)" }}
        aria-hidden
      />
    </button>
  );
}

function RevisionPreview({
  assistantId,
  surfaceId,
  revision,
  currentContent,
  restoreDisabled,
  onRestore,
}: {
  assistantId: string;
  surfaceId: string;
  revision: DocumentRevision;
  currentContent: string;
  restoreDisabled: boolean;
  onRestore: () => Promise<void>;
}) {
  const { t } = useTranslation("chat");
  const [restoring, setRestoring] = useState(false);
  const content = useQuery(
    documentRevisionContentQueryOptions(
      assistantId,
      surfaceId,
      revision.revision,
    ),
  );

  const handleRestore = async () => {
    setRestoring(true);
    try {
      await onRestore();
    } catch {
      // The caller reported the failure; stay on this version.
      setRestoring(false);
    }
  };

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        <Typography
          variant="body-small-default"
          className="text-[var(--content-tertiary)]"
        >
          {formatFullLocalDate(isoDate(revision.createdAt))}
          {" · "}
          {revision.title}
        </Typography>
        {content.isPending ? (
          <div className="flex justify-center py-12">
            <Loader2
              size={20}
              className="animate-spin text-[var(--content-tertiary)]"
            />
          </div>
        ) : content.isError ? (
          <Note>{t("documentHistoryPanel.previewFailed")}</Note>
        ) : content.data === currentContent ? (
          <Note>{t("documentHistoryPanel.sameAsNow")}</Note>
        ) : (
          <>
            <Typography
              variant="label-small-default"
              className="text-[var(--content-secondary)]"
            >
              {t("documentHistoryPanel.changesSince")}
            </Typography>
            <FileDiffView
              path={revision.title}
              oldText={content.data}
              newText={currentContent}
            />
          </>
        )}
      </div>
      <div className="flex shrink-0 justify-end border-t border-[var(--border-base)] px-4 py-3">
        <Button
          disabled={restoreDisabled || restoring || !content.isSuccess}
          leftIcon={
            restoring ? <Loader2 className="animate-spin" /> : undefined
          }
          onClick={() => void handleRestore()}
        >
          {t("documentHistoryPanel.restore")}
        </Button>
      </div>
    </>
  );
}
