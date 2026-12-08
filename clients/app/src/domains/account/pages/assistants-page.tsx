import { ArrowLeft, Loader2, RotateCw } from "lucide-react";
import { useNavigate, useParams } from "react-router";
import { useState, type ReactNode } from "react";

import { AssistantAdminAccessPanel } from "@app/domains/account/assistants/assistant-admin-access-panel";
import { AssistantBackupsTable } from "@app/domains/account/assistants/assistant-backups-table";
import { AssistantHealthBadge } from "@app/domains/account/assistants/assistant-health-badge";
import { AssistantUpgradesPanel } from "@app/domains/account/assistants/assistant-upgrades-panel";
import { RetireConfirmDialog } from "@app/components/retire-confirm-dialog";
import { retireAssistant } from "@app/assistant/retire-assistant";
import { AccountHeading } from "@app/components/account/account-form";
import { AccountShell } from "@app/components/account/account-shell";
import { useAssistantChoices } from "@app/assistant/use-assistant-choices";
import { useTranslation } from "@app/i18n";
import { Button } from "@design/components/button";

import { assistantSelectionState } from "@app/assistant/assistant-selection";
import { restartAssistant } from "@app/domains/account/assistants/assistants-management-api";
import { routes } from "@app/utils/routes";
import { ConfirmDialog } from "@design/components/confirm-dialog";
import { toast } from "@design/components/toast";

function ManagementSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0 rounded-xl border border-[var(--border-base)] bg-[var(--surface-overlay)] p-4 sm:p-5">
      <h2 className="mb-3 text-body-large-default text-[var(--content-default)]">
        {title}
      </h2>
      {children}
    </section>
  );
}

function AssistantManagement({
  assistant,
}: {
  assistant: { id: string; allow_admin_access?: boolean | null };
}) {
  const { t } = useTranslation("account");
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [healthCheck, setHealthCheck] = useState(0);

  const restart = async () => {
    setConfirmRestart(false);
    setRestarting(true);
    try {
      const result = await restartAssistant(assistant.id);
      if (!result.ok) {
        toast.error(t("assistantsPage.restartFailed"));
        return;
      }
      toast.success(t("assistantsPage.restartSuccess"));
    } finally {
      setRestarting(false);
      setHealthCheck((count) => count + 1);
    }
  };

  return (
    <>
      <ManagementSection title={t("assistantsPage.healthSection")}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <AssistantHealthBadge key={healthCheck} assistantId={assistant.id} />
          <Button
            variant="outlined"
            loading={restarting}
            disabled={restarting}
            leftIcon={<RotateCw />}
            onClick={() => setConfirmRestart(true)}
          >
            {t("assistantsPage.restart")}
          </Button>
        </div>
      </ManagementSection>
      <ManagementSection title={t("assistantsPage.upgradesSection")}>
        <AssistantUpgradesPanel assistantId={assistant.id} />
      </ManagementSection>
      <ManagementSection title={t("assistantsPage.backupsSection")}>
        <AssistantBackupsTable assistantId={assistant.id} />
      </ManagementSection>
      <ManagementSection title={t("assistantsPage.adminAccessSection")}>
        <AssistantAdminAccessPanel
          assistantId={assistant.id}
          adminAccessEnabled={assistant.allow_admin_access}
        />
      </ManagementSection>
      <ConfirmDialog
        open={confirmRestart}
        title={t("assistantsPage.restart")}
        message={t("assistantsPage.restartConfirm")}
        confirmLabel={t("assistantsPage.restart")}
        onConfirm={() => void restart()}
        onCancel={() => setConfirmRestart(false)}
      />
    </>
  );
}

/**
 * The account's assistants-management page: backups, upgrades, and the
 * export flow for each assistant the operator account holds. The
 * management rows are OPERATOR api — they proxy verbatim to the cloud on
 * the operator's own credentials — which is why this surface lives in the
 * account/client shell and not in the assistant's web bundle.
 */
export function AssistantsPage() {
  const { t } = useTranslation("account");
  const navigate = useNavigate();
  const { state, retry } = useAssistantChoices();
  // A deep link (`/account/assistants/:assistantId`, e.g. from the settings
  // page's Manage Assistant button) preselects that assistant; an explicit
  // row click then takes precedence for the session.
  const { assistantId: deepLinkId } = useParams();
  const [clickedId, setClickedId] = useState<string | null>(null);
  const selectedId = clickedId ?? deepLinkId ?? null;
  // The retire flow — the chooser's shape: confirm dialog, then the scoped
  // retire dial, then a fresh read so the retired row drops.
  const [retireTarget, setRetireTarget] = useState<string | null>(null);
  const [retirePending, setRetirePending] = useState(false);
  const [retireError, setRetireError] = useState<string | null>(null);

  const closeRetireDialog = () => {
    if (retirePending) {
      return;
    }
    setRetireTarget(null);
    setRetireError(null);
  };

  const handleRetireConfirm = async () => {
    if (!retireTarget || retirePending) {
      return;
    }
    setRetirePending(true);
    const outcome = await retireAssistant(retireTarget);
    setRetirePending(false);
    if (!outcome.ok) {
      setRetireError(outcome.error);
      return;
    }
    closeRetireDialog();
    retry();
  };

  if (state.status === "loading" || state.status === "error") {
    return (
      <AccountShell>
        <AccountHeading title={t("assistantsPage.title")} />
        {state.status === "error" ? (
          <div className="flex flex-col items-center gap-3">
            <p className="text-body-medium-lighter text-[var(--content-tertiary)]">
              {t("assistantsPage.loadFailed")}
            </p>
            <Button variant="outlined" onClick={retry}>
              {t("assistantsPage.retry")}
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-2 text-body-medium-lighter text-[var(--content-tertiary)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("assistantsPage.loading")}
          </div>
        )}
      </AccountShell>
    );
  }

  if (state.status === "unauthenticated") {
    return (
      <AccountShell>
        <AccountHeading title={t("assistantsPage.title")} />
        <p className="text-body-medium-lighter text-[var(--content-tertiary)]">
          {t("assistantsPage.signInRequired")}
        </p>
      </AccountShell>
    );
  }

  const assistants = state.status === "selection" ? state.assistants : [];

  const selected =
    assistants.find((assistant) => assistant.id === selectedId) ??
    assistants[0];

  return (
    <main className="mx-auto w-full max-w-3xl px-5 py-8 sm:px-8 sm:py-12">
      <header className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <h1 className="min-w-0 break-words font-serif text-[2rem] font-bold italic text-[var(--content-default)]">
          {selected
            ? t("assistantsPage.manageTitle", { name: selected.name })
            : t("assistantsPage.title")}
        </h1>
        {selected && (
          <Button
            variant="outlined"
            leftIcon={<ArrowLeft />}
            onClick={() =>
              void navigate(routes.assistant, {
                state: assistantSelectionState(selected.id),
              })
            }
          >
            {t("assistantsPage.backToAssistant")}
          </Button>
        )}
      </header>
      {selected ? (
        <div className="flex flex-col gap-4">
          {assistants.length > 1 && (
            <div className="flex flex-wrap gap-2">
              {assistants.map((assistant) => (
                <Button
                  key={assistant.id}
                  variant={
                    selected.id === assistant.id ? "primary" : "outlined"
                  }
                  aria-pressed={selected.id === assistant.id}
                  onClick={() => setClickedId(assistant.id)}
                >
                  {assistant.name}
                </Button>
              ))}
            </div>
          )}
          <AssistantManagement key={selected.id} assistant={selected} />
          <ManagementSection title={t("assistantsPage.retireSection")}>
            <p className="mb-3 text-body-medium-lighter text-[var(--content-tertiary)]">
              {t("assistantsPage.retireHint")}
            </p>
            <Button
              variant="outlined"
              onClick={() => setRetireTarget(selected.id)}
            >
              {t("assistantsPage.retire")}
            </Button>
          </ManagementSection>
        </div>
      ) : (
        <p className="text-body-medium-lighter text-[var(--content-tertiary)]">
          {t("assistantsPage.empty")}
        </p>
      )}
      <RetireConfirmDialog
        open={retireTarget != null}
        error={retireError}
        isPending={retirePending}
        onConfirm={() => void handleRetireConfirm()}
        onCancel={closeRetireDialog}
      />
    </main>
  );
}
