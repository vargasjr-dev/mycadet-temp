import { type ReactNode } from "react";

import { type LucideIcon } from "lucide-react";

import { PanelItem } from "@mycadet/design-library";
import { cn } from "@mycadet/design-library/utils/cn";

/** 1px divider matching the in-popover separator style used across the app. */
export function PanelMenuDivider() {
  return (
    <div aria-hidden="true" className="my-1 h-px bg-[var(--border-overlay)]" />
  );
}

export interface PanelMenuItemOptions {
  key: string;
  icon?: LucideIcon;
  /**
   * Custom leading content, replacing `icon`'s slot. The conversation sheet
   * passes its circular icon chip through here; surfaces that want the plain
   * glyph keep using `icon`.
   */
  leadingSlot?: ReactNode;
  label: string;
  disabled?: boolean;
  className?: string;
  run: () => void;
  /** Dismisses the surrounding popover or sheet. */
  onClose: () => void;
}

/**
 * Build a single menu row. `run` fires first, then the surface dismisses via
 * `onClose`, so the action's own UI feedback (dialogs, toasts, navigation)
 * doesn't appear underneath a still-open sheet.
 */
export function buildPanelMenuItem({
  key,
  icon,
  leadingSlot,
  label,
  disabled,
  className,
  run,
  onClose,
}: PanelMenuItemOptions): ReactNode {
  return (
    <PanelItem
      key={key}
      icon={icon}
      leadingSlot={leadingSlot}
      label={label}
      disabled={disabled}
      onSelect={() => {
        run();
        onClose();
      }}
      className={cn(
        disabled && "cursor-not-allowed text-[var(--content-disabled)]",
        className,
      )}
    />
  );
}
