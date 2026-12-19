import WORKLET_MODULE_URL from "./pcm-downsample-worklet.ts?worker&url";

import {
  createAudioContext,
  getAudioContextCtor,
} from "@/domains/chat/voice/audio-context";
import { LIVE_VOICE_AUDIO_FORMAT } from "@/domains/chat/voice/live-voice/protocol";
import {
  getPreferredInputDeviceId,
  getVoiceInputMediaStream,
  watchPreferredInputDevice,
} from "@/utils/voice-input-device";

// Re-exported for capture consumers (e.g. use-live-voice.ts) so they don't need
// to reach into the protocol module. Canonical definition lives in protocol.ts.

// Matches `use-audio-amplitude.ts` (and the macOS AudioEngineController):
// EMA with alpha 0.5, scaled by 14 and clamped to 1.0.
const AMPLITUDE_SMOOTHING = 0.5;
const AMPLITUDE_SCALE = 14.0;

const WORKLET_PROCESSOR_NAME = "pcm-downsample";

const BATCH_SAMPLES = 800;

/** Reason a capture failed to start, mapped from `getUserMedia` DOMExceptions. */
export type LiveVoiceCaptureError =
  | "unsupported"
  | "permission-denied"
  | "no-device"
  | "device-in-use"
  | "aborted"
  | "unknown";

export type LiveVoiceCaptureResult =
  | { ok: true }
  | { ok: false; error: LiveVoiceCaptureError; cause?: unknown };

export interface LiveVoiceAudioCaptureOptions {
  /** Receives each 16 kHz mono Int16 LE PCM chunk as a transferred buffer. */
  onChunk: (buf: ArrayBuffer) => void;
  /** Receives the smoothed RMS amplitude in [0, 1] for UI / barge-in. */
  onAmplitude?: (amplitude: number) => void;
  onDiagnostic?: (event: string, details: Record<string, unknown>) => void;
}

export function isSupported(): boolean {
  // Safari exposes only the prefixed `webkitAudioContext`; resolve via the same
  // fallback as `createAudioContext` so we don't gate out a supported browser.
  const Ctor = getAudioContextCtor();
  return (
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    !!Ctor &&
    // AudioWorklet is present on a constructed context's `audioWorklet`.
    "audioWorklet" in Ctor.prototype
  );
}

function classifyError(cause: unknown): LiveVoiceCaptureError {
  if (cause instanceof DOMException) {
    switch (cause.name) {
      case "NotAllowedError":
      case "SecurityError":
        return "permission-denied";
      case "NotFoundError":
      case "OverconstrainedError":
        return "no-device";
      case "NotReadableError":
        return "device-in-use";
      case "AbortError":
        return "aborted";
      default:
        return "unknown";
    }
  }
  return "unknown";
}

/**
 * Streaming PCM capture instance. Construct once, then `start()` to open the
 * mic, `stop()` to release the mic + audio graph (re-`start()`able), and
 * `shutdown()` to permanently dispose.
 */
export class LiveVoiceAudioCapture {
  private readonly onChunk: (buf: ArrayBuffer) => void;
  private readonly onAmplitude?: (amplitude: number) => void;
  private readonly onDiagnostic?: LiveVoiceAudioCaptureOptions["onDiagnostic"];
  private unwatchDiagnostics: (() => void) | null = null;

  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private smoothedAmplitude = 0;
  // Batch accumulator for onChunk (see BATCH_SAMPLES). Amplitude metering
  // stays per-quantum; only chunk delivery is coalesced.
  private batch = new Int16Array(BATCH_SAMPLES);
  private batchLength = 0;
  private disposed = false;
  // Incremented by stop()/shutdown() so an in-flight start() can detect that
  // it was cancelled mid-await and fully tear down instead of wiring up a mic
  // that the caller has already asked to release.
  private cancelEpoch = 0;
  // Incremented by every input switch, so a slow getUserMedia for an older
  // pick cannot land after a newer one.
  private switchEpoch = 0;
  private unwatchInput: (() => void) | null = null;

  constructor(options: LiveVoiceAudioCaptureOptions) {
    this.onChunk = options.onChunk;
    this.onAmplitude = options.onAmplitude;
    this.onDiagnostic = options.onDiagnostic;
  }

  async start(): Promise<LiveVoiceCaptureResult> {
    if (this.disposed) {
      return { ok: false, error: "unsupported" };
    }
    if (this.context) {
      return { ok: true };
    }
    if (!isSupported()) {
      return { ok: false, error: "unsupported" };
    }

    // Snapshot the cancel epoch at entry. A stop()/shutdown() that races our
    // awaits bumps the epoch (and/or sets `disposed`); seeing either change
    // means this start() was cancelled and must not leave the mic live.
    const epoch = this.cancelEpoch;
    const cancelled = () => this.disposed || this.cancelEpoch !== epoch;

    let stream: MediaStream;
    try {
      stream = await getVoiceInputMediaStream();
    } catch (cause) {
      return { ok: false, error: classifyError(cause), cause };
    }

    // A concurrent shutdown()/stop() may have raced the await above.
    if (cancelled()) {
      stopTracks(stream);
      return { ok: false, error: "aborted" };
    }
    this.stream = stream;

    try {
      const context = createAudioContext();
      this.context = context;
      await context.audioWorklet.addModule(WORKLET_MODULE_URL);

      if (cancelled()) {
        await this.teardown();
        return { ok: false, error: "aborted" };
      }

      const source = context.createMediaStreamSource(stream);
      const worklet = new AudioWorkletNode(context, WORKLET_PROCESSOR_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: LIVE_VOICE_AUDIO_FORMAT.channels,
      });
      worklet.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
        const buf = event.data;
        this.emitAmplitude(buf);
        this.accumulate(buf);
      };
      source.connect(worklet);

      this.source = source;
      this.worklet = worklet;
      this.watchDiagnostics("capture_started");
      // A microphone picked mid-session (the companion's popover, or
      // Settings) moves the running capture onto it.
      this.unwatchInput = watchPreferredInputDevice(() => {
        void this.switchInput();
      });
      return { ok: true };
    } catch (cause) {
      await this.teardown();
      return { ok: false, error: "unknown", cause };
    }
  }

  /**
   * Move the running capture onto the saved microphone.
   *
   * Opens the new stream before letting go of the old one, and keeps the
   * audio context and worklet, so the session's chunks carry on with no more
   * than the moment the swap takes. A failure to open the new device keeps
   * the old stream running rather than leaving the call without a mic.
   */
  async switchInput(): Promise<void> {
    if (this.context === null || this.worklet === null) {
      return;
    }
    const epoch = this.cancelEpoch;
    const attempt = ++this.switchEpoch;
    let stream: MediaStream;
    try {
      stream = await getVoiceInputMediaStream();
    } catch (cause) {
      this.reportDiagnostic("input_switch_failed", {
        error: classifyError(cause),
      });
      return;
    }
    const context = this.context;
    const worklet = this.worklet;
    if (
      this.disposed ||
      this.cancelEpoch !== epoch ||
      this.switchEpoch !== attempt ||
      context === null ||
      worklet === null
    ) {
      stopTracks(stream);
      return;
    }
    const previousSource = this.source;
    const previousStream = this.stream;
    const source = context.createMediaStreamSource(stream);
    source.connect(worklet);
    this.source = source;
    this.stream = stream;
    this.watchDiagnostics("input_switched");
    previousSource?.disconnect();
    if (previousStream !== null) {
      stopTracks(previousStream);
    }
  }

  /** Releases the mic and audio graph. The instance can be `start()`ed again. */
  async stop(): Promise<void> {
    // Cancel any in-flight start() so a getUserMedia/addModule that resolves
    // after this call tears down instead of attaching the stream/worklet.
    this.cancelEpoch++;
    await this.teardown();
  }

  /** Permanently disposes the capture; subsequent `start()` calls fail. */
  async shutdown(): Promise<void> {
    this.disposed = true;
    this.cancelEpoch++;
    await this.teardown();
  }

  /**
   * Emit any partially-filled batch immediately. Call at a forwarding
   * boundary (push-to-talk release, dictation stop) so the final <50ms of
   * captured speech is not stranded in the accumulator when the consumer
   * closes its gate. Synchronous: onChunk fires before this returns.
   */
  flush(): void {
    if (this.batchLength === 0) {
      return;
    }
    const tail = this.batch.buffer.slice(0, this.batchLength * 2);
    this.batchLength = 0;
    this.onChunk(tail);
  }

  /** Copy a worklet quantum into the batch, emitting each full 50ms frame. */
  private accumulate(buf: ArrayBuffer): void {
    let samples = new Int16Array(buf);
    while (samples.length > 0) {
      const take = Math.min(BATCH_SAMPLES - this.batchLength, samples.length);
      this.batch.set(samples.subarray(0, take), this.batchLength);
      this.batchLength += take;
      samples = samples.subarray(take);
      if (this.batchLength === BATCH_SAMPLES) {
        this.batchLength = 0;
        const full = this.batch;
        this.batch = new Int16Array(BATCH_SAMPLES);
        this.onChunk(full.buffer);
      }
    }
  }

  /** Computes and forwards the smoothed RMS amplitude for a PCM chunk. */
  private emitAmplitude(buf: ArrayBuffer): void {
    if (!this.onAmplitude) {
      return;
    }
    const samples = new Int16Array(buf);
    if (samples.length === 0) {
      return;
    }

    let sumSquares = 0;
    for (let i = 0; i < samples.length; i++) {
      const normalized = samples[i]! / 0x8000;
      sumSquares += normalized * normalized;
    }
    const rawRMS = Math.sqrt(sumSquares / samples.length);
    this.smoothedAmplitude =
      AMPLITUDE_SMOOTHING * rawRMS +
      (1 - AMPLITUDE_SMOOTHING) * this.smoothedAmplitude;
    this.onAmplitude(Math.min(this.smoothedAmplitude * AMPLITUDE_SCALE, 1.0));
  }

  private async teardown(): Promise<void> {
    if (this.stream) {
      this.reportDiagnostic("capture_stopped");
    }
    this.unwatchDiagnostics?.();
    this.unwatchDiagnostics = null;
    // Drop any sub-batch tail: a stopped graph has no forwarding consumer
    // left, and a stale tail must not leak into a later start().
    this.batchLength = 0;
    this.unwatchInput?.();
    this.unwatchInput = null;
    if (this.worklet) {
      this.worklet.port.onmessage = null;
      this.worklet.disconnect();
      this.worklet = null;
    }
    if (this.source) {
      this.source.disconnect();
      this.source = null;
    }
    if (this.stream) {
      stopTracks(this.stream);
      this.stream = null;
    }
    if (this.context) {
      const context = this.context;
      this.context = null;
      await context.close().catch(() => {});
    }
    this.smoothedAmplitude = 0;
  }

  private watchDiagnostics(event: string): void {
    this.unwatchDiagnostics?.();
    this.unwatchDiagnostics = null;
    if (!this.onDiagnostic) {
      return;
    }
    const track = this.stream?.getAudioTracks()[0];
    const context = this.context;
    const report = (event: Event) =>
      this.reportDiagnostic(`capture_${event.type}`);
    for (const name of ["mute", "unmute", "ended"]) {
      track?.addEventListener(name, report);
    }
    context?.addEventListener("statechange", report);
    this.unwatchDiagnostics = () => {
      for (const name of ["mute", "unmute", "ended"]) {
        track?.removeEventListener(name, report);
      }
      context?.removeEventListener("statechange", report);
    };
    this.reportDiagnostic(event);
  }

  private reportDiagnostic(
    event: string,
    details: Record<string, unknown> = {},
  ): void {
    if (!this.onDiagnostic) {
      return;
    }
    try {
      const track = this.stream?.getAudioTracks()[0];
      const settings = track?.getSettings();
      const requestedDevice = getPreferredInputDeviceId();
      this.onDiagnostic(event, {
        ...details,
        inputSelection: requestedDevice ? "explicit" : "system_default",
        requestedDeviceMatched:
          requestedDevice && settings?.deviceId
            ? requestedDevice === settings.deviceId
            : null,
        trackState: track?.readyState ?? null,
        trackMuted: track?.muted ?? null,
        trackEnabled: track?.enabled ?? null,
        trackSampleRate: settings?.sampleRate ?? null,
        channelCount: settings?.channelCount ?? null,
        echoCancellation: settings?.echoCancellation ?? null,
        noiseSuppression: settings?.noiseSuppression ?? null,
        autoGainControl: settings?.autoGainControl ?? null,
        contextSampleRate: this.context?.sampleRate ?? null,
        contextState: this.context?.state ?? null,
        outputSampleRate: LIVE_VOICE_AUDIO_FORMAT.sampleRate,
        batchSamples: BATCH_SAMPLES,
      });
    } catch {
      // Inspecting a device must not interrupt its capture.
    }
  }
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    track.stop();
  }
}
