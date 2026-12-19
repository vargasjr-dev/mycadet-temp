import { useEffect } from "react";

export interface OptionHotkeyExtras {
  onPrev?: () => void;
  onNext?: () => void;
  onSkip?: () => void;
  onClose?: () => void;
}

export function useOptionHotkeys(
  optionCount: number,
  onSelect: (index: number) => void,
  onFreeText: () => void,
  enabled: boolean,
  extras?: OptionHotkeyExtras,
): void {
  const onPrev = extras?.onPrev;
  const onNext = extras?.onNext;
  const onSkip = extras?.onSkip;
  const onClose = extras?.onClose;

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const handler = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }

      const active = document.activeElement;
      if (
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLInputElement
      ) {
        return;
      }

      // Extras: pagination / skip / close. These run before the digit
      // dispatch so the digit branch's `event.key.length !== 1` rejection
      // doesn't silently drop ArrowLeft/ArrowRight/Escape.
      if (onPrev && event.key === "ArrowLeft") {
        event.preventDefault();
        onPrev();
        return;
      }
      if (onNext && event.key === "ArrowRight") {
        event.preventDefault();
        onNext();
        return;
      }
      if (onSkip && event.key === "s") {
        event.preventDefault();
        onSkip();
        return;
      }
      if (onClose && event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
        return;
      }

      // Only single-character digit keys. `event.key` is the rendered
      // character, so this naturally rejects "Digit1" with modifiers that
      // produce e.g. "!" on US layouts.
      if (event.key.length !== 1) {
        return;
      }
      const digit = Number(event.key);
      if (!Number.isInteger(digit) || digit < 1 || digit > 9) {
        return;
      }

      if (digit <= optionCount) {
        event.preventDefault();
        onSelect(digit - 1);
        return;
      }
      if (digit === optionCount + 1) {
        event.preventDefault();
        onFreeText();
      }
    };

    window.addEventListener("keydown", handler);
    return () => {
      window.removeEventListener("keydown", handler);
    };
  }, [
    optionCount,
    onSelect,
    onFreeText,
    enabled,
    onPrev,
    onNext,
    onSkip,
    onClose,
  ]);
}
