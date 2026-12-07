import { useState } from "react";

import { Button, Input } from "@mycadet/design-library";

export interface OptionalUsdFieldProps {
  /** The amount in force, or null when none is set. */
  value: number | null;
  /** Renders an amount for display, e.g. as currency. */
  formatValue: (value: number) => string;
  /** Shown in place of an amount when none is set, and as the placeholder. */
  emptyLabel: string;
  /** Accessible name of the amount input. */
  inputLabel: string;
  /** Accessible name of the button that opens the editor. */
  editLabel: string;
  /** Shown under the input while the typed amount is not accepted. */
  invalidMessage: string;
  /** Smallest amount accepted, in USD. */
  min: number;
  isSaving?: boolean;
  /** Shows the value as plain text with no way to change it. */
  readOnly?: boolean;
  /**
   * Called with the new amount, or null when the field is emptied, and only
   * when that differs from `value`.
   */
  onChange: (value: number | null) => void;
}

/**
 * Parse typed text: empty clears the amount (null); otherwise a finite number
 * of at least `min`. Undefined when the text is neither.
 */
function parseDraft(draft: string, min: number): number | null | undefined {
  const trimmed = draft.trim();
  if (trimmed === "") {
    return null;
  }
  const amount = Number(trimmed);
  return Number.isFinite(amount) && amount >= min ? amount : undefined;
}

/**
 * An optional US-dollar amount shown inline in a detail row: a compact button
 * naming the amount (or `emptyLabel`) that opens an amount input. Enter or
 * blur saves, Escape discards, emptying the input clears the amount, and an
 * amount below `min` is refused with `invalidMessage` and nothing saved.
 */
export function OptionalUsdField({
  value,
  formatValue,
  emptyLabel,
  inputLabel,
  editLabel,
  invalidMessage,
  min,
  isSaving = false,
  readOnly = false,
  onChange,
}: OptionalUsdFieldProps) {
  // The text being typed, or null while the field is not being edited.
  const [draft, setDraft] = useState<string | null>(null);
  const label = value == null ? emptyLabel : formatValue(value);

  if (readOnly) {
    return <>{label}</>;
  }

  if (draft === null) {
    return (
      <Button
        variant="ghost"
        size="compact"
        aria-label={editLabel}
        loading={isSaving}
        onClick={() => setDraft(value == null ? "" : String(value))}
        // The negative margin cancels the button's own padding, so its value
        // lines up with the values above and below it.
        className="-mr-2"
      >
        {label}
      </Button>
    );
  }

  const parsed = parseDraft(draft, min);
  const invalid = parsed === undefined;
  const commit = () => {
    if (parsed === undefined) {
      return;
    }
    if (parsed !== value) {
      onChange(parsed);
    }
    setDraft(null);
  };

  return (
    <span className="flex flex-col items-end gap-1">
      <Input
        type="number"
        inputMode="decimal"
        min={min}
        step={min}
        autoFocus
        aria-label={inputLabel}
        aria-invalid={invalid}
        placeholder={emptyLabel}
        leftIcon={<span aria-hidden="true">$</span>}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            commit();
          } else if (event.key === "Escape") {
            setDraft(null);
          }
        }}
        wrapperClassName="w-32"
      />
      {invalid ? (
        <span className="text-body-small-lighter text-[var(--system-negative-strong)]">
          {invalidMessage}
        </span>
      ) : null}
    </span>
  );
}
