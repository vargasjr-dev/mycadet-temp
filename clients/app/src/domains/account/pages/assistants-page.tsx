import { Loader2 } from "lucide-react";
import { useParams } from "react-router";
import { useState } from "react";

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

/**
 * The account's assistants-management page: backups, upgrades, and the
 * export flow for each assistant the operator account holds. The
 * management rows are OPERATOR api — they proxy verbatim to the cloud on
 * the operator's own credentials — which is why this surface lives in the
 * account/client shell and not in the assistant's web bundle.
 */
export function AssistantsPage() {
  const { t } = useTranslation("account");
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
    selectedId != null
      ? (assistants.find((a) => a.id === selectedId) ?? null)
      : (assistants[0] ?? null);

  return (
    <AccountShell>
      <AccountHeading
        title={t("assistantsPage.title")}
        subtitle={t("assistantsPage.subtitle")}
      />
      {assistants.length === 0 ? (
        <p className="text-body-medium-lighter text-[var(--content-tertiary)]">
          {t("assistantsPage.empty")}
        </p>
      ) : (
        <div className="flex flex-col gap-6">
          {assistants.length > 1 && (
            <div className="flex flex-wrap gap-2">
              {assistants.map((assistant) => (
                <button
                  key={assistant.id}
                  type="button"
                  onClick={() => setClickedId(assistant.id)}
                  className={[
                    "cursor-pointer rounded-lg border px-3 py-1.5 text-sm transition-colors",
                    selected?.id === assistant.id
                      ? "border-[var(--primary-base)] bg-[var(--primary-base)] text-[var(--content-inset)]"
                      : "border-[var(--border-base)] text-[var(--content-default)] hover:bg-[var(--surface-lift)]",
                  ].join(" ")}
                >
                  {assistant.name}
                </button>
              ))}
            </div>
          )}
          {selected && (
            <>
              <section>
                <h3 className="mb-3 text-body-large-default text-[var(--content-default)]">
                  {t("assistantsPage.healthSection")}
                </h3>
                <AssistantHealthBadge assistantId={selected.id} />
              </section>
              <section>
                <h3 className="mb-3 text-body-large-default text-[var(--content-default)]">
                  {t("assistantsPage.upgradesSection")}
                </h3>
                <AssistantUpgradesPanel assistantId={selected.id} />
              </section>
              <section>
                <h3 className="mb-3 text-body-large-default text-[var(--content-default)]">
                  {t("assistantsPage.backupsSection")}
                </h3>
                <AssistantBackupsTable assistantId={selected.id} />
              </section>
              <section>
                <h3 className="mb-3 text-body-large-default text-[var(--content-default)]">
                  {t("assistantsPage.adminAccessSection")}
                </h3>
                <AssistantAdminAccessPanel
                  assistantId={selected.id}
                  adminAccessEnabled={selected.allow_admin_access}
                />
              </section>
              <section>
                <h3 className="mb-3 text-body-large-default text-[var(--content-default)]">
                  {t("assistantsPage.retireSection")}
                </h3>
                <p className="mb-3 text-body-medium-lighter text-[var(--content-tertiary)]">
                  {t("assistantsPage.retireHint")}
                </p>
                <Button
                  variant="outlined"
                  onClick={() => setRetireTarget(selected.id)}
                >
                  {t("assistantsPage.retire")}
                </Button>
              </section>
            </>
          )}
        </div>
      )}
      <RetireConfirmDialog
        open={retireTarget != null}
        error={retireError}
        isPending={retirePending}
        onConfirm={() => void handleRetireConfirm()}
        onCancel={closeRetireDialog}
      />
    </AccountShell>
  );
}
