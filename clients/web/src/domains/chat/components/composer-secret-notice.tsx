import { Button, Notice } from "@mycadet/design-library";
import type { DetectedSecret } from "@mycadet/service-contracts/secret-detection";

import { isStorableFromInput } from "@/domains/chat/components/store-credential-dialog";
import { useTranslation } from "@/i18n";

/** Leading characters of the detected value kept visible in the masked preview. */
const MASK_VISIBLE_CHARS = 6;
const MASK_BULLETS = "•".repeat(8);

export function maskSecretValue(value: string): string {
  return `${value.slice(0, MASK_VISIBLE_CHARS)}${MASK_BULLETS}`;
}

export interface ComposerSecretNoticeProps {
  /** Detected secrets ordered by draft position; the first is previewed. */
  matches: DetectedSecret[];
  composerInput: string;
  /**
   * True when the pre-send gate intercepted the last submit. Switches the
   * notice from the passive warning to the blocked-send state with explicit
   * actions.
   */
  sendBlocked: boolean;
  /** Invoked when the user dismisses the warning. */
  onDismiss: () => void;
  /**
   * Blocked state only: the user explicitly chose to send despite the
   * warning. The orchestrator arms the detection hook's single-use
   * `allowOnce()` bypass and re-invokes the composer submit handler with
   * the daemon's per-message `bypassSecretCheck` override.
   */
  onSendAnyway: () => void;
  /**
   * Both states: opens the store-credential dialog for the previewed
   * (first) detected secret so the user can vault it and have the draft
   * rewritten instead of sending the plaintext key.
   */
  onStoreSecurely: () => void;
}

export function ComposerSecretNotice({
  matches,
  composerInput,
  sendBlocked,
  onDismiss,
  onSendAnyway,
  onStoreSecurely,
}: ComposerSecretNoticeProps) {
  const { t } = useTranslation("chat");
  const first = matches[0];
  if (!first) {
    return null;
  }
  const storeSecurelyButton = isStorableFromInput(first, composerInput) ? (
    <Button variant="primary" size="compact" onClick={onStoreSecurely}>
      {t("composerSecretNotice.storeSecurely")}
    </Button>
  ) : null;
  return (
    <div className="mb-2">
      <Notice
        tone="warning"
        title={
          sendBlocked
            ? t("composerSecretNotice.blockedTitle")
            : t("composerSecretNotice.warningTitle")
        }
        onDismiss={sendBlocked ? undefined : onDismiss}
        actions={
          sendBlocked ? (
            <>
              {storeSecurelyButton}
              <Button variant="outlined" size="compact" onClick={onSendAnyway}>
                {t("composerSecretNotice.sendAnyway")}
              </Button>
              <Button variant="ghost" size="compact" onClick={onDismiss}>
                {t("composerSecretNotice.dismiss")}
              </Button>
            </>
          ) : (
            storeSecurelyButton
          )
        }
      >
        <span className="font-mono">{maskSecretValue(first.value)}</span>
        <p>{t("composerSecretNotice.body")}</p>
      </Notice>
    </div>
  );
}
