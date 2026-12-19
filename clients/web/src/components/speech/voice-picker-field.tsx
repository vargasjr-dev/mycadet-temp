import { useState } from "react";

import { Popover } from "@mycadet/design-library/components/popover";

import { SelectTriggerRow } from "@/components/speech/select-trigger-row";
import { useCloudVoiceSelection } from "@/components/speech/use-cloud-voice-selection";
import { VoiceList } from "@/components/speech/voice-list";
import { useTranslation } from "@/i18n";
import { voiceTraitsLabel } from "@/lib/tts/cloud-voice-catalog";

export interface VoicePickerFieldProps {
  /** Currently-selected model (draft). */
  value: string;
  onChange: (model: string) => void;
  className?: string;
}

export function VoicePickerField({
  value,
  onChange,
  className,
}: VoicePickerFieldProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  // Gate on the catalog, not the saved-config `available`: this field is always
  // parent-controlled (the Text-to-Speech card decides to show it from its
  // draft provider), so a draft switch to Cadet must reveal the picker before
  // the provider is persisted.
  const { voices } = useCloudVoiceSelection();

  if (voices.length === 0) {
    return null;
  }

  const current = voices.find((v) => v.model === value) ?? voices[0];

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        {/* Mirrors the design-library Select trigger exactly so the Voice
            field reads as a sibling of the Provider dropdown above it. */}
        <SelectTriggerRow
          aria-label={t("voicePickerField.ariaLabel")}
          value={
            current
              ? voiceTraitsLabel(current.description)
              : t("voicePickerField.selectVoice")
          }
          className={className}
        />
      </Popover.Trigger>
      <Popover.Content
        side="bottom"
        align="start"
        className="w-[var(--radix-popover-trigger-width)] p-1"
      >
        <VoiceList
          value={value}
          onChange={onChange}
          onSelect={() => setOpen(false)}
          showSource
          // The popover is the nearest scrollport, so opening on the current
          // voice scrolls nothing but this list.
          autoScrollToSelected
        />
      </Popover.Content>
    </Popover.Root>
  );
}
