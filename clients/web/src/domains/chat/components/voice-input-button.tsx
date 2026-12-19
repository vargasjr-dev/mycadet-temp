import { Mic, Square } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useSyncExternalStore,
} from "react";

import {
  startDictationStream,
  type DictationStreamHandle,
} from "@/domains/chat/voice/dictation-stream";
import {
  startNativeDictationPartials,
  transcribeNativeAudioBlob,
  type StopNativeDictationPartials,
} from "@/runtime/native-dictation-partials";
import {
  postSttTranscribe,
  prefersMacosNativeStt,
  type SttFailureReason,
} from "@/domains/chat/voice/stt-api";
import { useVoiceRecordingStore } from "@/domains/chat/voice/voice-recording-store";
import {
  MOBILE_CONTROL_CLASS,
  MOBILE_GHOST_WASH_CLASS,
  MOBILE_GLYPH_CLASS,
  preventPressFocusTransfer,
} from "@/domains/chat/components/chat-composer/composer-mobile-chrome";
import { useIsNativePlatform } from "@/runtime/native-platform";
import { useCadetCommands } from "@/runtime/cadet-commands";
import { getVoiceInputMediaStream } from "@/utils/voice-input-device";
import { isHoldDictation } from "@/utils/voice-key";
import { Button, cn } from "@mycadet/design-library";

const RECORDING_GLYPH_CLASS = "[&_svg]:size-5 touch-mobile:[&_svg]:size-5";

// ---------------------------------------------------------------------------
// MIME type selection
// ---------------------------------------------------------------------------

export function getBestMimeType(): string | null {
  if (typeof MediaRecorder === "undefined") {
    return null;
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/ogg;codecs=opus",
    "audio/mp4",
  ];
  return candidates.find((t) => MediaRecorder.isTypeSupported(t)) ?? null;
}

// ---------------------------------------------------------------------------
// Web Speech API types (fallback recognizer)
// ---------------------------------------------------------------------------

interface SpeechRecognitionAlternative {
  transcript: string;
}

interface SpeechRecognitionResult {
  readonly length: number;
  isFinal: boolean;
  [index: number]: SpeechRecognitionAlternative;
}

interface SpeechRecognitionResultList {
  readonly length: number;
  [index: number]: SpeechRecognitionResult;
}

interface SpeechRecognitionEvent extends Event {
  resultIndex: number;
  results: SpeechRecognitionResultList;
}

interface SpeechRecognitionInstance extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
}

interface SpeechRecognitionConstructor {
  new (): SpeechRecognitionInstance;
}

interface SpeechRecognitionWindow {
  SpeechRecognition?: SpeechRecognitionConstructor;
  webkitSpeechRecognition?: SpeechRecognitionConstructor;
}

export function getSpeechRecognitionCtor(): SpeechRecognitionConstructor | null {
  const w = window as unknown as SpeechRecognitionWindow;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

// ---------------------------------------------------------------------------
// Feature detection
// ---------------------------------------------------------------------------

/**
 * Returns true when the runtime can capture audio for upload to daemon
 * STT.
 *
 * Requires `getUserMedia`, `MediaRecorder`, and a usable MIME type.
 * These are present in modern Chromium/Firefox/Safari and in Capacitor
 * iOS WKWebView (deployment target ≥ 14.5 for `MediaRecorder`). The
 * captured audio is posted to the daemon's STT service, which fans out
 * to the user's configured provider, so the same path serves every
 * webview-based client.
 *
 * Exported for unit testing; prefer the component's own `supported`
 * signal inside React code.
 */
export function isBatchSttSupported(): boolean {
  return (
    typeof MediaRecorder !== "undefined" &&
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    getBestMimeType() !== null
  );
}

// ---------------------------------------------------------------------------
// Error code mapping
// ---------------------------------------------------------------------------

/**
 * Map a structured STT failure reason to the string `onError` code consumed
 * by `formatVoiceError`. Kept as a pure helper so the reason taxonomy can
 * evolve without touching the recording flow.
 */
export function errorCodeForReason(reason: SttFailureReason): string {
  switch (reason) {
    case "config-missing":
      return "stt-not-configured";
    case "audio-rejected":
      return "stt-audio-rejected";
    case "auth-failed":
      return "stt-auth-failed";
    case "rate-limited":
      return "stt-rate-limited";
    case "provider-error":
      return "stt-provider-error";
    case "unavailable":
      return "stt-unavailable";
    case "timeout":
      return "stt-timeout";
    case "network":
      return "network";
    case "aborted":
      return "aborted";
    case "unknown":
    default:
      return "transcription-failed";
  }
}

interface NativeFinalResult {
  text: string | null;
  stopRan: boolean;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface VoiceInputButtonHandle {
  /**
   * Begin a recording. `false` when one could not begin: the button is
   * disabled, the cloud cannot record, or the previous session is still
   * transcribing.
   */
  start: () => boolean;
  stop: () => void;
}

interface VoiceInputButtonProps {
  onTranscript: (text: string) => void | Promise<void>;
  onInterimTranscript?: (text: string) => void;
  onError?: (error: string | null) => void;
  onStreamReady?: (stream: MediaStream | null) => void;
  assistantId?: string | null;
  disabled?: boolean;
  onBeforeStart?: () => boolean | Promise<boolean>;
  renderButton?: boolean;
  /**
   * Render as the mobile composer row's mic: a 40x40 circular control holding
   * a 20px glyph. The composer drives this from the same window-width signal
   * that produces that row, so a phone and a window dragged narrow get the
   * same mic. Off by default, which leaves the `Button` primitive's own sizing
   * in charge.
   */
  mobileRow?: boolean;
  /**
   * Cancel the press that would move focus off the composer's textarea, so the
   * click behind it survives the row's focus gating. Separate from `mobileRow`,
   * which is about chrome: the row's structure follows the window's width, while
   * whether a press carries focus follows the input driving it. The composer
   * owns that compound. See `preventPressFocusTransfer`.
   */
  holdComposerFocus?: boolean;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export const VoiceInputButton = forwardRef<
  VoiceInputButtonHandle,
  VoiceInputButtonProps
>(function VoiceInputButton(
  {
    onTranscript,
    onInterimTranscript,
    onError,
    onStreamReady,
    assistantId,
    disabled = false,
    onBeforeStart,
    renderButton = true,
    mobileRow = false,
    holdComposerFocus = false,
  },
  ref,
) {
  const supported = useSyncExternalStore(
    () => () => {},
    () => isBatchSttSupported(),
    () => false,
  );

  const phase = useVoiceRecordingStore.use.phase();
  const {
    startRecording: vsStartRecording,
    stopRecording: vsStopRecording,
    finalize: vsFinalize,
    fail: vsFail,
    reset: vsReset,
  } = useVoiceRecordingStore.getState();
  const recording = phase === "recording";

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const transcribeAbortRef = useRef<AbortController | null>(null);
  const cancelledStartRef = useRef(false);
  // Guard so recorder.onstop (which always fires after onerror) doesn't
  // overwrite the error state with a vsReset/vsFinalize transition.
  const erroredRef = useRef(false);
  const discardedRef = useRef(false);
  // Wall-clock start of the live recording, for the session breadcrumb's
  // duration (recording time only, not the STT round trip).
  const sessionStartedAtRef = useRef(0);
  const sessionIdRef = useRef(0);

  const speechRecRef = useRef<SpeechRecognitionInstance | null>(null);
  const speechAccumulatorRef = useRef("");

  const dictationStreamRef = useRef<DictationStreamHandle | null>(null);

  const nativePartialsStopRef = useRef<StopNativeDictationPartials | null>(
    null,
  );
  const nativePartialsStartRef =
    useRef<Promise<StopNativeDictationPartials | null> | null>(null);
  const nativePartialsTextRef = useRef("");
  const nativeFinalPromiseRef = useRef<Promise<NativeFinalResult> | null>(null);
  /** The stream's flushed final, from the stop that asked for it. See {@link stopDictationStream}. */
  const streamFinalPromiseRef = useRef<Promise<string | null> | null>(null);

  const streamTranscriptRef = useRef("");

  const onStreamReadyRef = useRef(onStreamReady);
  onStreamReadyRef.current = onStreamReady;

  const onInterimTranscriptRef = useRef(onInterimTranscript);
  onInterimTranscriptRef.current = onInterimTranscript;

  const publishInterim = useCallback((text: string) => {
    useVoiceRecordingStore.getState().setInterimTranscript(text);
    onInterimTranscriptRef.current?.(text);
  }, []);

  const releaseStream = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    onStreamReadyRef.current?.(null);
  }, []);

  const stopSpeechRecognition = useCallback(() => {
    const rec = speechRecRef.current;
    if (rec) {
      try {
        rec.stop();
      } catch {
        // Already stopped.
      }
      speechRecRef.current = null;
    }
  }, []);

  /**
   * Stop the stream and keep what it has left to say.
   *
   * The provider flushes its remaining finals after the stop, so the promise
   * is the complete transcript of the recording, ready about as soon as the
   * keys come up. `null` where there was no live stream to ask.
   */
  const stopDictationStream = useCallback((): Promise<string | null> => {
    const handle = dictationStreamRef.current;
    dictationStreamRef.current = null;
    if (!handle) {
      return streamFinalPromiseRef.current ?? Promise.resolve(null);
    }
    // Kept where `onstop` can find it. The imperative stop runs first and the
    // recorder's own stop event later, and the second caller would otherwise
    // find no handle and take that for no transcript: the flush the first
    // caller asked for, handed to nobody.
    const final = handle.stop();
    streamFinalPromiseRef.current = final;
    return final;
  }, []);

  const stopNativePartials = useCallback(() => {
    // Deliberately leaves nativePartialsTextRef intact: stopRecording runs
    // this before recorder.onstop reads the text as the final-transcript
    // fallback. startRecording resets it for the next session.
    const stop = nativePartialsStopRef.current;
    nativePartialsStopRef.current = null;
    const pendingStart = nativePartialsStartRef.current;
    if (!stop && !pendingStart) {
      return;
    }
    // The promise resolves once the helper's recognizer drains the session
    // (dictation.finalized); recorder.onstop awaits it alongside batch STT.
    const final = stop
      ? Promise.resolve(stop()).then((text) => ({
          text: text ?? null,
          stopRan: true,
        }))
      : pendingStart!.then(async (readyStop) => {
          if (!readyStop) {
            return { text: null, stopRan: false };
          }
          return {
            text: (await readyStop()) ?? null,
            stopRan: true,
          };
        });
    nativeFinalPromiseRef.current = final;
  }, []);

  const startNativePartials = useCallback(() => {
    if (
      !mediaRecorderRef.current ||
      nativePartialsStopRef.current ||
      nativePartialsStartRef.current
    ) {
      console.info(
        "dictation: native partials not started (session ended or already running)",
      );
      return;
    }
    const sessionIdAtStart = sessionIdRef.current;
    let partialCount = 0;
    const startPromise = startNativeDictationPartials(
      (text) => {
        partialCount += 1;
        if (partialCount === 1 || partialCount % 25 === 0) {
          console.info(
            `dictation: native partial #${partialCount} chars=${text.length}`,
          );
        }
        nativePartialsTextRef.current = text;
        if (!dictationStreamRef.current?.isLive()) {
          publishInterim(text);
        }
      },
      { stream: streamRef.current ?? undefined },
    )
      .then((stop) => {
        // The unavailable case logs its reason in native-dictation-partials.
        if (!stop) {
          return null;
        }
        console.info("dictation: native partials running");
        // The session may have ended while the helper call was in flight.
        if (
          !mediaRecorderRef.current ||
          sessionIdRef.current !== sessionIdAtStart
        ) {
          return stop;
        }
        nativePartialsStopRef.current = stop;
        return stop;
      })
      .catch((err) => {
        console.warn("dictation: native partials failed to start", err);
        return null;
      });
    nativePartialsStartRef.current = startPromise;
    void startPromise.finally(() => {
      if (nativePartialsStartRef.current === startPromise) {
        nativePartialsStartRef.current = null;
      }
    });
  }, [publishInterim]);

  const stopRecording = useCallback(() => {
    cancelledStartRef.current = true;
    stopSpeechRecognition();
    void stopDictationStream();
    stopNativePartials();
    const recorder = mediaRecorderRef.current;
    if (!recorder) {
      return;
    }
    if (recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // Already stopped.
      }
    }
    vsStopRecording();
  }, [
    vsStopRecording,
    stopSpeechRecognition,
    stopDictationStream,
    stopNativePartials,
  ]);

  /**
   * Discard the in-flight recording session: stop capture without
   * transcribing or inserting anything. `recorder.onstop` still fires and
   * performs the usual teardown; `discardedRef` makes it skip the STT path.
   */
  const cancelRecording = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    if (!recorder) {
      return;
    }
    discardedRef.current = true;
    stopSpeechRecognition();
    void stopDictationStream();
    stopNativePartials();
    if (recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // Already stopped.
      }
    }
    vsReset();
  }, [stopSpeechRecognition, stopDictationStream, stopNativePartials, vsReset]);

  // Esc during recording discards the partial result. Capture phase so it
  // wins over composer/modal Escape handlers while a recording is live. Two
  // instances can be mounted per window (chat composer + the global
  // push-to-talk fallback) and both see the shared store phase; the
  // recorder-ownership guard keeps the non-recording instance inert.
  useEffect(() => {
    if (!recording) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }
      if (!mediaRecorderRef.current) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      cancelRecording();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [recording, cancelRecording]);

  // The DOM listener above only sees Escape while a Cadet window has
  // focus. During system-wide push-to-talk dictation into another app the
  // Electron escape monitor owns Escape and relays it as a command; the
  // same recorder-ownership guard applies.
  useCadetCommands({
    cancelDictation: () => {
      if (!mediaRecorderRef.current) {
        return;
      }
      cancelRecording();
    },
  });

  useEffect(() => {
    if (disabled && recording) {
      console.info("dictation: button disabled mid-recording, continuing");
    }
  }, [disabled, recording]);

  useEffect(() => {
    return () => {
      transcribeAbortRef.current?.abort();
      stopSpeechRecognition();
      void stopDictationStream();
      stopNativePartials();
      const recorder = mediaRecorderRef.current;
      if (recorder && recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // Ignore.
        }
      }
      releaseStream();
      useVoiceRecordingStore.getState().reset();
    };
  }, [
    releaseStream,
    stopSpeechRecognition,
    stopDictationStream,
    stopNativePartials,
  ]);

  const startRecording = useCallback(async () => {
    if (mediaRecorderRef.current) {
      return;
    }
    cancelledStartRef.current = false;
    discardedRef.current = false;
    const sessionId = ++sessionIdRef.current;
    const nativeSttForced = prefersMacosNativeStt();
    // Whether this dictation was started from the keyboard. A hold is aimed
    // at a cursor in another application, and the wait between the keys
    // coming up and the words landing is the whole experience, so it takes
    // the stream's flushed final instead of uploading the recording again.
    //
    // Captured at the start, like the provider choice above, so a session
    // cannot change what it owes halfway through.
    const holdSession = isHoldDictation();

    if (onBeforeStart) {
      let proceed: boolean;
      try {
        proceed = await onBeforeStart();
      } catch {
        return;
      }
      if (!proceed || cancelledStartRef.current || mediaRecorderRef.current) {
        return;
      }
    }

    const mimeType = getBestMimeType();
    if (!mimeType) {
      onError?.("service-not-allowed");
      vsFail("service-not-allowed");
      return;
    }

    // Start Web Speech API BEFORE getUserMedia so it establishes its audio
    // pipeline first. Starting it after getUserMedia claims the mic causes
    // Chrome to silently starve SpeechRecognition of audio input.
    speechAccumulatorRef.current = "";
    nativePartialsStartRef.current = null;
    nativePartialsTextRef.current = "";
    nativeFinalPromiseRef.current = null;
    streamFinalPromiseRef.current = null;
    streamTranscriptRef.current = "";
    const Ctor = getSpeechRecognitionCtor();
    if (Ctor) {
      try {
        const speechRec = new Ctor();
        speechRec.lang =
          typeof navigator !== "undefined" ? navigator.language : "en-US";
        speechRec.continuous = true;
        speechRec.interimResults = true;
        speechRec.maxAlternatives = 1;

        speechRec.onresult = (event: SpeechRecognitionEvent) => {
          let interim = "";
          let accumulated = "";
          for (let i = 0; i < event.results.length; i += 1) {
            const result = event.results[i];
            if (!result?.[0]) {
              continue;
            }
            if (result.isFinal) {
              accumulated += result[0].transcript;
            } else {
              interim += result[0].transcript;
            }
          }
          speechAccumulatorRef.current = accumulated + interim;
          if (
            !dictationStreamRef.current?.isLive() &&
            !nativePartialsTextRef.current
          ) {
            publishInterim(interim);
          }
        };

        speechRec.onerror = () => {
          speechRecRef.current = null;
        };

        speechRec.onend = () => {
          speechRecRef.current = null;
        };

        speechRec.start();
        speechRecRef.current = speechRec;
      } catch {
      }
    }

    let stream: MediaStream;
    try {
      stream = await getVoiceInputMediaStream();
    } catch (err) {
      stopSpeechRecognition();
      const code =
        err instanceof DOMException && err.name === "NotAllowedError"
          ? "not-allowed"
          : "audio-capture";
      onError?.(code);
      vsFail(code);
      return;
    }

    if (cancelledStartRef.current) {
      stopSpeechRecognition();
      for (const track of stream.getTracks()) {
        track.stop();
      }
      return;
    }

    streamRef.current = stream;
    for (const track of stream.getAudioTracks?.() ?? []) {
      track.onended = () => {
        // Not a user stop: the OS revoked the capture (device unplugged,
        // exclusive-claim contention). MediaRecorder will fire onstop on
        // its own; this line is the field-debuggable distinction.
        console.warn("dictation: audio track ended unexpectedly");
      };
    }
    onStreamReadyRef.current?.(stream);

    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, { mimeType });
    } catch (err) {
      stopSpeechRecognition();
      releaseStream();
      const msg = err instanceof Error ? err.message : "audio-capture";
      onError?.(msg);
      vsFail(msg);
      return;
    }
    mediaRecorderRef.current = recorder;
    chunksRef.current = [];
    erroredRef.current = false;

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) {
        chunksRef.current.push(e.data);
      }
    };

    recorder.onstop = () => {
      mediaRecorderRef.current = null;
      if (useVoiceRecordingStore.getState().phase === "recording") {
        vsStopRecording();
      }
      releaseStream();
      stopSpeechRecognition();
      const pendingStreamFinal = stopDictationStream();
      streamFinalPromiseRef.current = null;
      const streamText = streamTranscriptRef.current;
      const nativePartialText = nativePartialsTextRef.current;
      stopNativePartials();
      const pendingNativeFinal = nativeFinalPromiseRef.current;
      nativeFinalPromiseRef.current = null;
      publishInterim("");

      if (discardedRef.current) {
        discardedRef.current = false;
        chunksRef.current = [];
        speechAccumulatorRef.current = "";
        nativePartialsTextRef.current = "";
        streamTranscriptRef.current = "";
        // Re-assert idle: a stop() racing in between cancelRecording and
        // this handler (e.g. the push-to-talk key-up after Esc) can have
        // moved the store to "processing".
        vsReset();
        return;
      }

      if (erroredRef.current) {
        return;
      }

      const chunks = chunksRef.current;
      chunksRef.current = [];
      const fallbackText = speechAccumulatorRef.current;
      speechAccumulatorRef.current = "";
      // A hold is never empty yet: its stream final is still on its way,
      // and a recording short enough to leave the recorder without a chunk
      // is exactly the one whose only transcript is that final.
      if (
        chunks.length === 0 &&
        !fallbackText &&
        !nativePartialText &&
        !streamText &&
        !pendingNativeFinal &&
        !holdSession
      ) {
        vsReset();
        return;
      }

      const audioBlob =
        chunks.length > 0 ? new Blob(chunks, { type: mimeType }) : null;
      const abortCtrl = new AbortController();
      transcribeAbortRef.current = abortCtrl;

      void (async () => {
        const blobTextPromise: Promise<string | null> = audioBlob
          ? transcribeNativeAudioBlob(audioBlob)
          : Promise.resolve(null);

        let text = "";
        let daemonFailure: SttFailureReason | null = null;

        // A dictation started from the keyboard takes the stream's own
        // final. The audio was already with the provider while the user
        // spoke, so the transcript is complete about as soon as they stop,
        // and it is one transcript of the whole recording from a model that
        // hears the whole recording. Uploading the recording again to get the
        // same answer a second later is the wait this gesture exists to
        // remove.
        //
        // The local recognizer is not the authority here even though it is
        // faster still: it transcribes one utterance at a time and starts
        // over at each pause, so a dictation with a breath in it comes back
        // as its last sentence.
        const finalizeStartedAt = Date.now();
        if (holdSession) {
          const streamFinal = (await pendingStreamFinal)?.trim() ?? "";
          console.info(
            `dictation: stream final chars=${streamFinal.length} waited=${Date.now() - finalizeStartedAt}ms`,
          );
          if (streamFinal) {
            text = streamFinal;
          }
        }

        // Never the upload for a hold. Where the stream produced nothing the
        // local passes below are the fallback, not a second round trip: the
        // upload is the wait this gesture exists to remove, and on a provider
        // that fails slowly it is a wait with nothing at the end of it.
        try {
          if (
            audioBlob &&
            assistantId &&
            !text &&
            !nativeSttForced &&
            !holdSession
          ) {
            if (
              typeof navigator !== "undefined" &&
              navigator.onLine === false
            ) {
              console.info("dictation: skipping batch STT (offline)");
              daemonFailure = "network";
            } else {
              const batchStartedAt = Date.now();
              const result = await postSttTranscribe(
                audioBlob,
                assistantId,
                abortCtrl.signal,
              );
              // The batch upload is the one leg of this with a network in it,
              // and a provider that fails slowly reads exactly like one that
              // succeeds slowly without this.
              console.info(
                `dictation: batch ${result.status} ${result.status === "ok" ? `chars=${result.text.length}` : `reason=${result.reason}${result.httpStatus ? ` http=${result.httpStatus}` : ""}`} took=${Date.now() - batchStartedAt}ms bytes=${audioBlob.size}`,
              );
              if (result.status === "ok") {
                text = result.text.trim();
              } else {
                daemonFailure = result.reason;
              }
            }
          }
        } catch (err) {
          console.warn("VoiceInputButton: STT transcribe threw", err);
          daemonFailure = "unknown";
        }

        let nativeText = nativePartialText;
        let nativeFinalStopRan = false;
        if (pendingNativeFinal) {
          const finalResult = await pendingNativeFinal;
          nativeFinalStopRan = finalResult.stopRan;
          if (finalResult.text) {
            nativeText = finalResult.text;
          }
        }

        if (!text && holdSession && nativeText) {
          text = nativeText;
        }

        let blobText = "";
        if (!text) {
          blobText = (await blobTextPromise) ?? "";
        }

        console.info(
          `dictation: finalize chars=${text.length} blobChars=${blobText.length} nativeChars=${nativeText.length} streamChars=${streamText.length} webChars=${fallbackText.length} failure=${daemonFailure ?? "none"} forcedNative=${nativeSttForced} hold=${holdSession}`,
        );

        if (!text && blobText) {
          text = blobText;
        }
        if (!text && nativeText) {
          text = nativeText;
        }
        if (!text && streamText) {
          text = streamText;
        }
        if (!text && fallbackText) {
          text = fallbackText;
        }

        if (sessionIdRef.current !== sessionId) {
          return;
        }

        try {
          if (text) {
            await onTranscript(text);
          } else if (nativeSttForced && audioBlob) {
            onError?.("native-stt-no-transcript");
            vsFail("native-stt-no-transcript");
            return;
          } else if (daemonFailure && !nativeFinalStopRan) {
            if (daemonFailure === "aborted") {
              vsReset();
              return;
            }
            const code = errorCodeForReason(daemonFailure);
            onError?.(code);
            vsFail(code);
            return;
          } else {
            vsReset();
            return;
          }
        } catch {
        } finally {
          transcribeAbortRef.current = null;
        }
        vsFinalize();
      })();
    };

    recorder.onerror = () => {
      erroredRef.current = true;
      mediaRecorderRef.current = null;
      releaseStream();
      stopSpeechRecognition();
      void stopDictationStream();
      stopNativePartials();
      onError?.("audio-capture");
      vsFail("audio-capture");
    };

    try {
      recorder.start();
      sessionStartedAtRef.current = Date.now();
      // Carried on the store because the key may be up again by now: the
      // flag was read before the awaits above, and the surface that draws
      // this recording reads the store, not the flag.
      vsStartRecording({ hold: holdSession });
      onError?.(null);
    } catch (err) {
      mediaRecorderRef.current = null;
      stopSpeechRecognition();
      releaseStream();
      const msg = err instanceof Error ? err.message : "start-failed";
      onError?.(msg);
      vsFail(msg);
      return;
    }

    void stopDictationStream();
    stopNativePartials();
    // No assistant is no session to mint a token against or an ingress to
    // dial, so there is no stream; the recorder above is unaffected.
    if (!nativeSttForced && assistantId) {
      dictationStreamRef.current = startDictationStream({
        assistantId,
        onPartial: (text) => {
          streamTranscriptRef.current = text;
          publishInterim(text);
        },
      });
    }

    startNativePartials();
  }, [
    assistantId,
    onBeforeStart,
    onError,
    onTranscript,
    publishInterim,
    releaseStream,
    startNativePartials,
    stopSpeechRecognition,
    stopDictationStream,
    stopNativePartials,
    vsStartRecording,
    vsStopRecording,
    vsFail,
    vsFinalize,
    vsReset,
  ]);

  useImperativeHandle(
    ref,
    () => ({
      start: () => {
        if (disabled || !assistantId || !supported) {
          return false;
        }
        // Refuse to start while the previous session is still transcribing.
        // Mirrors the visual `disabled` + `aria-busy` state on the button
        // and prevents push-to-talk from silently dropping the in-flight
        // transcript by incrementing the session id mid-flight.
        if (useVoiceRecordingStore.getState().phase === "processing") {
          return false;
        }
        startRecording();
        return true;
      },
      stop: stopRecording,
    }),
    [assistantId, disabled, startRecording, stopRecording, supported],
  );

  const isNative = useIsNativePlatform();

  if (!renderButton || !supported || !assistantId) {
    return null;
  }

  const processing = phase === "processing";
  const label = processing
    ? "Transcribing in progress"
    : recording
      ? "Stop recording"
      : "Start voice input";

  return (
    <Button
      variant="ghost"
      loading={processing}
      iconOnly={
        recording ? (
          // Rounded-square "stop" glyph, stroked to match the detail-panel
          // stop button and the rest of the icon set. Sized to 20px via
          // `iconOnlyGlyphClassName` below.
          <Square strokeWidth={2} />
        ) : (
          <Mic strokeWidth={2} />
        )
      }
      // Every glyph in the mobile composer row reads at 20px, and the recording
      // "stop" glyph does everywhere per the design. Outside those the mic and
      // loader keep the Button's default icon-only sizing.
      iconOnlyGlyphClassName={
        mobileRow
          ? MOBILE_GLYPH_CLASS
          : recording
            ? RECORDING_GLYPH_CLASS
            : undefined
      }
      // The row sizes its own controls when it owns this one.
      expandOnMobile={!mobileRow}
      // The row this stands in is focus-gated, so the press has to leave the
      // composer's focus alone until the click arrives. Dictation wants it
      // there anyway: the transcript lands in the textarea, which the flow
      // focuses again on its way out.
      onMouseDown={holdComposerFocus ? preventPressFocusTransfer : undefined}
      onClick={() => {
        if (processing) {
          return;
        }
        if (recording) {
          stopRecording();
        } else {
          void startRecording();
        }
      }}
      disabled={disabled || processing}
      aria-label={label}
      aria-pressed={recording}
      title={label}
      className={cn(
        // Tertiary resting tone, matching the composer action row's icons
        // (Figma: New-App 7471-25234). The touch-mobile override beats the
        // ghost icon-only variant's default-tone mobile chrome so mobile
        // matches desktop.
        "[--vbtn-fg:var(--content-tertiary)] touch-mobile:[--vbtn-fg:var(--content-tertiary)]",
        // The press wash comes with the sizing: the primitive paints one for
        // ghost icon-only buttons under `touch-mobile:` alone, which a narrow
        // mouse-driven window never matches.
        mobileRow && cn(MOBILE_CONTROL_CLASS, MOBILE_GHOST_WASH_CLASS),
        isNative && recording && "h-12 w-12 max-md:h-12 max-md:w-12",
      )}
    />
  );
});
