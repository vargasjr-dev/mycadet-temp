import { create } from "zustand";

import { createSelectors } from "@/utils/create-selectors";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type VoiceRecordingPhase =
  | "idle"
  | "recording"
  | "processing"
  | "done"
  | "error";

export interface VoiceRecordingState {
  /** Current phase of the recording lifecycle. */
  phase: VoiceRecordingPhase;
  /** Error code when `phase === "error"`, `null` otherwise. */
  errorCode: string | null;
  interimTranscript: string;
  /**
   * Smoothed live mic level in the range 0..1 while recording. Published
   * globally so the Electron dictation overlay can mirror the composer
   * waveform without opening a second capture graph.
   */
  audioLevel: number;
  dictationInsertionError: string | null;
  /**
   * Whether a held key opened this microphone rather than a control in the
   * app. Set as the recording starts and kept for as long as it runs, so a
   * consumer that only hears about the recording once it is under way can
   * still tell the two apart: the key itself is up again before a short
   * recording has finished starting.
   */
  hold: boolean;
}

export interface VoiceRecordingActions {
  startRecording: (options?: { hold?: boolean }) => void;
  stopRecording: () => void;
  finalize: () => void;
  fail: (code: string) => void;
  reset: () => void;
  setInterimTranscript: (text: string) => void;
  setAudioLevel: (level: number) => void;
  flagDictationInsertionError: (code: string) => void;
}

export type VoiceRecordingStore = VoiceRecordingState & VoiceRecordingActions;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Duration (ms) that the "done" state is shown before auto-dismissing. */
const DONE_DISMISS_MS = 800;

/** Duration (ms) that the "error" state is shown before auto-dismissing. */
const ERROR_DISMISS_MS = 3000;

let dismissTimer: ReturnType<typeof setTimeout> | null = null;

function clearDismissTimer() {
  if (dismissTimer !== null) {
    clearTimeout(dismissTimer);
    dismissTimer = null;
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

const useVoiceRecordingStoreBase = create<VoiceRecordingStore>()((set) => ({
  phase: "idle",
  errorCode: null,
  interimTranscript: "",
  audioLevel: 0,
  dictationInsertionError: null,
  hold: false,

  startRecording: (options) => {
    clearDismissTimer();
    set({
      phase: "recording",
      errorCode: null,
      interimTranscript: "",
      audioLevel: 0,
      dictationInsertionError: null,
      hold: options?.hold ?? false,
    });
  },

  stopRecording: () => {
    clearDismissTimer();
    set({
      phase: "processing",
      errorCode: null,
      interimTranscript: "",
      audioLevel: 0,
    });
  },

  finalize: () => {
    clearDismissTimer();
    set({ phase: "done", errorCode: null });
    dismissTimer = setTimeout(() => {
      dismissTimer = null;
      set({ phase: "idle", errorCode: null });
    }, DONE_DISMISS_MS);
  },

  fail: (code: string) => {
    clearDismissTimer();
    set({ phase: "error", errorCode: code });
    dismissTimer = setTimeout(() => {
      dismissTimer = null;
      set({ phase: "idle", errorCode: null });
    }, ERROR_DISMISS_MS);
  },

  reset: () => {
    clearDismissTimer();
    set({
      phase: "idle",
      errorCode: null,
      interimTranscript: "",
      audioLevel: 0,
      dictationInsertionError: null,
      hold: false,
    });
  },

  setInterimTranscript: (text: string) => {
    set({ interimTranscript: text });
  },

  setAudioLevel: (level: number) => {
    const clamped = Math.max(0, Math.min(1, level));
    set({ audioLevel: clamped });
  },

  flagDictationInsertionError: (code: string) => {
    set({ dictationInsertionError: code });
  },
}));

export const useVoiceRecordingStore = createSelectors(
  useVoiceRecordingStoreBase,
);
