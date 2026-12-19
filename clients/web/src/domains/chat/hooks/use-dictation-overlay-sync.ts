import { useEffect } from "react";

import { formatVoiceError } from "@/domains/chat/utils/chat";
import { useVoiceRecordingStore } from "@/domains/chat/voice/voice-recording-store";
import { setDictationOverlayState } from "@/runtime/dictation-overlay";

export function useDictationOverlaySync({
  suppressed = false,
}: { suppressed?: boolean } = {}): void {
  const phase = useVoiceRecordingStore.use.phase();
  const errorCode = useVoiceRecordingStore.use.errorCode();
  const interim = useVoiceRecordingStore.use.interimTranscript();
  const audioLevel = useVoiceRecordingStore.use.audioLevel();
  const insertionError = useVoiceRecordingStore.use.dictationInsertionError();

  useEffect(() => {
    // Suppressed where another surface is already saying this. Dismissed
    // rather than left alone, so a dictation that begins in the app and is
    // taken over mid-flight does not leave a panel behind.
    if (suppressed) {
      setDictationOverlayState({ kind: "dismiss" });
      return;
    }
    switch (phase) {
      case "recording":
        setDictationOverlayState({
          kind: "recording",
          transcription: interim,
          audioLevel,
        });
        break;
      case "processing":
        setDictationOverlayState({ kind: "processing" });
        break;
      case "done":
        setDictationOverlayState(
          insertionError
            ? { kind: "error", message: formatVoiceError(insertionError) }
            : { kind: "done" },
        );
        break;
      case "error":
        setDictationOverlayState({
          kind: "error",
          message: formatVoiceError(errorCode ?? insertionError ?? "unknown"),
        });
        break;
      case "idle":
        setDictationOverlayState({ kind: "dismiss" });
        break;
    }
  }, [suppressed, phase, interim, audioLevel, errorCode, insertionError]);

  useEffect(() => {
    return () => {
      setDictationOverlayState({ kind: "dismiss" });
    };
  }, []);
}
