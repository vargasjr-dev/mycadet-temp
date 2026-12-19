import type { ReactNode } from "react";

import { cn } from "@mycadet/design-library";

export interface EmptyStateProps {
  /** Glyph or brand mark rendered inside the icon well. */
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  /** Call-to-action slot, typically a design-library `Button`. */
  action?: ReactNode;
  className?: string;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center gap-3 px-4 py-12 text-center",
        className,
      )}
    >
      {icon ? (
        <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-[var(--surface-sunken)] text-[var(--content-tertiary)]">
          {icon}
        </div>
      ) : null}
      <h3 className="text-title-small text-[var(--content-default)]">
        {title}
      </h3>
      {description ? (
        <p className="max-w-md text-body-medium-lighter text-[color:var(--content-tertiary)]">
          {description}
        </p>
      ) : null}
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  );
}
