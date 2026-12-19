import { useEffect, useRef, useState } from "react";

import { getLiveVoicePlaybackProgress } from "@/domains/chat/voice/live-voice/live-voice-store";
import { recordUpdate } from "@/lib/commit-pressure";

/**
 * Ceiling on cursor advancement, in words per second of played audio.
 * Comfortably above real speech (~2–3 words/sec) so the cap never binds while
 * the mapping tracks actual playback; it only clamps the sweep when the
 * fraction maps a short spoken prefix onto a much longer displayed transcript.
 */
const MAX_CURSOR_WORDS_PER_SECOND = 5;

const MAX_SPEECH_WORDS_PER_SECOND = 3.3;

/**
 * Index (into the caller's word segmentation) of the word the TTS playhead is
 * speaking, or `null` while the current response has produced no audio (the
 * caller keeps its default highlight). `wordCount` of 0 idles the loop
 * entirely (the caller passes 0 for an empty or hidden caption).
 */
export function useSpokenWordCursor(wordCount: number): number | null {
  const [index, setIndex] = useState<number | null>(null);
  // Single source of truth for the cursor between renders: always equals the
  // last returned value, serving as both the monotonic floor and the guard
  // that skips the state write when a frame leaves the index unchanged.
  const cursorRef = useRef<number | null>(null);
  // Rate-cap state: playedSeconds at the previous frame, and the fractional
  // word budget accrued from played-audio deltas since the last consumption.
  const prevPlayedRef = useRef<number | null>(null);
  const budgetRef = useRef(0);
  const prevCountRef = useRef(wordCount);

  // Declared before the loop effect so a shrink (transcript cleared for a new
  // response) clears the cursor before the restarted loop reads it. Synced in
  // an effect, not during render (no render-phase ref writes).
  useEffect(() => {
    if (wordCount < prevCountRef.current) {
      cursorRef.current = null;
      prevPlayedRef.current = null;
      budgetRef.current = 0;
      setIndex(null);
    }
    prevCountRef.current = wordCount;
  }, [wordCount]);

  useEffect(() => {
    if (wordCount <= 0) {
      return;
    }
    let raf = 0;
    const tick = () => {
      // `null` progress → hold: `null` for a fresh response, or frozen where
      // speech stopped after a barge-in flush.
      let next = cursorRef.current;
      const progress = getLiveVoicePlaybackProgress();
      if (progress !== null && progress.totalSeconds > 0) {
        const mapped = Math.min(
          Math.floor(
            (progress.playedSeconds / progress.totalSeconds) * wordCount,
          ),
          Math.floor(progress.playedSeconds * MAX_SPEECH_WORDS_PER_SECOND),
        );
        const candidate =
          progress.playedSeconds < progress.totalSeconds &&
          Number.isFinite(mapped)
            ? Math.min(mapped, wordCount - 1)
            : null;
        if (cursorRef.current === null) {
          if (candidate !== null) {
            // Adoption: jump straight to the playhead, uncapped, so a
            // mid-response mount (a caption toggle) syncs instantly. The rate
            // cap applies from here on.
            next = candidate;
            prevPlayedRef.current = progress.playedSeconds;
            budgetRef.current = 0;
          }
        } else {
          let available = budgetRef.current;
          if (prevPlayedRef.current !== null) {
            const playedDelta = progress.playedSeconds - prevPlayedRef.current;
            if (playedDelta > 0) {
              available += playedDelta * MAX_CURSOR_WORDS_PER_SECOND;
            }
          }
          prevPlayedRef.current = progress.playedSeconds;
          const floor = cursorRef.current;
          if (candidate !== null && candidate > floor) {
            const advance = Math.min(candidate - floor, Math.floor(available));
            next = floor + advance;
            available -= advance;
          }
          budgetRef.current = Math.min(available, MAX_CURSOR_WORDS_PER_SECOND);
        }
      }
      if (next !== cursorRef.current) {
        cursorRef.current = next;
        recordUpdate("spoken-word-cursor");
        setIndex(next);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [wordCount]);

  return index;
}
