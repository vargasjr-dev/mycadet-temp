import { Modal } from "@mycadet/design-library/components/modal";
import { Button } from "@mycadet/design-library/components/button";

import { useCloudVoiceSelection } from "@/components/speech/use-cloud-voice-selection";
import { VoiceList } from "@/components/speech/voice-list";
import { VoiceProvidersNote } from "@/components/speech/voice-providers-note";
import { useTranslation } from "@/i18n";
import { MANAGED_VOICE_CREDITS_NOTE } from "@/lib/tts/cloud-voice-catalog";

export interface VoicePickerModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function VoicePickerModal({
  open,
  onOpenChange,
}: VoicePickerModalProps) {
  return (
    <Modal.Root open={open} onOpenChange={onOpenChange}>
      <Modal.Content size="md">
        <VoicePickerContent onDone={() => onOpenChange(false)} />
      </Modal.Content>
    </Modal.Root>
  );
}

function VoicePickerContent({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const { available, currentModel, selectModel, selecting } =
    useCloudVoiceSelection();

  return (
    <>
      <Modal.Header>
        <Modal.Title>{t("voicePickerModal.title")}</Modal.Title>
        {available && (
          <Modal.Description>{MANAGED_VOICE_CREDITS_NOTE}</Modal.Description>
        )}
      </Modal.Header>
      <Modal.Body>
        {/* Provider-scoped, like the first-run view: a dropdown picks the
            upstream source so accent grouping isn't split across providers.
            It hides itself when the catalog has a single provider. */}
        <VoiceList
          filterBySource
          value={currentModel}
          onChange={selectModel}
          // The dialog body is the nearest scrollport, so opening on the
          // current voice scrolls nothing but this list.
          autoScrollToSelected
        />
      </Modal.Body>
      <Modal.Footer className="items-center justify-between gap-3">
        <VoiceProvidersNote />
        <Button
          variant="primary"
          onClick={onDone}
          disabled={selecting}
          className="shrink-0"
        >
          {t("voicePickerModal.done")}
        </Button>
      </Modal.Footer>
    </>
  );
}
