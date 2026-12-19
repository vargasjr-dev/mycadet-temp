import { useState } from "react";

import { Button } from "@mycadet/design-library/components/button";
import { Skeleton } from "@mycadet/design-library/components/skeleton";

import { DetailCard } from "@/components/detail-card";
import { ByoVoiceNote } from "@/components/speech/byo-voice-note";
import { useCloudVoiceSelection } from "@/components/speech/use-cloud-voice-selection";
import { VoiceLabel } from "@/components/speech/voice-list";
import { VoicePickerModal } from "@/components/speech/voice-picker-modal";
import { useTranslation } from "@/i18n";
import { useAssistantIdentityStore } from "@/stores/assistant-identity-store";

export function VoicePickerCard() {
  const { t } = useTranslation("settings");
  const { available, settled, voices, currentModel } = useCloudVoiceSelection();
  const current = voices.find((v) => v.model === currentModel) ?? voices[0];
  const [pickerOpen, setPickerOpen] = useState(false);

  const assistantName = useAssistantIdentityStore.use.name();
  const voiceTitle = assistantName
    ? t("voicePickerCard.titleWithName", { name: assistantName })
    : t("voicePickerCard.title");

  // The title needs nothing from the daemon, so the card holds its heading
  // through the wait and only the body below it changes. `available` reads
  // false while the answer is in flight as well as once it is a no, so drawing
  // either outcome now claims a provider choice the user may not have made.
  if (!settled) {
    return (
      <DetailCard title={voiceTitle}>
        <Skeleton
          as="span"
          role="status"
          aria-label={t("voicePickerCard.loadingAria")}
          className="block h-9 w-48"
        />
      </DetailCard>
    );
  }

  if (available && current) {
    return (
      <DetailCard
        title={voiceTitle}
        subtitle={t("voicePickerCard.creditsNote")}
      >
        <div className="flex items-center gap-3">
          <VoiceLabel
            description={current.description}
            // Lighter weight than the title differentiates value from heading
            // (they were both medium and blurred together); full-strength color
            // keeps it a legible value, not the muted grey of a description. The
            // "· accent" tail stays quiet (VoiceLabel renders it in tertiary).
            className="min-w-0 text-body-medium-lighter text-[var(--content-default)]"
          />
          <Button
            variant="outlined"
            onClick={() => setPickerOpen(true)}
            className="shrink-0"
          >
            {t("voicePickerCard.changeButton")}
          </Button>
        </div>
        <VoicePickerModal open={pickerOpen} onOpenChange={setPickerOpen} />
      </DetailCard>
    );
  }

  return (
    <DetailCard title={voiceTitle}>
      <ByoVoiceNote />
    </DetailCard>
  );
}
