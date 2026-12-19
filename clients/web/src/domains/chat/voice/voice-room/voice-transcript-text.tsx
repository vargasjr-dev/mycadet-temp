import { Fragment, useMemo } from "react";
import { motion, useReducedMotion } from "motion/react";

/**
 * Type treatment for the assistant half of the room's caption: the fluid size
 * ramp and the line height its word reveal is tuned against. Lives here rather
 * than at the call site so the room and its stories render the caption at one
 * scale, and a story cannot document a size the app never shows.
 *
 * Pair it with `VOICE_ROOM_TEXT_MEASURE` and left alignment: the reveal adds a
 * word at a time, and centered text re-centers its last line on every arrival,
 * so the words already on screen would shift sideways as speech streams in.
 */
export const VOICE_ASSISTANT_CAPTION_CLASS =
  "break-words text-[clamp(17px,2.5vmin,26px)] leading-relaxed";

/**
 * The exact word segmentation the component renders (whitespace runs collapse,
 * empty tokens drop). Exported so the spoken-word cursor maps audio progress
 * onto the same words the render uses.
 */
export function splitTranscriptWords(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

export function VoiceTranscriptText({
  text,
  color,
  highlightIndex,
}: {
  text: string;
  color?: string;
  highlightIndex?: number;
}) {
  const reduce = useReducedMotion();
  // A caller-supplied `color` flattens the reveal to one tone; otherwise the
  // leading edge reads brighter than the settled words.
  const leadingColor = color ?? "var(--room-fg, var(--content-secondary))";
  const baseColor = color ?? "var(--room-fg-muted, var(--content-tertiary))";
  const words = useMemo(() => splitTranscriptWords(text), [text]);
  const lastIndex = words.length - 1;
  const leadingIndex =
    highlightIndex === undefined
      ? lastIndex
      : Number.isFinite(highlightIndex)
        ? Math.min(Math.max(0, Math.floor(highlightIndex)), lastIndex)
        : 0;

  return (
    <>
      {words.map((word, i) => {
        const leading = i === leadingIndex;
        return (
          <Fragment key={i}>
            <motion.span
              // `max-w-full` + break-anywhere so a single long token (URL, code)
              // wraps within its container instead of overflowing the narrow
              // transcript rail and being clipped.
              className="inline-block max-w-full [overflow-wrap:anywhere]"
              // Marks the word carrying the bright leading-edge tone. The tone
              // itself is the `color` below; the attribute is the observable
              // for tests (happy-dom drops `var()` colors with fallbacks from
              // inline style) and for debugging the spoken-word cursor.
              data-leading={leading || undefined}
              style={{
                color: leading ? leadingColor : baseColor,
                // The leading-edge tone eases back to the base as the next word
                // takes over (the motion entrance below owns transform/opacity).
                transition: "color 0.45s ease",
              }}
              initial={
                reduce ? false : { opacity: 0, y: 5, filter: "blur(2px)" }
              }
              animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
              transition={{ duration: reduce ? 0 : 0.32, ease: "easeOut" }}
            >
              {word}
            </motion.span>
            {i < lastIndex ? " " : null}
          </Fragment>
        );
      })}
    </>
  );
}
