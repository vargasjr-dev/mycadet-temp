import { useTranslation } from "@/i18n";

/** A deliberate-silence block resolves the turn without displaying sentinel text. */
export function NoResponseRow() {
  const { t } = useTranslation("chat");
  return (
    <div data-testid="no-response-row" className="flex justify-center">
      <div className="text-body-small-default text-[var(--content-tertiary)] italic">
        {t("transcript.noResponse")}
      </div>
    </div>
  );
}
