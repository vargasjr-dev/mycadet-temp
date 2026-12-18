/**
 * Recent versions of one workspace file, with what each changed and a way to
 * put it back.
 *
 * A version is the file as the workspace last committed it, so this is not a
 * record of every edit, and older versions are eventually squashed away.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Loader2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button, Collapsible } from "@mycadet/design-library";
import { ConfirmDialog } from "@mycadet/design-library/components/confirm-dialog";
import { toast } from "@mycadet/design-library/components/toast";

import { DiffRows } from "@/components/diff-rows";
import {
  workspaceFileHistoryGet,
  workspaceFileRestorePost,
  workspaceFileVersionGet,
} from "@/generated/daemon/sdk.gen";
import type { WorkspaceFileHistoryGetResponse } from "@/generated/daemon/types.gen";
import { Trans, useTranslation } from "@/i18n";
import { toApiError } from "@/utils/api-errors";
import { formatFullLocalDate, formatRelativeDate } from "@/utils/format-date";
import { parseUnifiedDiff } from "@/utils/parse-unified-diff";

type FileVersion = WorkspaceFileHistoryGetResponse["versions"][number];

interface WorkspaceFileHistoryProps {
  assistantId: string;
  path: string;
  name: string;
  onRestored: () => void;
}

export function WorkspaceFileHistory({
  assistantId,
  path,
  name,
  onRestored,
}: WorkspaceFileHistoryProps) {
  const { t } = useTranslation("workspace");
  const queryClient = useQueryClient();
  const [openIds, setOpenIds] = useState<string[]>([]);
  const [restoreTarget, setRestoreTarget] = useState<FileVersion | null>(null);

  const history = useQuery({
    queryKey: ["workspaceFileHistory", assistantId, path],
    queryFn: async ({ signal }) => {
      const { data, error, response } = await workspaceFileHistoryGet({
        path: { assistant_id: assistantId },
        query: { path },
        throwOnError: false,
        signal,
      });
      // An assistant from before this route existed.
      if (response?.status === 404) {
        return null;
      }
      if (!data) {
        throw response ? toApiError(error, response) : error;
      }
      return data;
    },
    // Every turn can add a version, so an earlier answer is only a placeholder.
    staleTime: 0,
  });

  const restore = useMutation({
    mutationFn: async (version: FileVersion) => {
      const { error, response } = await workspaceFileRestorePost({
        path: { assistant_id: assistantId },
        body: { path, version: version.id },
        throwOnError: false,
      });
      if (!response?.ok) {
        throw response ? toApiError(error, response) : error;
      }
    },
    onSuccess: async () => {
      setRestoreTarget(null);
      toast.success(t("workspaceFileHistory.restoredToast"));
      await Promise.all(
        [
          "assistantsWorkspaceFileRetrieve",
          "assistantsWorkspaceFileContentRetrieve",
          "workspaceFileHistory",
        ].map((key) => queryClient.invalidateQueries({ queryKey: [key] })),
      );
      onRestored();
    },
  });

  if (history.isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-[var(--content-tertiary)]" />
      </div>
    );
  }
  if (history.isError) {
    return <Note>{t("workspaceFileHistory.loadError")}</Note>;
  }
  if (!history.data) {
    return <Note>{t("workspaceFileHistory.unsupported")}</Note>;
  }
  const { versions, truncated } = history.data;
  if (versions.length === 0) {
    return <Note>{t("workspaceFileHistory.empty")}</Note>;
  }

  return (
    <div className="h-full overflow-auto p-3">
      <p className="px-1 pb-2 text-body-small-default text-[var(--content-tertiary)]">
        {t("workspaceFileHistory.heading")}
      </p>
      <Collapsible.Root
        type="multiple"
        value={openIds}
        onValueChange={setOpenIds}
        className="flex flex-col gap-2"
      >
        {versions.map((version) => (
          <VersionRow
            key={version.id}
            assistantId={assistantId}
            path={path}
            version={version}
            isOpen={openIds.includes(version.id)}
            onRestore={() => {
              restore.reset();
              setRestoreTarget(version);
            }}
          />
        ))}
      </Collapsible.Root>
      {truncated && (
        <p className="px-1 pt-3 text-body-small-lighter text-[var(--content-tertiary)]">
          {t("workspaceFileHistory.truncatedNotice")}
        </p>
      )}

      <ConfirmDialog
        open={restoreTarget !== null}
        title={t("workspaceFileHistory.restoreTitle")}
        message={
          <>
            <Trans
              i18nKey="workspaceFileHistory.restoreMessage"
              ns="workspace"
              values={{
                name,
                when: restoreTarget
                  ? formatFullLocalDate(restoreTarget.changedAt)
                  : "",
              }}
              components={{
                name: <span className="text-[var(--content-default)]" />,
              }}
            />
            {restore.isError && (
              <span
                role="alert"
                className="mt-2 block text-[var(--system-negative-strong)]"
              >
                {t("workspaceFileHistory.restoreFailed")}
              </span>
            )}
          </>
        }
        confirmLabel={
          restore.isPending
            ? t("workspaceFileHistory.restoring")
            : t("workspaceFileHistory.restoreConfirm")
        }
        cancelLabel={t("workspaceFileHistory.cancel")}
        isPending={restore.isPending}
        onConfirm={() => restoreTarget && restore.mutate(restoreTarget)}
        onCancel={() => setRestoreTarget(null)}
      />
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center px-10">
      <p className="max-w-md text-center text-body-medium-lighter text-[var(--content-tertiary)]">
        {children}
      </p>
    </div>
  );
}

function VersionRow({
  assistantId,
  path,
  version,
  isOpen,
  onRestore,
}: {
  assistantId: string;
  path: string;
  version: FileVersion;
  isOpen: boolean;
  onRestore: () => void;
}) {
  const { t } = useTranslation("workspace");
  const canRestore = !version.current && !version.deleted;
  return (
    <Collapsible.Item
      value={version.id}
      className="overflow-hidden rounded-md border border-[var(--border-base)]"
    >
      <Collapsible.Trigger className="group flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-[var(--surface-hover)]">
        <ChevronRight
          className="h-4 w-4 shrink-0 text-[var(--content-tertiary)] transition-transform group-data-[state=open]:rotate-90"
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate text-body-medium-default text-[var(--content-default)]">
          {formatRelativeDate(version.changedAt)}
        </span>
        {(version.current || version.deleted) && (
          <span className="shrink-0 text-body-small-default text-[var(--content-tertiary)]">
            {version.current
              ? t("workspaceFileHistory.currentBadge")
              : t("workspaceFileHistory.deleted")}
          </span>
        )}
        {Boolean(version.added) && (
          <span className="shrink-0 text-body-small-default tabular-nums text-[var(--system-positive-strong)]">
            +{version.added}
          </span>
        )}
        {Boolean(version.removed) && (
          <span className="shrink-0 text-body-small-default tabular-nums text-[var(--system-negative-strong)]">
            &minus;{version.removed}
          </span>
        )}
      </Collapsible.Trigger>
      <Collapsible.Content className="border-t border-[var(--border-base)]">
        <div className="flex items-center justify-between gap-3 px-3 py-2">
          <p className="text-body-small-lighter text-[var(--content-tertiary)]">
            {formatFullLocalDate(version.changedAt)}
          </p>
          {canRestore && (
            <Button variant="outlined" size="compact" onClick={onRestore}>
              {t("workspaceFileHistory.restore")}
            </Button>
          )}
        </div>
        {isOpen && (
          <VersionDiff
            assistantId={assistantId}
            path={path}
            versionId={version.id}
          />
        )}
      </Collapsible.Content>
    </Collapsible.Item>
  );
}

function VersionDiff({
  assistantId,
  path,
  versionId,
}: {
  assistantId: string;
  path: string;
  versionId: string;
}) {
  const { t } = useTranslation("workspace");
  const { data: rows, isLoading } = useQuery({
    queryKey: ["workspaceFileVersion", assistantId, path, versionId],
    queryFn: async ({ signal }) => {
      const { data, error } = await workspaceFileVersionGet({
        path: { assistant_id: assistantId },
        query: { path, version: versionId },
        signal,
      });
      if (!data) {
        throw error;
      }
      return parseUnifiedDiff(data.diff ?? "").files.flatMap(
        (file) => file.rows,
      );
    },
    // What a commit changed never changes.
    staleTime: Infinity,
  });

  if (isLoading) {
    return (
      <Loader2 className="mx-3 mb-3 h-4 w-4 animate-spin text-[var(--content-tertiary)]" />
    );
  }
  if (!rows?.length) {
    return (
      <p className="px-3 pb-3 text-body-small-lighter text-[var(--content-tertiary)]">
        {t("workspaceFileHistory.noPreview")}
      </p>
    );
  }
  return (
    <div className="pb-1">
      <DiffRows rows={rows} />
    </div>
  );
}
