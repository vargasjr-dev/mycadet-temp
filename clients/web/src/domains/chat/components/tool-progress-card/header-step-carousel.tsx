import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { Typography } from "@mycadet/design-library";

import { StreamingShimmerText } from "@/domains/chat/components/streaming-shimmer-text";

/**
 * Minimum dwell time (ms) for each step shown in the header carousel.
 *
 * Without this, fast-arriving streamed updates (Anthropic-native can emit
 * multiple result deltas inside ~100ms) would flash past as a blur. The
 * throttle hook below queues newer values and lands on the latest one
 * once the previous has been on-screen long enough to register.
 */
const HEADER_STEP_MIN_DWELL_MS = 400;

function useThrottledValue<T>(
  value: T,
  minDwellMs: number,
  bypass: boolean,
): T {
  const [displayed, setDisplayed] = useState(value);
  // `null` sentinel = "not yet initialised". Seeded lazily on the first
  // change so the initial render stays pure (no `Date.now()` during render).
  const lastChangeAt = useRef<number | null>(null);
  const pending = useRef<T | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // Same value as on-screen → nothing to schedule.
    if (Object.is(displayed, value)) {
      pending.current = null;
      return;
    }
    if (bypass) {
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      pending.current = null;
      setDisplayed(value);
      lastChangeAt.current = Date.now();
      return;
    }
    pending.current = value;
    const nowMs = Date.now();
    if (lastChangeAt.current === null) {
      lastChangeAt.current = nowMs;
    }
    const elapsed = nowMs - lastChangeAt.current;
    const wait = Math.max(0, minDwellMs - elapsed);
    if (timer.current) {
      clearTimeout(timer.current);
    }
    timer.current = setTimeout(() => {
      if (pending.current !== null) {
        setDisplayed(pending.current);
        lastChangeAt.current = Date.now();
        pending.current = null;
      }
      timer.current = null;
    }, wait);
    return () => {
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, [value, displayed, minDwellMs, bypass]);

  return displayed;
}

export function HeaderStepCarousel({
  currentStepTitle,
  currentStepInfo,
  bypassDwell = false,
  animationKey,
  shimmer = false,
  inline = false,
}: {
  currentStepTitle: string;
  currentStepInfo: ReactNode;
  /**
   * When `true`, skip the 400ms minimum-dwell throttle and apply
   * `(currentStepTitle, currentStepInfo)` immediately on the next effect
   * tick. Used by callers entering a terminal state (e.g. `complete`,
   * `denied`, `error`) so the final header content paints in sync with
   * the status-icon swap instead of trailing it.
   *
   * Loading-state updates should leave this `false` so rapid streamed
   * metadata still coalesces into readable steps.
   */
  bypassDwell?: boolean;
  animationKey?: string;
  shimmer?: boolean;
  inline?: boolean;
}) {
  const reduce = useReducedMotion();
  const tuple = useMemo(
    () => ({ title: currentStepTitle, info: currentStepInfo }),
    [currentStepTitle, currentStepInfo],
  );
  const displayed = useThrottledValue(
    tuple,
    HEADER_STEP_MIN_DWELL_MS,
    bypassDwell,
  );

  const transition = reduce
    ? { duration: 0 }
    : {
        duration: 0.25,
        ease: [0.16, 1, 0.3, 1] as [number, number, number, number],
      };
  const initial = reduce ? { opacity: 0 } : { y: -16, opacity: 0 };
  const animate = reduce ? { opacity: 1 } : { y: 0, opacity: 1 };
  const exit = reduce ? { opacity: 0 } : { y: 16, opacity: 0 };

  const isTextInfo =
    typeof displayed.info === "string" || typeof displayed.info === "number";
  const infoKey = isTextInfo
    ? String(displayed.info)
    : displayed.info == null
      ? ""
      : "node";
  // A caller-supplied `animationKey` pins the transition identity so in-place
  // value updates (e.g. a ticking duration) don't trigger a slide; otherwise
  // the key tracks the content tuple so each new step animates in.
  const key = animationKey ?? `${displayed.title}::${infoKey}`;

  // Pipe separator only renders when there's info to follow it. Empty
  // string, null, and undefined all count as "no info".
  const hasInfo = isTextInfo ? displayed.info !== "" : displayed.info != null;

  const hasTitle = displayed.title.trim() !== "";

  // The sole label grows into the whole row; with info present the info is the
  // grower and the title takes its natural width. Either way the title is
  // bounded, so it ellipsizes rather than running past the trailing controls.
  const titleSizing = hasInfo ? "block min-w-0" : "block min-w-0 flex-1";

  return (
    <AnimatePresence initial={false} mode="popLayout">
      <motion.span
        key={key}
        initial={initial}
        animate={animate}
        exit={exit}
        transition={transition}
        // Header layout: a flex row. Both labels are bounded (min-w-0 +
        // truncate) so neither can overflow the row and overlap the trailing
        // controls, whether the title is a short activity verb ("Reading") or
        // a caller-supplied name (a subagent's task label, an ACP command).
        // The info yields its space first: its `flex-1` basis of 0 gives it a
        // scaled shrink factor of 0, so a deficit falls entirely on the title,
        // which therefore ellipsizes only once the info has nothing left to
        // give.
        className="flex min-w-0 flex-1 items-center gap-1"
      >
        {hasTitle ? (
          inline ? (
            <span
              className={`${titleSizing} truncate text-left text-[13px] font-medium leading-[16px] text-[var(--content-secondary)]`}
            >
              {shimmer ? (
                <StreamingShimmerText>{displayed.title}</StreamingShimmerText>
              ) : (
                displayed.title
              )}
            </span>
          ) : (
            <Typography
              variant="body-medium-default"
              className={`ml-1 ${titleSizing} truncate text-left text-[var(--content-emphasised)]`}
            >
              {shimmer ? (
                <StreamingShimmerText>{displayed.title}</StreamingShimmerText>
              ) : (
                displayed.title
              )}
            </Typography>
          )
        ) : null}
        {hasInfo ? (
          <>
            {hasTitle ? (
              // Vertical rule divider between title and info. A real 14px
              // rule (not a `|` glyph) so its height matches the labels'
              // cap height regardless of font metrics. `ml-1` mirrors the
              // info's own `ml-1` so the divider sits an even 8px
              // (row `gap-1` + 4px margin) from BOTH labels.
              <span
                aria-hidden="true"
                className="ml-1 h-3.5 w-px shrink-0 bg-[var(--border-element)]"
              />
            ) : null}
            {isTextInfo ? (
              inline && !hasTitle ? (
                <span className="block min-w-0 flex-1 truncate text-left text-[13px] font-medium leading-[16px] text-[var(--content-secondary)]">
                  {shimmer && typeof displayed.info === "string" ? (
                    <StreamingShimmerText>
                      {displayed.info}
                    </StreamingShimmerText>
                  ) : (
                    displayed.info
                  )}
                </span>
              ) : (
                <Typography
                  // With a title present, the info is subtext (small, tertiary).
                  // With no title it IS the header label, so it takes the
                  // title's emphasis (medium, emphasised) instead.
                  variant={
                    hasTitle ? "body-small-default" : "body-medium-default"
                  }
                  className={`ml-1 block min-w-0 flex-1 truncate text-left leading-[16px] ${
                    hasTitle
                      ? "text-[var(--content-tertiary)]"
                      : "text-[var(--content-emphasised)]"
                  }`}
                >
                  {/* When the info IS the primary label (title-less headers,
                      e.g. bash), the shimmer applies to it instead. */}
                  {shimmer &&
                  !hasTitle &&
                  typeof displayed.info === "string" ? (
                    <StreamingShimmerText>
                      {displayed.info}
                    </StreamingShimmerText>
                  ) : (
                    displayed.info
                  )}
                </Typography>
              )
            ) : (
              <span className="ml-1 block min-w-0 flex-1">
                {displayed.info}
              </span>
            )}
          </>
        ) : null}
      </motion.span>
    </AnimatePresence>
  );
}
