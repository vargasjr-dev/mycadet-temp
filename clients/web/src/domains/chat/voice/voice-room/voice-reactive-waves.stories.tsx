import type { Meta, StoryObj } from "@storybook/react-vite";
import { useCallback, useEffect, useRef, useState } from "react";

import "@/index.css";

import { BUNDLED_COMPONENTS } from "@/utils/avatar-bundled-components";
import { toneForBg } from "@/utils/avatar-tone";

import { VoiceComposerBar } from "@/domains/chat/components/chat-composer/voice-composer-bar";
import type { LiveVoiceSessionState } from "@/domains/chat/voice/live-voice/live-voice-store";

import {
  VOICE_ROOM_WAVE_PLACEMENT,
  VoiceRoomColorLook,
  resolveVoiceRoomLook,
  type VoiceCaptionEmphasis,
  type VoiceRespondingStyle,
  type VoiceWaveEngine,
} from "./voice-room-eyes";
import type { VoiceAvatarVisual } from "./voice-avatar-state";
import type { VoiceWavePalette, VoiceWaveStyle } from "./voice-listening-waves";
import { VoiceMeshWaves, type VoiceMeshTuning } from "./voice-mesh-waves";

// ---------------------------------------------------------------------------
// Amplitude drivers
// ---------------------------------------------------------------------------

/** How the harness sources the 0–1 amplitude every surface is driven by. */
type Driver = "mic" | "speech" | "ramp" | "silence" | "manual";

/**
 * Match the app's own mic scaling so the harness is honest about levels:
 * `pcm-capture.ts` and `use-audio-amplitude.ts` both take an RMS, smooth it
 * with a 0.5 EMA, and scale by 14 before clamping to 1.
 */
const AMPLITUDE_SMOOTHING = 0.5;
const AMPLITUDE_SCALE = 14.0;

/**
 * A stable `getAmplitude` poll function for the selected driver.
 *
 * Amplitude never flows through React state here, matching every real call
 * site: the value lives in a ref that the surfaces' own rAF loops read. The
 * returned function is referentially stable, so swapping drivers never
 * restarts the consumers' loops.
 */
function useDriver(
  driver: Driver,
  manualAmplitude: number,
): { getAmplitude: () => number; micError: string | null } {
  const ampRef = useRef(0);
  const [micError, setMicError] = useState<string | null>(null);

  // Manual: mirror the slider into the ref.
  useEffect(() => {
    if (driver === "manual") {
      ampRef.current = manualAmplitude;
    }
  }, [driver, manualAmplitude]);

  // Silence: a hard zero, so the resting state can be judged honestly.
  useEffect(() => {
    if (driver === "silence") {
      ampRef.current = 0;
    }
  }, [driver]);

  useEffect(() => {
    if (driver !== "ramp") {
      return;
    }
    let raf = 0;
    const start = performance.now();
    const tick = () => {
      const t = ((performance.now() - start) / 1000) % 6;
      ampRef.current = t < 3 ? t / 3 : (6 - t) / 3;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [driver]);

  useEffect(() => {
    if (driver !== "speech") {
      return;
    }
    let raf = 0;
    const start = performance.now();
    const tick = () => {
      const t = (performance.now() - start) / 1000;
      const syllable = 0.5 + 0.5 * Math.sin(t * 2 * Math.PI * 3.5);
      const phrase = 0.6 + 0.4 * Math.sin(t * 2 * Math.PI * 0.4);
      ampRef.current = Math.min(
        1,
        Math.max(0, syllable * phrase * 0.9 + Math.random() * 0.12),
      );
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [driver]);

  useEffect(() => {
    if (driver !== "mic") {
      return;
    }
    let cancelled = false;
    let raf = 0;
    let stream: MediaStream | null = null;
    let context: AudioContext | null = null;

    const start = async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (error) {
        if (!cancelled) {
          setMicError(
            error instanceof Error ? error.message : "Microphone unavailable",
          );
        }
        return;
      }
      if (cancelled) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      setMicError(null);
      context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      context.createMediaStreamSource(stream).connect(analyser);
      const buffer = new Uint8Array(analyser.frequencyBinCount);
      let smoothed = 0;
      const tick = () => {
        analyser.getByteTimeDomainData(buffer);
        let sum = 0;
        for (const sample of buffer) {
          const centered = sample / 128 - 1;
          sum += centered * centered;
        }
        const rms = Math.sqrt(sum / buffer.length);
        smoothed =
          AMPLITUDE_SMOOTHING * rms + (1 - AMPLITUDE_SMOOTHING) * smoothed;
        ampRef.current = Math.min(smoothed * AMPLITUDE_SCALE, 1);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    };
    void start();

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((track) => track.stop());
      void context?.close();
      ampRef.current = 0;
    };
  }, [driver]);

  return { getAmplitude: useCallback(() => ampRef.current, []), micError };
}

function useBoxSize() {
  const ref = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) {
      return;
    }
    const measure = () => {
      const r = el.getBoundingClientRect();
      setSize({ w: r.width, h: r.height });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, size };
}

function AmplitudeReadout({ getAmplitude }: { getAmplitude: () => number }) {
  const [value, setValue] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setValue(getAmplitude()), 80);
    return () => clearInterval(id);
  }, [getAmplitude]);
  return (
    <div className="flex items-center gap-2 font-mono text-[11px] text-white/50">
      <span className="w-20 tabular-nums">amp {value.toFixed(3)}</span>
      <div className="h-1 w-32 overflow-hidden rounded-full bg-white/10">
        <div
          className="h-full rounded-full bg-white/70"
          style={{ width: `${Math.round(value * 100)}%` }}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Scenes
// ---------------------------------------------------------------------------

interface SceneArgs {
  visual: VoiceAvatarVisual;
  driver: Driver;
  amplitude: number;
  engine: VoiceWaveEngine;
  waveStyle: VoiceWaveStyle;
  wavePalette: VoiceWavePalette;
  colorId: string;
  eyeStyle: string;
  bodyShape: string;
  respondingStyle: VoiceRespondingStyle;
  captionEmphasis: VoiceCaptionEmphasis;
  bandStrength: number;
}

/** The room's color look in a measured frame, driven by the selected source. */
function RoomFrame({
  args,
  getAmplitude,
  className,
  style,
}: {
  args: SceneArgs;
  getAmplitude: () => number;
  className?: string;
  style?: React.CSSProperties;
}) {
  const { ref, size } = useBoxSize();
  const look = resolveVoiceRoomLook(
    BUNDLED_COMPONENTS,
    {
      bodyShape: args.bodyShape,
      eyeStyle: args.eyeStyle,
      color: args.colorId,
    },
    null,
  );
  const tone = look ? toneForBg(look.bgHex) : null;

  // Only `listening` (mic) and `responding` (TTS) are audio-reactive in the
  // real app; silence the driver elsewhere so `thinking` holds steady rather
  // than bobbing to a signal it would never receive.
  const gated = useCallback(
    () =>
      args.visual === "listening" || args.visual === "responding"
        ? getAmplitude()
        : 0,
    [args.visual, getAmplitude],
  );

  return (
    <div
      ref={ref}
      data-theme={tone?.isLight ? "light" : "dark"}
      className={`relative overflow-hidden ${className ?? ""}`}
      style={{
        ...style,
        ["--room-fg" as string]: tone?.fg ?? "#FFFFFF",
        ["--room-fg-muted" as string]: tone?.fgMuted ?? "rgba(255,255,255,0.7)",
        ["--room-wash" as string]: tone?.wash ?? "rgba(255,255,255,0.1)",
      }}
    >
      {look && size.w > 0 ? (
        <VoiceRoomColorLook
          // Remount when the engine or traits change so the entrance replays
          // and the two engines start from the same clean state.
          key={`${args.engine}-${args.colorId}-${args.eyeStyle}-${args.bodyShape}`}
          look={look}
          visual={args.visual}
          getAmplitude={gated}
          waveEngine={args.engine}
          waveStyle={args.waveStyle}
          wavePalette={args.wavePalette}
          // Both voices sit on the floor and are told apart by ink instead
          // (see `BAND_VOICE`); `wavePlacement` still moves the listening band
          // to the ceiling if the split-by-position version is wanted back.
          wavePlacement={VOICE_ROOM_WAVE_PLACEMENT}
          respondingStyle={args.respondingStyle}
          captionEmphasis={args.captionEmphasis}
          eyePlacement="center"
          viewport={size}
        />
      ) : null}
    </div>
  );
}

/** Driver controls + the amplitude read-out, shared by every story. */
function DriverBar({
  driver,
  getAmplitude,
  micError,
}: {
  driver: Driver;
  getAmplitude: () => number;
  micError: string | null;
}) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-4">
      <span className="text-[13px] font-medium text-white/60">
        driver: {driver}
      </span>
      <AmplitudeReadout getAmplitude={getAmplitude} />
      {micError ? (
        <span className="text-[12px] text-red-400">mic: {micError}</span>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Meta
// ---------------------------------------------------------------------------

const VISUALS: VoiceAvatarVisual[] = [
  "idle",
  "listening",
  "thinking",
  "responding",
  "reconnecting",
];

const defaultArgs: SceneArgs = {
  visual: "listening",
  driver: "speech",
  amplitude: 0.5,
  engine: "mesh",
  waveStyle: "fill",
  wavePalette: "tone",
  colorId: "green",
  eyeStyle: BUNDLED_COMPONENTS.eyeStyles[0]?.id ?? "grumpy",
  bodyShape: "blob",
  respondingStyle: "waves",
  captionEmphasis: "hidden",
  bandStrength: 1,
};

const argTypes = {
  visual: { options: VISUALS, control: { type: "select" as const } },
  driver: {
    options: ["speech", "mic", "ramp", "silence", "manual"] satisfies Driver[],
    control: { type: "inline-radio" as const },
    description:
      "mic = your real microphone (prompts for permission); speech = simulated envelope; ramp = a slow 0→1→0 sweep, the one to judge amplitude-responsiveness on; silence = hard zero; manual = the slider.",
  },
  amplitude: {
    control: { type: "range" as const, min: 0, max: 1, step: 0.01 },
    description: "Level for the `manual` driver. Ignored by the others.",
  },
  engine: {
    options: ["reactive", "mesh", "sine"] satisfies VoiceWaveEngine[],
    control: { type: "inline-radio" as const },
    description:
      "reactive = filled band rebuilt per frame from the amplitude history; mesh = the same signal as a woven wireframe sheet; sine = the original fixed silhouette.",
  },
  waveStyle: {
    options: ["fill", "line"] satisfies VoiceWaveStyle[],
    control: { type: "inline-radio" as const },
  },
  wavePalette: {
    options: ["tone", "accent", "aurora"] satisfies VoiceWavePalette[],
    control: { type: "inline-radio" as const },
  },
  colorId: {
    options: BUNDLED_COMPONENTS.colors.map((c) => c.id),
    control: { type: "select" as const },
  },
  eyeStyle: {
    options: BUNDLED_COMPONENTS.eyeStyles.map((e) => e.id),
    control: { type: "select" as const },
  },
  bodyShape: {
    options: BUNDLED_COMPONENTS.bodyShapes.map((b) => b.id),
    control: { type: "select" as const },
  },
  bandStrength: {
    control: { type: "range" as const, min: 0.25, max: 3, step: 0.05 },
    description:
      "Multiplier on the band's opacity ceiling (1 = the designer's 0.4 white / 0.2 black). Only affects the Band Strength story.",
  },
  captionEmphasis: {
    options: ["muted", "hidden", "full"] satisfies VoiceCaptionEmphasis[],
    control: { type: "inline-radio" as const },
    description:
      "How prominent the state caption is while audio flows. Only affects listening/responding - thinking always keeps its caption.",
  },
  respondingStyle: {
    options: [
      "waves",
      "rings",
      "halo",
      "waveform",
      "pulse",
    ] satisfies VoiceRespondingStyle[],
    control: { type: "inline-radio" as const },
    description:
      "waves = the band answering from the floor (the mirror of listening); the rest are the earlier radiate-from-the-eyes sketches.",
  },
};

const meta: Meta<SceneArgs> = {
  title: "Chat/Voice/Reactive Animations",
  parameters: { layout: "fullscreen" },
  args: defaultArgs,
  argTypes,
  decorators: [
    (Story) => (
      <div style={{ padding: 24, background: "#0b0d10", minHeight: "100vh" }}>
        <Story />
      </div>
    ),
  ],
};

export default meta;
type Story = StoryObj<SceneArgs>;

// ---------------------------------------------------------------------------
// Story scenes
//
// Each story renders one of these rather than calling hooks inside `render`:
// a Storybook `render` callback is not a component, so hooks there break the
// rules-of-hooks contract (and would not re-run cleanly on an args change).
// ---------------------------------------------------------------------------

function RoomDesktopScene(args: SceneArgs) {
  const { getAmplitude, micError } = useDriver(args.driver, args.amplitude);
  return (
    <div>
      <DriverBar
        driver={args.driver}
        getAmplitude={getAmplitude}
        micError={micError}
      />
      <RoomFrame
        args={args}
        getAmplitude={getAmplitude}
        className="rounded-xl"
        style={{ height: "min(72vh, 640px)" }}
      />
    </div>
  );
}

function ComposerBarScene(args: SceneArgs) {
  const { getAmplitude, micError } = useDriver(args.driver, args.amplitude);
  // The bar takes a session state, not a visual; map the two audio-bearing
  // visuals onto the states that keep the mic live.
  const state: LiveVoiceSessionState =
    args.visual === "responding" ? "speaking" : "listening";
  const accent =
    BUNDLED_COMPONENTS.colors.find((c) => c.id === args.colorId)?.hex ??
    "#3E9E8A";
  return (
    <div>
      <DriverBar
        driver={args.driver}
        getAmplitude={getAmplitude}
        micError={micError}
      />
      {/* Judged where it ships: above a composer card, not on a bare
          background. The bar paints itself, so the scene hands it the same
          paint the session assistant's avatar would resolve to. */}
      <div className="mx-auto max-w-3xl">
        <VoiceComposerBar
          state={state}
          getAmplitude={getAmplitude}
          getOutputAmplitude={getAmplitude}
          muted={false}
          onToggleMute={() => {}}
          outputMuted={false}
          onToggleOutputMute={() => {}}
          onEnd={() => {}}
          onExpand={() => {}}
          paint={{ bgHex: accent, tone: toneForBg(accent) }}
        />
        <div className="mt-2 rounded-xl border border-white/10 bg-[#1b1e22] px-4 py-3 text-sm text-white/40">
          Message…
        </div>
      </div>
    </div>
  );
}

function RoomMobileScene(args: SceneArgs) {
  const { getAmplitude, micError } = useDriver(args.driver, args.amplitude);
  return (
    <div>
      <DriverBar
        driver={args.driver}
        getAmplitude={getAmplitude}
        micError={micError}
      />
      <div className="flex justify-center">
        <div className="rounded-[44px] border-[10px] border-black bg-black shadow-2xl">
          <RoomFrame
            args={args}
            getAmplitude={getAmplitude}
            className="rounded-[34px]"
            style={{ width: 340, height: 700 }}
          />
        </div>
      </div>
    </div>
  );
}

/** Both engines on one shared amplitude source. */
function EngineComparisonScene(args: SceneArgs) {
  const { getAmplitude, micError } = useDriver(args.driver, args.amplitude);
  return (
    <div>
      <DriverBar
        driver={args.driver}
        getAmplitude={getAmplitude}
        micError={micError}
      />
      <div className="grid gap-4 lg:grid-cols-3">
        {(["reactive", "mesh", "sine"] as const).map((engine) => (
          <div key={engine} className="flex flex-col gap-2">
            <span className="text-[13px] font-medium text-white/60">
              {engine}
              {engine === "sine" ? " (original)" : ""}
            </span>
            <RoomFrame
              args={{ ...args, engine }}
              getAmplitude={getAmplitude}
              className="rounded-xl"
              style={{ height: 420 }}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

/** Every session phase on one driver. */
function StatesScene(args: SceneArgs) {
  const { getAmplitude, micError } = useDriver(args.driver, args.amplitude);
  return (
    <div>
      <DriverBar
        driver={args.driver}
        getAmplitude={getAmplitude}
        micError={micError}
      />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {VISUALS.map((visual) => (
          <div key={visual} className="flex flex-col gap-2">
            <span className="text-[13px] font-medium text-white/60">
              {visual}
            </span>
            <RoomFrame
              args={{ ...args, visual }}
              getAmplitude={getAmplitude}
              className="rounded-xl"
              style={{ height: 320 }}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stories
// ---------------------------------------------------------------------------

export const RoomDesktop: Story = {
  name: "Room - Desktop",
  render: (args) => <RoomDesktopScene {...args} />,
};

export const MinimizedComposerBar: Story = {
  name: "Minimized - Composer Bar",
  render: (args) => <ComposerBarScene {...args} />,
};

export const RoomMobile: Story = {
  name: "Room - Mobile",
  render: (args) => <RoomMobileScene {...args} />,
};

export const EngineComparison: Story = {
  name: "Engine - Reactive vs Mesh vs Sine",
  render: (args) => <EngineComparisonScene {...args} />,
};

export const States: Story = {
  render: (args) => <StatesScene {...args} />,
};

export const MeshShowcase: Story = {
  name: "Mesh - Showcase",
  args: { ...defaultArgs, engine: "mesh", wavePalette: "aurora" },
  render: (args) => <MeshShowcaseScene {...args} />,
};

/** The mesh alone on black, at the scale the reference is judged at. */
function MeshShowcaseScene(args: SceneArgs) {
  const { getAmplitude, micError } = useDriver(args.driver, args.amplitude);
  return (
    <div>
      <DriverBar
        driver={args.driver}
        getAmplitude={getAmplitude}
        micError={micError}
      />
      <div
        className="relative overflow-hidden rounded-xl bg-black"
        style={{
          height: "min(70vh, 620px)",
          ["--avatar-accent" as string]:
            BUNDLED_COMPONENTS.colors.find((c) => c.id === args.colorId)?.hex ??
            "#3E9E8A",
          ["--room-fg" as string]: "#FFFFFF",
        }}
      >
        <VoiceMeshWaves
          getAmplitude={getAmplitude}
          palette={args.wavePalette}
          placement="center"
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Mesh variants
// ---------------------------------------------------------------------------

/**
 * Tuning sketches for the mesh, each pulling on a different reason the default
 * can read as flat. The names describe the intent, not the numbers.
 */
const MESH_PRESETS: {
  name: string;
  note: string;
  tuning: Partial<VoiceMeshTuning>;
}[] = [
  {
    name: "filament (current default)",
    note: "edges almost coincident - the curves part only where the twist pulls them apart",
    tuning: {},
  },
  {
    name: "slack",
    note: "slower drift and broader lobes; the other one the designer liked",
    tuning: { driftSpeed: 0.42, cyclesA: 1.1, cyclesB: 1.9 },
  },
  {
    name: "broad lobes",
    note: "fewer cycles, so the sheet makes big sweeping swells instead of busy ripple",
    tuning: { cyclesA: 0.8, cyclesB: 1.5 },
  },
  {
    name: "hard twist",
    note: "a full turn across depth, so the sheet folds through itself more than once",
    tuning: { depthPhase: Math.PI * 3.1 },
  },
  {
    name: "dense (previous default)",
    note: "edges further apart - starts to read as ruled lines rather than one bundle",
    tuning: { spread: 0.12, displace: 0.4, alphaNear: 0.13 },
  },
  {
    name: "original (46 lines)",
    note: "the first tuning, for reference - a stack of lines, not a folded surface",
    tuning: {
      lines: 46,
      spread: 0.3,
      displace: 0.34,
      alphaFar: 0.07,
      alphaNear: 0.23,
    },
  },
];

/** One mesh preset on black, labelled. */
function MeshPresetCell({
  name,
  note,
  tuning,
  palette,
  getAmplitude,
}: {
  name: string;
  note: string;
  tuning: Partial<VoiceMeshTuning>;
  palette: VoiceWavePalette;
  getAmplitude: () => number;
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[13px] font-medium text-white/70">{name}</span>
      <span className="text-[11px] leading-snug text-white/40">{note}</span>
      <div
        className="relative mt-1 overflow-hidden rounded-lg bg-black"
        style={{ height: 260 }}
      >
        <VoiceMeshWaves
          getAmplitude={getAmplitude}
          palette={palette}
          placement="center"
          tuning={tuning}
        />
      </div>
    </div>
  );
}

function MeshVariantsScene(args: SceneArgs) {
  const { getAmplitude, micError } = useDriver(args.driver, args.amplitude);
  return (
    <div>
      <DriverBar
        driver={args.driver}
        getAmplitude={getAmplitude}
        micError={micError}
      />
      <div className="grid gap-5 lg:grid-cols-2 xl:grid-cols-3">
        {MESH_PRESETS.map((preset) => (
          <MeshPresetCell
            key={preset.name}
            {...preset}
            palette={args.wavePalette}
            getAmplitude={getAmplitude}
          />
        ))}
      </div>
    </div>
  );
}

export const MeshVariants: Story = {
  name: "Mesh - Variants",
  args: { ...defaultArgs, wavePalette: "aurora" },
  render: (args) => <MeshVariantsScene {...args} />,
};

export const TopBottomSplit: Story = {
  name: "Placement - Top / Bottom Split",
  args: { ...defaultArgs, driver: "speech" },
  render: (args) => <TopBottomSplitScene {...args} />,
};

function TopBottomSplitScene(args: SceneArgs) {
  const { getAmplitude, micError } = useDriver(args.driver, args.amplitude);
  return (
    <div>
      <DriverBar
        driver={args.driver}
        getAmplitude={getAmplitude}
        micError={micError}
      />
      <div className="grid gap-4 lg:grid-cols-2">
        {(
          [
            ["listening", "user speaking - band at the ceiling"],
            ["responding", "assistant speaking - band at the floor"],
          ] as const
        ).map(([visual, label]) => (
          <div key={visual} className="flex flex-col gap-2">
            <span className="text-[13px] font-medium text-white/60">
              {label}
            </span>
            <RoomFrame
              args={{ ...args, visual }}
              getAmplitude={getAmplitude}
              className="rounded-xl"
              style={{ height: 520 }}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

export const CaptionEmphasis: Story = {
  name: "Caption - Emphasis",
  args: { ...defaultArgs, visual: "listening" },
  render: (args) => <CaptionEmphasisScene {...args} />,
};

function CaptionEmphasisScene(args: SceneArgs) {
  const { getAmplitude, micError } = useDriver(args.driver, args.amplitude);
  return (
    <div>
      <DriverBar
        driver={args.driver}
        getAmplitude={getAmplitude}
        micError={micError}
      />
      <div className="grid gap-4 lg:grid-cols-3">
        {(["muted", "hidden", "full"] as const).map((captionEmphasis) => (
          <div key={captionEmphasis} className="flex flex-col gap-2">
            <span className="text-[13px] font-medium text-white/60">
              {captionEmphasis}
              {captionEmphasis === "muted" ? " (default)" : ""}
            </span>
            <RoomFrame
              args={{ ...args, captionEmphasis }}
              getAmplitude={getAmplitude}
              className="rounded-xl"
              style={{ height: 460 }}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

export const InkSplit: Story = {
  name: "Placement - Ink Split (both on the floor)",
  args: { ...defaultArgs, driver: "speech" },
  render: (args) => <InkSplitScene {...args} />,
};

function InkSplitScene(args: SceneArgs) {
  const { getAmplitude, micError } = useDriver(args.driver, args.amplitude);
  return (
    <div>
      <DriverBar
        driver={args.driver}
        getAmplitude={getAmplitude}
        micError={micError}
      />
      <div className="grid gap-4 lg:grid-cols-3">
        {(
          [
            ["listening", "user speaking - white, 0.4"],
            ["thinking", "between turns - the floor is empty"],
            ["responding", "assistant speaking - black, 0.2"],
          ] as const
        ).map(([visual, label]) => (
          <div key={visual} className="flex flex-col gap-2">
            <span className="text-[13px] font-medium text-white/60">
              {label}
            </span>
            <RoomFrame
              args={{ ...args, visual }}
              getAmplitude={getAmplitude}
              className="rounded-xl"
              style={{ height: 480 }}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

export const BandStrength: Story = {
  name: "Band - Strength Ladder",
  args: { ...defaultArgs, driver: "speech" },
  render: (args) => <BandStrengthScene {...args} />,
};

const STRENGTHS = [0.5, 1, 1.75, 2.5];

function BandStrengthScene(args: SceneArgs) {
  const { getAmplitude, micError } = useDriver(args.driver, args.amplitude);
  return (
    <div>
      <DriverBar
        driver={args.driver}
        getAmplitude={getAmplitude}
        micError={micError}
      />
      {(
        [
          ["listening", "user - white", 0.4],
          ["responding", "assistant - black", 0.2],
        ] as const
      ).map(([visual, label, base]) => (
        <div key={visual} className="mb-6">
          <div className="mb-2 text-[13px] font-medium text-white/60">
            {label}
          </div>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {STRENGTHS.map((strength) => (
              <div key={strength} className="flex flex-col gap-1">
                <span className="font-mono text-[11px] text-white/45">
                  ×{strength} → {(base * strength).toFixed(2)}
                  {strength === 1 ? "  (designer's)" : ""}
                </span>
                <BandStrengthCell
                  args={args}
                  visual={visual}
                  strength={strength}
                  getAmplitude={getAmplitude}
                />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function BandStrengthCell({
  args,
  visual,
  strength,
  getAmplitude,
}: {
  args: SceneArgs;
  visual: VoiceAvatarVisual;
  strength: number;
  getAmplitude: () => number;
}) {
  return (
    <div
      style={
        {
          "--band-strength": strength,
        } as React.CSSProperties
      }
      className="[&_.voice-listening-waves--mesh]:[opacity:calc(var(--band-presence,0)*var(--band-peak-opacity,1)*var(--band-strength,1))]"
    >
      <RoomFrame
        args={{ ...args, visual }}
        getAmplitude={getAmplitude}
        className="rounded-lg"
        style={{ height: 300 }}
      />
    </div>
  );
}

export const RespondingResponse: Story = {
  name: "Band - Assistant Response Curve",
  args: { ...defaultArgs, driver: "ramp", visual: "responding" },
  render: (args) => <RespondingResponseScene {...args} />,
};

const KNEES = [1, 1.3, 2, 3];

function RespondingResponseScene(args: SceneArgs) {
  const { getAmplitude, micError } = useDriver(args.driver, args.amplitude);
  return (
    <div>
      <DriverBar
        driver={args.driver}
        getAmplitude={getAmplitude}
        micError={micError}
      />
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {KNEES.map((knee) => (
          <div key={knee} className="flex flex-col gap-1">
            <span className="font-mono text-[11px] text-white/45">
              knee {knee.toFixed(1)}
              {knee === 1 ? "  (linear)" : ""}
              {knee === 1.3 ? "  (shipping)" : ""}
              {knee === 3 ? "  (was)" : ""}
            </span>
            <div
              style={{ ["--band-knee" as string]: knee }}
              className="[&_.voice-listening-waves--mesh]:[opacity:calc(min(1,var(--voice-amp,0)*var(--band-knee,1))*var(--band-peak-opacity,1))]"
            >
              <RoomFrame
                args={{ ...args, visual: "responding" }}
                getAmplitude={getAmplitude}
                className="rounded-lg"
                style={{ height: 320 }}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
