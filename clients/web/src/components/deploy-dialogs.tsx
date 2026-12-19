import { VercelTokenDialog } from "@/components/vercel-token-dialog";
import { useTranslation } from "@/i18n";
import { useDeployStore } from "@/stores/deploy-store";
import { ConfirmDialog } from "@mycadet/design-library";

export interface DeployDialogsProps {
  assistantId: string;
  assistantName?: string;
  onStartConversation?: (initialMessage: string) => void;
}

export function DeployDialogs({
  assistantId,
  assistantName,
  onStartConversation,
}: DeployDialogsProps) {
  const { t } = useTranslation();
  const isTokenDialogOpen = useDeployStore.use.isTokenDialogOpen();
  const complexDeployApp = useDeployStore.use.complexDeployApp();
  const appName = complexDeployApp?.name ?? "";

  return (
    <>
      <VercelTokenDialog
        open={isTokenDialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            useDeployStore.getState().hideTokenDialog();
          }
        }}
        assistantId={assistantId}
        onTokenSaved={() => {
          void useDeployStore.getState().deployAfterTokenSaved(assistantId);
        }}
      />
      <ConfirmDialog
        open={complexDeployApp !== null}
        title={t("deployDialogs.title")}
        message={
          assistantName
            ? t("deployDialogs.messageNamed", {
                appName,
                assistantName,
              })
            : t("deployDialogs.message", { appName })
        }
        confirmLabel={
          assistantName
            ? t("deployDialogs.confirmLabelNamed", { assistantName })
            : t("deployDialogs.confirmLabel")
        }
        onConfirm={() => {
          const appName =
            useDeployStore.getState().complexDeployApp?.name ?? "this app";
          useDeployStore.getState().setComplexDeployApp(null);
          onStartConversation?.(
            `Deploy my app "${appName}" to Vercel. It uses backend services that need serverless functions. Please use the deploy-fullstack-vercel skill to handle it properly.`,
          );
        }}
        onCancel={() => useDeployStore.getState().setComplexDeployApp(null)}
      />
    </>
  );
}
