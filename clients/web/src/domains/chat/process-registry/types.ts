import type { ReactNode } from "react";

import type { ToolProgressCardState } from "@/domains/chat/components/tool-progress-card/tool-progress-card-shell";

/**
 * The four background-process surfaces that share the same inline-card +
 * detail-panel + overlay-pill UI shape. Each kind has its own store and
 * projection, but the *presentation* is identical modulo the axes captured by
 * {@link BackgroundProcessDescriptor}.
 */
export type ProcessKind =
  | "subagent"
  | "workflow"
  | "acp-run"
  | "background-task";

/**
 * Pre-projected summary used to render a process's inline card.
 *
 * Returned by {@link BackgroundProcessDescriptor.useCardSummary}; a `null`
 * return means the process has no card-worthy state right now (e.g. it hasn't
 * started or has been cleared).
 */
export interface CardSummary {
  /** Drives the card shell's leading status indicator. */
  state: ToolProgressCardState;
  title: string;
  info: string;
  /**
   * Optional pre-formatted noun string describing the unit count, e.g.
   * `"3 agents"` or `"5 steps"`. Already includes the noun and is rendered
   * verbatim. Omitted for kinds that have no meaningful count
   * (`background-task`).
   */
  count?: string;
}

export type ProcessPillConfig =
  | { variant: "stacked"; renderChip: (id: string) => ReactNode; max: number }
  | { variant: "count"; glyph: ReactNode };

export interface BackgroundProcessDescriptor {
  /** Discriminant used to look the descriptor up in the registry. */
  kind: ProcessKind;
  /** Hook returning the ids of the currently-active processes for this kind. */
  useActiveIds: () => string[];
  /**
   * Hook projecting a single process's store state into a {@link CardSummary},
   * or `null` when the process has no card-worthy state.
   */
  useCardSummary: (id: string) => CardSummary | null;
  /** Renders the leading slot of the inline card for a single process. */
  renderCardLeading: (id: string) => ReactNode;
  /** Overlay-pill presentation config. */
  pill: ProcessPillConfig;
  /** Count-dependent overlay title copy, e.g. `(3) => "3 agents"`. */
  overlayTitle: (count: number) => string;
  /** Count-dependent aria label for the overlay pill. */
  pillAriaLabel: (count: number) => string;
  /** Static aria label for the inline card's open affordance. */
  openCardAriaLabel: string;
  /**
   * Aria label for the inline card's stop button. The overlay rows render
   * through {@link InlineProcessCardRow} without an explicit label, so they
   * fall back to this per-kind value (transcript call sites may still override
   * it). Omit for kinds without a stop action.
   */
  stopAriaLabel?: string;
  /** Opens the detail panel for a single process. */
  onOpenDetail: (id: string) => void;
  /** Stops an in-flight process; omitted for kinds without a stop action. */
  onStop?: (id: string) => void;
  /**
   * Custom count slot; overrides the default string `count` rendering when
   * present. Omit to fall back to the {@link CardSummary.count} string.
   */
  renderCount?: (id: string) => ReactNode;
}
