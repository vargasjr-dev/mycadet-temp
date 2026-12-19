import { useEffect, useRef } from "react";

import { PanelItem } from "@mycadet/design-library";

import { EmojiEntry } from "./emoji-catalog-data";

interface EmojiPickerPopupProps {
  entries: EmojiEntry[];
  selectedIndex: number;
  onSelect: (entry: EmojiEntry) => void;
}

export function EmojiPickerPopup({
  entries,
  selectedIndex,
  onSelect,
}: EmojiPickerPopupProps) {
  const listRef = useRef<HTMLDivElement>(null);

  // Keep the selected row scrolled into view.
  useEffect(() => {
    const container = listRef.current;
    if (!container) {
      return;
    }
    const selected = container.children[selectedIndex] as
      | HTMLElement
      | undefined;
    selected?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  if (entries.length === 0) {
    return null;
  }

  return (
    <div
      ref={listRef}
      role="listbox"
      className="mb-1 max-h-[240px] overflow-y-auto overflow-x-hidden rounded-lg border border-[var(--border-base)] bg-[var(--surface-base)] py-1 shadow-[0_-4px_12px_rgba(0,0,0,0.3)]"
    >
      {entries.map((entry, i) => (
        <PanelItem key={entry.shortcode} asChild active={i === selectedIndex}>
          <button
            type="button"
            role="option"
            aria-selected={i === selectedIndex}
            onClick={() => onSelect(entry)}
            className="flex h-auto w-full items-center gap-3 rounded-none px-4 py-2 text-left"
          >
            <span className="text-xl leading-none">{entry.emoji}</span>
            <span className="text-body-small-default text-[var(--content-secondary)]">
              :{entry.shortcode}:
            </span>
          </button>
        </PanelItem>
      ))}
    </div>
  );
}
