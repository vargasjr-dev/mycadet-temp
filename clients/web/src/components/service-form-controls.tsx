import { ExternalLink, Info } from "lucide-react";

import { Button } from "@mycadet/design-library/components/button";

import { ExternalAnchor } from "@/components/external-anchor";
import { useTranslation } from "@/i18n";
import type { ProviderCredentialsGuide } from "@/lib/provider-catalogs";

export interface ProviderFormSaveHandle {
  hasChanges: boolean;
  saving: boolean;
  save: () => Promise<boolean>;
}

interface SaveButtonProps {
  onClick: () => void;
  disabled?: boolean;
}

interface ResetButtonProps {
  onClick: () => void;
  filled?: boolean;
}

interface CredentialsGuideProps {
  guide: ProviderCredentialsGuide;
}

export function SaveButton({ onClick, disabled }: SaveButtonProps) {
  const { t } = useTranslation();
  return (
    <Button onClick={onClick} disabled={disabled}>
      {t("serviceFormControls.save")}
    </Button>
  );
}

export function ResetButton({ onClick, filled = false }: ResetButtonProps) {
  const { t } = useTranslation();
  return (
    <Button variant={filled ? "danger" : "dangerGhost"} onClick={onClick}>
      {t("serviceFormControls.reset")}
    </Button>
  );
}

export function CredentialsGuide({ guide }: CredentialsGuideProps) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-sunken)] p-3 text-body-small-default text-[var(--content-tertiary)]">
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--system-positive-strong)]" />
      <div className="flex flex-col gap-1">
        <span>{guide.description}</span>
        <ExternalAnchor
          href={guide.url}
          tone="default"
          className="inline-flex items-center gap-1"
          glyph={false}
        >
          {guide.linkLabel}
          <ExternalLink className="h-3 w-3" />
        </ExternalAnchor>
      </div>
    </div>
  );
}
