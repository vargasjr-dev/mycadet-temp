import { AlertCircle, AlertTriangle, CheckCircle2 } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useState, type MouseEvent, type ReactNode } from "react";

import { Button, Typography } from "@mycadet/design-library";

import { HeaderStepCarousel } from "@/domains/chat/components/tool-progress-card/header-step-carousel";

export type ToolProgressCardState =
  | "loading"
  | "complete"
  | "warning"
  | "denied"
  | "error";

export interface ToolProgressCardShellProps {
  /**
   * Drives the leading status indicator. See `ToolProgressCardState` for
   * the per-value chrome.
   */
  state: ToolProgressCardState;
  leadingIcon?: ReactNode;
  /**
   * Per-step headline label rendered in the collapsed header. Animates via
   * the header carousel as new steps stream in.
   */
  currentStepTitle: string;
  /**
   * Secondary descriptor rendered to the right of the title in the
   * collapsed header. Accepts a string (truncated muted text) or any
   * `ReactNode` (e.g. a `<WebsiteCarousel />`). Consumers passing a node
   * should memoize it so the throttle hook doesn't fire on every parent
   * render.
   */
  currentStepInfo: ReactNode;
  /**
   * Optional stable identity for the header carousel's enter/exit animation.
   * When supplied, the carousel keys its transition on this instead of the
   * title text, so a header whose only changing part is a live value (e.g. a
   * ticking "Working for 8s") updates in place rather than re-sliding on every
   * change. See {@link HeaderStepCarousel}'s `animationKey`.
   */
  headerAnimationKey?: string;
  hideStatusIndicator?: boolean;
  headerActive?: boolean;
  /** Pre-formatted step count for the toggle pill, e.g. "2 steps". */
  stepCount: string;
  /** Whether the card starts expanded. Uncontrolled by default. */
  defaultExpanded?: boolean;
  bare?: boolean;
  /** Controlled expanded value. Pairs with `onExpandChange`. */
  expanded?: boolean;
  /** Notified when the user toggles the expand/collapse button. */
  onExpandChange?: (next: boolean) => void;
  disableExpand?: boolean;
  /**
   * The expanded body. Rendered inside the height-animated region beneath
   * the header. Consumers own the spacing inside (the shell only adds the
   * divider above and the rounded-bottom-corner clipping). Omit for headers
   * with no in-place body (e.g. the unified activity header, which opens its
   * steps in the side panel instead).
   */
  children?: ReactNode;
  /**
   * `data-testid` for the outer card wrapper. Defaults to
   * `tool-progress-card-shell`.
   */
  "data-testid"?: string;
  /**
   * `data-testid` for the leading status indicator (three-dot dots or the
   * status icon). Defaults to `tool-progress-card-status-indicator`;
   * consumers override to preserve existing integration-test hooks.
   */
  statusIndicatorTestId?: string;
  headerActionSlot?: ReactNode;
  onHeaderClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  headerAriaLabel?: string;
}

function StatusIndicator({
  state,
  testId,
}: {
  state: ToolProgressCardState;
  testId: string;
}) {
  switch (state) {
    case "loading":
      return null;
    case "complete":
      return (
        <CheckCircle2
          data-testid={testId}
          aria-hidden="true"
          data-state="complete"
          className="h-[14px] w-[14px] shrink-0 text-[var(--system-positive-strong)]"
        />
      );
    case "warning":
      return (
        <AlertTriangle
          data-testid={testId}
          aria-hidden="true"
          data-state="warning"
          className="h-[14px] w-[14px] shrink-0 text-[var(--system-mid-strong)]"
        />
      );
    case "denied":
    case "error":
    default:
      return (
        <AlertCircle
          data-testid={testId}
          aria-hidden="true"
          data-state={state}
          className="h-[14px] w-[14px] shrink-0 text-[var(--system-negative-strong)]"
        />
      );
  }
}

export function ToolProgressCardShell({
  state,
  leadingIcon,
  currentStepTitle,
  currentStepInfo,
  headerAnimationKey,
  hideStatusIndicator = false,
  headerActive = false,
  stepCount,
  defaultExpanded = false,
  expanded: controlledExpanded,
  onExpandChange,
  disableExpand = false,
  bare = false,
  children,
  "data-testid": dataTestId = "tool-progress-card-shell",
  statusIndicatorTestId = "tool-progress-card-status-indicator",
  headerActionSlot,
  onHeaderClick,
  headerAriaLabel,
}: ToolProgressCardShellProps) {
  const [uncontrolledExpanded, setUncontrolledExpanded] =
    useState(defaultExpanded);
  const isControlled = controlledExpanded !== undefined;
  const expanded = isControlled ? controlledExpanded : uncontrolledExpanded;
  const reduce = useReducedMotion();

  const handleToggle = (event: MouseEvent<HTMLButtonElement>) => {
    if (onHeaderClick) {
      onHeaderClick(event);
      return;
    }
    if (disableExpand) {
      return;
    }
    const next = !expanded;
    if (!isControlled) {
      setUncontrolledExpanded(next);
    }
    onExpandChange?.(next);
  };

  const transition = reduce
    ? { duration: 0 }
    : {
        duration: 0.25,
        ease: [0.16, 1, 0.3, 1] as [number, number, number, number],
      };

  return (
    <div
      data-testid={dataTestId}
      className={
        bare
          ? "flex w-full flex-col"
          : "flex w-full flex-col rounded-[var(--radius-lg)] border-b border-[var(--border-base)] bg-[var(--surface-overlay)]"
      }
    >
      {(() => {
        // Bare mode hugs its content (the pill sits right after the label,
        // per the left-aligned inline header); boxed mode keeps the
        // full-width `flex-1` cluster with the pill pushed to the right edge.
        const titleCluster = (
          <span
            className={
              bare
                ? "flex min-w-0 items-center gap-1"
                : "flex min-w-0 flex-1 items-center gap-1"
            }
          >
            {hideStatusIndicator || state === "loading" ? null : (
              <AnimatePresence mode="wait" initial={false}>
                <motion.span
                  key={state}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={
                    reduce
                      ? { duration: 0 }
                      : { duration: 0.15, ease: [0.16, 1, 0.3, 1] }
                  }
                  className="inline-flex shrink-0"
                >
                  <StatusIndicator
                    state={state}
                    testId={statusIndicatorTestId}
                  />
                </motion.span>
              </AnimatePresence>
            )}
            {leadingIcon ? (
              <span className="mx-1 flex shrink-0 items-center">
                {leadingIcon}
              </span>
            ) : null}
            <HeaderStepCarousel
              currentStepTitle={currentStepTitle}
              currentStepInfo={currentStepInfo}
              animationKey={headerAnimationKey}
              // Terminal states (complete / denied / error) flush the header
              // throttle so the final `(title, info)` lands in sync with the
              // status-icon swap. Without this, the 400ms min-dwell could
              // leave stale loading-state header text on-screen for up to
              // 400ms after the green check appears.
              bypassDwell={state !== "loading"}
              shimmer={state === "loading"}
              // Bare headers style the primary label to pixel-match the
              // inline `SingleActivity` links (13px medium secondary, flush
              // left) so the transcript's activity affordances all align.
              inline={bare}
            />
          </span>
        );

        const stepCountPill =
          stepCount &&
          !stepCount.startsWith("0 ") &&
          !stepCount.startsWith("1 ") ? (
            <span
              data-testid="tool-progress-card-step-count-pill"
              className="flex shrink-0 items-center rounded-[var(--radius-pill)] bg-[var(--surface-overlay)] px-[6px] py-[4px]"
            >
              <Typography
                variant="body-small-default"
                className="text-[var(--content-tertiary)]"
              >
                {stepCount}
              </Typography>
            </span>
          ) : null;

        const toggleProps = {
          variant: "ghost" as const,
          size: "compact" as const,
          "aria-expanded": onHeaderClick ? undefined : expanded,
          "aria-label":
            headerAriaLabel ?? (expanded ? "Collapse steps" : "Expand steps"),
          onClick: handleToggle,
          disabled: !onHeaderClick && disableExpand,
        };

        // Action-slot layout: the toggle button holds only the title cluster
        // (flex-1), and the action slot + step-count pill share a right-aligned
        // flex container with an 8px (`gap-2`) gap. The slot lives OUTSIDE the
        // toggle <Button> (nested <button>s are invalid HTML) as a real flex
        // sibling rather than an absolutely-positioned overlay, so the stop
        // button and pill align to the right end without fragile pixel offsets.
        if (headerActionSlot) {
          return (
            <div className="flex w-full items-center">
              <Button
                {...toggleProps}
                className={`h-auto min-w-0 flex-1 justify-start gap-2 p-3 ${
                  expanded
                    ? "rounded-tl-[var(--radius-lg)] rounded-b-none"
                    : "rounded-l-[var(--radius-lg)]"
                }`}
              >
                {titleCluster}
              </Button>
              <div
                data-testid="tool-progress-card-action-slot"
                className="flex shrink-0 items-center gap-2 pr-3"
              >
                {headerActionSlot}
                {stepCountPill}
              </div>
            </div>
          );
        }

        return (
          <Button
            {...toggleProps}
            className={
              bare
                ? // Flush-left to match the inline `SingleActivity` link
                  // (which uses `-mx-1.5 px-1.5`): pull the
                  // header 6px left, and cap the width at container + 6px so
                  // a long label still truncates instead of overflowing.
                  // `hover:bg-[var(--surface-hover)]` overrides the ghost
                  // Button's default `--surface-active` hover so the header
                  // shares the exact same translucent surface-hover as the
                  // inline `SingleActivity` (consistent across light/dark).
                  // While this header's panel is open (`headerActive`) or its
                  // body is expanded, that same surface-hover stays painted so
                  // the header reads as the active/open affordance.
                  // `border-0` drops the ghost Button's transparent 1px
                  // border so the label lands at exactly the same x as the
                  // inline `SingleActivity` links (border + px-1.5 − ml-1.5
                  // otherwise leaves it 1px right of flush).
                  `h-auto w-fit min-w-0 max-w-[calc(100%+0.375rem)] justify-start gap-2 rounded-md border-0 px-1.5 py-1.5 -ml-1.5 hover:bg-[var(--surface-hover)]${
                    expanded || headerActive ? " bg-[var(--surface-hover)]" : ""
                  }`
                : `h-auto w-full min-w-0 justify-between gap-2 p-3 ${
                    expanded
                      ? "rounded-t-[var(--radius-lg)] rounded-b-none"
                      : "rounded-[var(--radius-lg)]"
                  }`
            }
          >
            {titleCluster}
            {stepCountPill}
          </Button>
        );
      })()}

      <AnimatePresence initial={false}>
        {expanded && children != null ? (
          <motion.div
            key="expanded-body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={transition}
            className="overflow-hidden"
          >
            <div className="flex flex-col gap-2">
              {/* Boxed mode draws a separator between the header and the body;
                  bare mode flows inline with no divider line. */}
              {bare ? null : (
                <div className="h-px w-full bg-[var(--surface-base)]" />
              )}
              {children}
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
