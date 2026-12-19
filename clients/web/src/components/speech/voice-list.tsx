import { useEffect, useMemo, useRef, useState } from "react";

import { Check, Square, Volume2 } from "lucide-react";

import { cn, CrossfadeStack } from "@mycadet/design-library";
import { Button } from "@mycadet/design-library/components/button";
import { Select } from "@mycadet/design-library/components/select";

import { useCloudVoiceSelection } from "@/components/speech/use-cloud-voice-selection";
import { useVoiceSamplePreview } from "@/components/speech/use-voice-sample-preview";
import { useTranslation } from "@/i18n";
import {
  groupVoicesByAccent,
  MANAGED_VOICE_SOURCE_LABELS,
  splitVoiceDescription,
  voiceTraitsLabel,
} from "@/lib/tts/cloud-voice-catalog";

/**
 * A voice's label: its character traits lead (sentence-cased), with the accent
 * as a quieter suffix. No proper name (the assistant has its own) and no
 * upstream source. Truncates to one line; pass `className` (with `min-w-0
 * flex-1`) to make it the truncating flex child of a row.
 */
export function VoiceLabel({
  description,
  className,
}: {
  description: string;
  className?: string;
}) {
  const { accent } = splitVoiceDescription(description);
  return (
    <span className={cn("truncate", className)}>
      {voiceTraitsLabel(description)}
      {accent && (
        <span className="text-[var(--content-tertiary)]">{` · ${accent}`}</span>
      )}
    </span>
  );
}

export interface VoiceListProps {
  /** Optional section heading (shown above the list, with a top divider). */
  heading?: string;
  className?: string;
  /**
   * Extra classes for the scrolling listbox, merged after its own `max-h-*` so
   * a cap passed here wins. Where a height belongs: `className` lands on the
   * outer wrapper, which also holds the provider dropdown, and capping that
   * scrolls the dropdown out of view instead of the voices.
   */
  listClassName?: string;
  onSelect?: () => void;
  value?: string;
  onChange?: (model: string) => void;
  /**
   * Show each voice's upstream provider (e.g. "ElevenLabs") as a quiet badge.
   * On for the settings surfaces; off (default) keeps the first-run onboarding
   * card free of provider jargon.
   */
  showSource?: boolean;
  filterBySource?: boolean;
  /**
   * Bring the current voice into view on mount. Grouping means it may sit in a
   * lower section rather than at the top, so hosts whose nearest scrollport is
   * the list itself want this on: the picker modal, the first-run card, the
   * Models & Services popover. Off by default because `scrollIntoView` scrolls
   * *every* scrollable ancestor, so a list rendered inline in the chat
   * transcript would drag the transcript to itself on each load.
   */
  autoScrollToSelected?: boolean;
}

export function VoiceList({
  heading,
  className,
  listClassName,
  onSelect,
  value,
  onChange,
  showSource = false,
  filterBySource = false,
  autoScrollToSelected = false,
}: VoiceListProps) {
  const { t } = useTranslation();
  const {
    available,
    voices,
    currentModel,
    defaultModel,
    selectModel,
    selecting,
  } = useCloudVoiceSelection();

  // Controlled when the parent supplies both value and onChange; otherwise the
  // list owns selection and commits instantly.
  const controlled = value !== undefined && onChange !== undefined;
  const activeModel = controlled ? value : currentModel;
  const choose = (model: string) => {
    if (controlled) {
      onChange(model);
    } else {
      selectModel(model);
    }
    onSelect?.();
  };

  // Provider filter (Voice-page modal): a dropdown scopes the list to one
  // upstream source so accent grouping isn't split across providers. Sources are
  // ordered by their display label for a stable dropdown.
  const sources = useMemo(() => {
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const v of voices) {
      if (!seen.has(v.source)) {
        seen.add(v.source);
        ordered.push(v.source);
      }
    }
    return ordered.sort((a, b) =>
      (MANAGED_VOICE_SOURCE_LABELS[a] ?? a).localeCompare(
        MANAGED_VOICE_SOURCE_LABELS[b] ?? b,
      ),
    );
  }, [voices]);
  const [sourceOverride, setSourceOverride] = useState<string | null>(null);
  const activeVoiceSource = voices.find((v) => v.model === activeModel)?.source;
  // Default to the current voice's provider so the modal opens on the group it
  // lives in; the user's own pick then wins.
  const selectedSource = filterBySource
    ? (sourceOverride ?? activeVoiceSource ?? sources[0] ?? null)
    : null;
  const showSourceFilter = filterBySource && sources.length > 1;

  const groups = useMemo(
    () =>
      groupVoicesByAccent(
        selectedSource
          ? voices.filter((v) => v.source === selectedSource)
          : voices,
      ),
    [voices, selectedSource],
  );
  const { previewingModel, play, stop } = useVoiceSamplePreview();

  const selectedRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!autoScrollToSelected) {
      return;
    }
    selectedRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [autoScrollToSelected]);

  const hasCatalog = voices.length > 0;
  if (controlled ? !hasCatalog : !available) {
    return null;
  }

  return (
    <div
      className={cn(
        "flex flex-col gap-2",
        heading && "border-t border-[var(--border-subtle)] pt-3",
        className,
      )}
    >
      {heading && (
        <span className="text-label-medium-default text-[var(--content-secondary)]">
          {heading}
        </span>
      )}
      {showSourceFilter && (
        <div className="px-1 pb-1">
          <Select
            value={selectedSource ?? ""}
            onChange={setSourceOverride}
            options={sources.map((s) => ({
              value: s,
              label: MANAGED_VOICE_SOURCE_LABELS[s] ?? s,
            }))}
            aria-label={t("voiceList.providerAriaLabel")}
          />
        </div>
      )}
      <div
        role="listbox"
        aria-label={t("voiceList.assistantVoiceAriaLabel")}
        className={cn(
          "flex flex-col overflow-y-auto",
          filterBySource ? "max-h-[60vh]" : "max-h-80",
          selecting && "pointer-events-none opacity-70",
          listClassName,
        )}
      >
        {groups.map((group) => (
          <div key={group.accent} role="group" aria-label={group.accent}>
            <div className="px-3 pb-1 pt-3 text-label-small-default text-[var(--content-tertiary)]">
              {group.accent}
            </div>
            {group.voices.map((voice) => {
              const isSelected = voice.model === activeModel;
              const isPreviewing = previewingModel === voice.model;
              const isDefault = voice.model === defaultModel;
              return (
                <div
                  key={voice.model}
                  ref={isSelected ? selectedRef : undefined}
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => choose(voice.model)}
                  data-reveal-row=""
                  /* A row mid-preview holds the speaker open: during preview
                     the speaker is the stop control. */
                  data-reveal-hold={isPreviewing ? "" : undefined}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 rounded-md px-3 py-2.5 transition-colors",
                    isSelected
                      ? "bg-[var(--surface-active)]"
                      : "hover:bg-[var(--surface-hover)]",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate text-body-medium-default text-[var(--content-default)]">
                    {voiceTraitsLabel(voice.description)}
                    {isDefault && (
                      <span className="text-[var(--content-tertiary)]">
                        {" "}
                        {t("voiceList.defaultSuffix")}
                      </span>
                    )}
                  </span>
                  {showSource && !filterBySource && (
                    <span className="shrink-0 text-body-small-default text-[var(--content-tertiary)]">
                      {MANAGED_VOICE_SOURCE_LABELS[voice.source] ??
                        voice.source}
                    </span>
                  )}
                  {/* One trailing slot the preview button and the selected-check
                      share, floored at the row's icon width so the provider
                      badge lines up between rows. At rest: the check on the
                      selected row, empty otherwise. On hover, on focus, and
                      while previewing, the speaker takes over, so the selected
                      row is previewable too. Where there is no hover the slot
                      seats both, so it sizes to them rather than clipping the
                      check outside the row. */}
                  <CrossfadeStack className="min-h-7 min-w-7">
                    {voice.sampleUrl !== "" && (
                      <Button
                        variant="ghost"
                        size="compact"
                        iconOnly={isPreviewing ? <Square /> : <Volume2 />}
                        aria-label={
                          isPreviewing
                            ? t("voiceList.stopPreview")
                            : t("voiceList.previewVoice", {
                                description: voice.description,
                              })
                        }
                        data-reveal=""
                        className="size-full"
                        onClick={(event) => {
                          event.stopPropagation();
                          if (isPreviewing) {
                            stop();
                          } else {
                            play(voice);
                          }
                        }}
                      />
                    )}
                    {isSelected && (
                      <Check
                        aria-hidden
                        /* The check yields the slot whenever the speaker is
                           showing, so they never stack. A voice with no sample
                           has no speaker to yield to. */
                        data-reveal-yield={
                          voice.sampleUrl !== "" ? "" : undefined
                        }
                        className="pointer-events-none size-4 text-[var(--system-positive-strong)]"
                      />
                    )}
                  </CrossfadeStack>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
