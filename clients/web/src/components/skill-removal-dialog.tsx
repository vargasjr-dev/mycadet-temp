import { ConfirmDialog } from "@mycadet/design-library";

import { useTranslation } from "@/i18n";

interface SkillRemovalDialogProps {
  /**
   * Name of the skill awaiting removal confirmation; `null` keeps the dialog
   * closed.
   */
  skillName: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

export function SkillRemovalDialog({
  skillName,
  onConfirm,
  onCancel,
}: SkillRemovalDialogProps) {
  const { t } = useTranslation();
  return (
    <ConfirmDialog
      open={skillName !== null}
      title={t("skillRemovalDialog.title")}
      message={
        skillName ? t("skillRemovalDialog.message", { name: skillName }) : ""
      }
      confirmLabel={t("skillRemovalDialog.remove")}
      destructive
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
