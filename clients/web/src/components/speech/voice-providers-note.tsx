import { Link } from "react-router";

import { cn, textLinkVariants } from "@mycadet/design-library";

import { Trans } from "@/i18n";
import { routes } from "@/utils/routes";

export function VoiceProvidersNote({ className }: { className?: string }) {
  return (
    <p
      className={cn(
        "text-label-small-default text-[var(--content-tertiary)]",
        className,
      )}
    >
      <Trans
        ns="common"
        i18nKey="voiceProvidersNote.body"
        components={{
          modelsLink: (
            <Link
              to={`${routes.settings.ai}#text-to-speech`}
              className={cn(
                textLinkVariants({ tone: "quiet" }),
                "text-[var(--content-secondary)] decoration-[var(--border-element)] underline-offset-2",
              )}
            />
          ),
        }}
      />
    </p>
  );
}
