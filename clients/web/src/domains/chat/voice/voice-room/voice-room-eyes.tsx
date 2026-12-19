import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AnimatePresence,
  motion,
  useAnimationControls,
  useReducedMotion,
} from "motion/react";

import { useLayoutViewportSize } from "@/hooks/use-element-size";
import { pathBBox, unionBBox, type BBox } from "@/utils/eye-bbox";
import type { CharacterComponents, CharacterTraits } from "@/types/avatar";

import {
  VoiceListeningWaves,
  type VoiceWavePalette,
  type VoiceWavePlacement,
  type VoiceWaveStyle,
} from "./voice-listening-waves";
import type { VoiceAvatarVisual } from "./voice-avatar-state";
import {
  bodyGrowMotion,
  colorFillMotion,
  eyesEntranceMotion,
  withReducedMotion,
  type VoiceRoomEntrance,
} from "./voice-room-entrance";
import { createAmplitudeSmoother } from "./voice-motion";
import { useReactiveEyes, type VoiceEyeReaction } from "./use-reactive-eyes";
import { VoiceReactiveWaves } from "./voice-reactive-waves";
import { VoiceMeshWaves } from "./voice-mesh-waves";
import {
  VOICE_ROOM_CAPTION_TEXT,
  VOICE_ROOM_LOWER_ZONE_BOTTOM,
} from "./voice-room-layout";

/** Where the eyes come to rest: cut off at the bottom edge, or centered. */
export type VoiceEyePlacement = "bottom" | "center";

/** How much of the bottom-placed eyes sits below the edge at rest. */
const EYE_REST_CUTOFF = 0.25;
const EYE_TARGET_HEIGHT = 0.22;
const EYE_MAX_WIDTH = 0.6;
const EYE_MAX_HEIGHT_PX = 240;
const CURSOR_MAX_X = 4;
const CURSOR_MAX_Y = 3;
const EYE_STATE_SCALE: Record<VoiceAvatarVisual, number> = {
  idle: 0.9,
  listening: 1,
  thinking: 0.62,
  responding: 0.8,
  reconnecting: 0.9,
};
/** How long the eyes take to resize between states. */
const EYE_RESIZE_MS = 500;

const EYE_REACTION: Record<VoiceAvatarVisual, VoiceEyeReaction> = {
  idle: null,
  listening: "listening",
  thinking: null,
  responding: "responding",
  reconnecting: null,
};

export type VoiceWaveEngine = "reactive" | "mesh" | "sine";

/** Draw the listening band with whichever engine the caller selected. */
function WaveBand({
  engine,
  waveStyle,
  color,
  peakOpacity,
  opacityKnee,
  ...props
}: {
  engine: VoiceWaveEngine;
  getAmplitude: () => number;
  waveStyle?: VoiceWaveStyle;
  palette?: VoiceWavePalette;
  placement?: VoiceWavePlacement;
  /** Mesh-only: explicit ink, its opacity ceiling, and how fast that ceiling
   *  is reached. See {@link BAND_VOICE}. */
  color?: string;
  peakOpacity?: number;
  opacityKnee?: number;
}) {
  // The mesh is stroked hairlines by construction, so fill-vs-line does not
  // apply to it; the filled bands in turn take their color from the palette
  // CSS and have nowhere to put an explicit ink.
  if (engine === "mesh") {
    return (
      <VoiceMeshWaves
        {...props}
        color={color}
        peakOpacity={peakOpacity}
        tuning={opacityKnee === undefined ? undefined : { opacityKnee }}
      />
    );
  }
  return engine === "reactive" ? (
    <VoiceReactiveWaves waveStyle={waveStyle} {...props} />
  ) : (
    <VoiceListeningWaves waveStyle={waveStyle} {...props} />
  );
}
/** State caption shown below the eyes, per visual (none for idle / connecting-
 *  side states, which the room's own connect label covers). */
const EYE_STATE_CAPTION: Partial<Record<VoiceAvatarVisual, string>> = {
  listening: "Listening",
  thinking: "Thinking",
  responding: "Speaking",
};
const ENTER_FROM_SIZE = 200;
const ENTER_FROM_CENTER_VH = 40;
/**
 * The room's own dark base, under the color fade (matches the ambient look's
 * deep surface so the first frames read the same for both looks).
 *
 * Exported as the surface any voice surface paints when the assistant has no
 * character color to borrow, which is what `resolveVoiceRoomLook` returning
 * null means: custom-image and "none" avatars. The minimized composer bar
 * shares it so a colorless assistant minimizes into the same deep surface the
 * room shows it on.
 */
export const VOICE_SURFACE_DARK = "#17191C";
const DARK_SURFACE = VOICE_SURFACE_DARK;

export interface VoiceRoomEyeArt {
  paths: { svgPath: string; color: string }[];
  bbox: BBox;
}

export interface VoiceRoomLook {
  /** The avatar color that fills the room. */
  bgHex: string;
  /**
   * The avatar's eye art, sized/framed by its union bounding box. Null for an
   * uploaded-image avatar, which has no eyes: the look then paints the field
   * and the bands, and the room's centered avatar is the centerpiece.
   */
  art: VoiceRoomEyeArt | null;
  /** The avatar's body shape, grown to cover the screen on entrance. */
  body: { svgPath: string; viewBox: { width: number; height: number } } | null;
}

/**
 * The edge both voice bands rise from, in every look. One constant so no
 * surface can put a session's two halves on different edges.
 */
export const VOICE_ROOM_WAVE_PLACEMENT: VoiceWavePlacement = "bottom";

export function resolveVoiceRoomLook(
  components: CharacterComponents | null,
  traits: CharacterTraits | null,
  customImageUrl: string | null,
): VoiceRoomLook | null {
  if (!components) {
    return null;
  }
  if (!traits && customImageUrl) {
    return null;
  }
  const effectiveTraits =
    traits ??
    (components.bodyShapes[0] && components.eyeStyles[0] && components.colors[0]
      ? {
          bodyShape: components.bodyShapes[0].id,
          eyeStyle: components.eyeStyles[0].id,
          color: components.colors[0].id,
        }
      : null);
  if (!effectiveTraits) {
    return null;
  }
  const eyeDef = components.eyeStyles.find(
    (e) => e.id === effectiveTraits.eyeStyle,
  );
  const bgHex = components.colors.find(
    (c) => c.id === effectiveTraits.color,
  )?.hex;
  if (!eyeDef || eyeDef.paths.length === 0 || !bgHex) {
    return null;
  }
  const bbox = unionBBox(eyeDef.paths.map((p) => pathBBox(p.svgPath)));
  // Degenerate art (empty paths) would make the sizing math divide by zero.
  if (bbox.w <= 0 || bbox.h <= 0) {
    return null;
  }
  const bodyDef = components.bodyShapes.find(
    (b) => b.id === effectiveTraits.bodyShape,
  );
  const body =
    bodyDef && bodyDef.viewBox.width > 0 && bodyDef.viewBox.height > 0
      ? { svgPath: bodyDef.svgPath, viewBox: bodyDef.viewBox }
      : null;
  return { bgHex, art: { paths: eyeDef.paths, bbox }, body };
}

/**
 * The same look for an assistant whose avatar is an uploaded image: the field
 * color sampled out of that image, with no eyes and no body to grow. The room
 * keeps drawing its centered avatar over this, so the image is the centerpiece
 * the eyes would otherwise be.
 */
export function voiceRoomImageLook(bgHex: string): VoiceRoomLook {
  return { bgHex, art: null, body: null };
}

function eyeDisplayHeight(art: VoiceRoomEyeArt, w: number, h: number): number {
  const maxEyesW = w * EYE_MAX_WIDTH;
  return Math.min(
    Math.min(w, h) * EYE_TARGET_HEIGHT,
    (maxEyesW * art.bbox.h) / art.bbox.w,
    EYE_MAX_HEIGHT_PX,
  );
}

/**
 * The full color look: dark base, screen-covering body grow, color fade,
 * listening waves, peeking eyes. Mount = session start (the room only mounts
 * once per session), so mounting plays the entrance.
 */
export function VoiceRoomColorLook({
  look,
  visual = "idle",
  getAmplitude,
  getResponseAmplitude,
  respondingStyle = "waves",
  eyePlacement = "center",
  wavePlacement = VOICE_ROOM_WAVE_PLACEMENT,
  wavePalette = "tone",
  waveStyle = "fill",
  showStateCaption = true,
  captionEmphasis = "hidden",
  entryOrigin = null,
  entrance: requestedEntrance = "grow",
  waveEngine = "mesh",
  viewport,
}: {
  look: VoiceRoomLook;
  visual?: VoiceAvatarVisual;
  getAmplitude?: () => number;
  getResponseAmplitude?: () => number;
  /** Which responding-state treatment to show (sketch knob). */
  respondingStyle?: VoiceRespondingStyle;
  eyePlacement?: VoiceEyePlacement;
  wavePlacement?: VoiceWavePlacement;
  wavePalette?: VoiceWavePalette;
  waveStyle?: VoiceWaveStyle;
  showStateCaption?: boolean;
  /** How prominent that caption is while audio flows. See {@link VoiceCaptionEmphasis}. */
  captionEmphasis?: VoiceCaptionEmphasis;
  /** Point the entrance grows from (the tapped control), in ROOM-LOCAL space.
   *  the caller converts from the viewport point it captured. Null → the fixed
   *  room-center origin. Unread when {@link entrance} is `"presented"`. */
  entryOrigin?: { x: number; y: number } | null;
  /** How the look introduces itself. See `voice-room-entrance.ts`. Defaults to
   *  the grow; a surface with an entrance of its own passes `"presented"`. */
  entrance?: VoiceRoomEntrance;
  /** Which wave band to draw. See {@link VoiceWaveEngine}. */
  waveEngine?: VoiceWaveEngine;
  /** The room box to lay out against. The room measures its own panel and
   *  passes it; omitted, this falls back to the window. */
  viewport?: { w: number; h: number };
}) {
  const reduce = useReducedMotion();
  const measured = useLayoutViewportSize();
  const { w, h } = viewport ?? measured;
  const entrance = withReducedMotion(requestedEntrance, reduce === true);

  // Where the entrance grows from: the tapped control's point in room-local
  // space, or the fixed picker-height room center when none was captured (or in
  // Storybook).
  const origin = entryOrigin ?? {
    x: w / 2,
    y: (ENTER_FROM_CENTER_VH / 100) * h,
  };

  const sizeScale = EYE_STATE_SCALE[visual];
  const eyeH = look.art ? eyeDisplayHeight(look.art, w, h) : 0;
  const centeredEyeTop = (h - eyeH) / 2;
  const thinkingEyeBottom =
    centeredEyeTop + eyeH - (eyeH * (1 - EYE_STATE_SCALE.thinking)) / 2;

  const bodyGeometry = useMemo(() => {
    // A degenerate box (a not-yet-laid-out panel, a test renderer that reports
    // no extent) would make `startScale` divide by zero and hand Motion an
    // `Infinity` scale. Skip the body grow rather than animate garbage. The
    // color fill still covers the room.
    if (!look.body || w <= 0 || h <= 0) {
      return null;
    }
    const coverSize = 1.25 * Math.max(w, h);
    const coverH =
      (coverSize * look.body.viewBox.height) / look.body.viewBox.width;
    return {
      coverSize,
      coverH,
      left: (w - coverSize) / 2,
      top: (h - coverH) / 2,
      startScale: ENTER_FROM_SIZE / coverSize,
      startX: origin.x - w / 2,
      startY: origin.y - h / 2,
    };
  }, [look.body, w, h, origin.x, origin.y]);

  return (
    <>
      {/* Dark base, so the grow has something to happen over. */}
      <div
        className="absolute inset-0"
        style={{ backgroundColor: DARK_SURFACE }}
      />

      <motion.div
        className="absolute inset-0"
        style={{ backgroundColor: look.bgHex }}
        {...colorFillMotion(entrance)}
      />

      {look.body && bodyGeometry ? (
        <motion.svg
          aria-hidden="true"
          className="pointer-events-none absolute"
          viewBox={`0 0 ${look.body.viewBox.width} ${look.body.viewBox.height}`}
          width={bodyGeometry.coverSize}
          height={bodyGeometry.coverH}
          style={{
            left: bodyGeometry.left,
            top: bodyGeometry.top,
            transformOrigin: "center",
          }}
          {...bodyGrowMotion(entrance, bodyGeometry)}
        >
          <path d={look.body.svgPath} fill={look.bgHex} />
        </motion.svg>
      ) : null}

      <VoiceRoomVoiceBands
        visual={visual}
        engine={waveEngine}
        getAmplitude={getAmplitude}
        getResponseAmplitude={getResponseAmplitude}
        waveStyle={waveStyle}
        palette={wavePalette}
        placement={wavePlacement}
        respondingStyle={respondingStyle}
        viewport={{ w, h }}
      />

      {/* Thinking is the one beat the bands are silent for, and the dots that
          fill it are placed against the eyes, so they belong to the eyes rather
          than to the shared bands. Their own AnimatePresence: the fade is
          per-layer, so the hand-off reads as the band dissolving out while the
          dots dissolve in. */}
      <AnimatePresence>
        {visual === "thinking" && look.art ? (
          <motion.div
            key="thinking"
            className="pointer-events-none absolute inset-0"
            initial={reduce ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduce ? 0 : 0.3 }}
          >
            <VoiceThinkingIndicator
              viewport={{ w, h }}
              eyesBottom={thinkingEyeBottom}
            />
          </motion.div>
        ) : null}
      </AnimatePresence>

      {look.art ? (
        <VoiceRoomEyes
          art={look.art}
          placement={eyePlacement}
          viewport={{ w, h }}
          entranceOrigin={origin}
          entrance={entrance}
          // The centered eyes never move: they express the state by size.
          sizeScale={sizeScale}
          // Reconnecting: fade the eyes back, presence dimmed while away.
          dimmed={visual === "reconnecting"}
          // Audio reaction on top of the size tween: the eyes widen with the
          // user's mic while listening and pulse with the assistant's own voice
          // while responding, so they stay alive through a turn instead of
          // holding one pose for its whole duration.
          eyeReaction={EYE_REACTION[visual]}
          getAmplitude={
            visual === "responding"
              ? (getResponseAmplitude ?? getAmplitude)
              : getAmplitude
          }
        />
      ) : null}

      {showStateCaption ? (
        <VoiceStateCaption visual={visual} emphasis={captionEmphasis} />
      ) : null}
    </>
  );
}

/**
 * Which ink the bands are drawn in.
 *
 * `voice` is the room's vocabulary: both voices rise from the same edge and are
 * told apart by ink alone, a pale sheet for the user and a dark one for the
 * assistant ({@link BAND_VOICE}). It needs the mid-tone color field a resolved
 * avatar paints to read against.
 *
 * `accent` serves the one surface with no field: the room while the avatar is
 * unresolved, painted near-black, where dark ink is invisible. Both voices ride
 * the avatar tint there and are told apart by the centerpiece instead.
 */
export type VoiceBandInk = "voice" | "accent";

/**
 * The room's two voice bands: the user's mic while `listening`, the
 * assistant's TTS while `responding`, cross-fading as the turn passes between
 * them.
 *
 * Every look draws these, which is the point of them being one component: the
 * bands are the room's account of whose turn it is, and a room that drew them
 * differently would read as a different product.
 */
export function VoiceRoomVoiceBands({
  visual,
  engine = "mesh",
  getAmplitude,
  getResponseAmplitude,
  waveStyle = "fill",
  palette = "tone",
  placement = VOICE_ROOM_WAVE_PLACEMENT,
  respondingStyle = "waves",
  ink = "voice",
  viewport,
}: {
  visual: VoiceAvatarVisual;
  engine?: VoiceWaveEngine;
  /** Mic (input) amplitude source (0-1), drawn as the listening band. */
  getAmplitude?: () => number;
  /** TTS (output) amplitude source (0-1), drawn as the responding band. Falls back to
   *  {@link getAmplitude} when omitted. */
  getResponseAmplitude?: () => number;
  waveStyle?: VoiceWaveStyle;
  palette?: VoiceWavePalette;
  placement?: VoiceWavePlacement;
  /** Sketch knob for the responding beat. See {@link VoiceRespondingStyle}. */
  respondingStyle?: VoiceRespondingStyle;
  /** See {@link VoiceBandInk}. */
  ink?: VoiceBandInk;
  /** The box to size against; falls back to the window when omitted. */
  viewport?: { w: number; h: number };
}) {
  const reduce = useReducedMotion();
  // Only subscribe to the window when the caller has no box of its own: every
  // in-app caller measures and passes one.
  const measured = useLayoutViewportSize(!viewport);
  // The opacity shaping is the band's own dynamics and holds either way; only
  // the explicit ink is dropped, which hands the color back to the palette.
  const voiceInk = ink === "voice";

  return (
    <AnimatePresence>
      {/* The user's voice, gathering at the room's edge while they speak. */}
      {visual === "listening" && getAmplitude ? (
        <motion.div
          key="listening"
          className="pointer-events-none absolute inset-0"
          initial={reduce ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduce ? 0 : 0.3 }}
        >
          <WaveBand
            engine={engine}
            getAmplitude={getAmplitude}
            waveStyle={waveStyle}
            palette={voiceInk ? palette : "accent"}
            placement={placement}
            color={voiceInk ? BAND_VOICE.listening.color : undefined}
            peakOpacity={BAND_VOICE.listening.peakOpacity}
            opacityKnee={BAND_VOICE.listening.opacityKnee}
          />
        </motion.div>
      ) : null}

      {/* The assistant answering, from the same edge in the opposite ink. */}
      {visual === "responding" ? (
        <motion.div
          key="responding"
          className="pointer-events-none absolute inset-0"
          initial={reduce ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduce ? 0 : 0.3 }}
        >
          <VoiceRespondingTreatment
            style={respondingStyle}
            engine={engine}
            getAmplitude={getResponseAmplitude ?? getAmplitude}
            waveStyle={waveStyle}
            wavePlacement={placement}
            wavePalette={voiceInk ? palette : "accent"}
            ink={ink}
            viewport={viewport ?? measured}
          />
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

export type VoiceCaptionEmphasis = "full" | "muted" | "hidden";

/** Scale + opacity applied to the caption per emphasis, while audio flows. */
const CAPTION_EMPHASIS: Record<
  VoiceCaptionEmphasis,
  { scale: number; opacity: number } | null
> = {
  full: { scale: 1, opacity: 1 },
  muted: { scale: 0.72, opacity: 0.55 },
  hidden: null,
};

export const BAND_VOICE = {
  listening: { color: "#FFFFFF", peakOpacity: 0.4, opacityKnee: 3 },
  responding: { color: "#000000", peakOpacity: 0.45, opacityKnee: 1.3 },
} as const;

export function VoiceStateCaption({
  visual,
  emphasis = "hidden",
}: {
  visual: VoiceAvatarVisual;
  emphasis?: VoiceCaptionEmphasis;
}) {
  const reduce = useReducedMotion();
  const label = EYE_STATE_CAPTION[visual];
  const treatment = CAPTION_EMPHASIS[emphasis];
  return (
    <AnimatePresence mode="wait">
      {label && treatment ? (
        <motion.div
          key={label}
          data-testid="voice-state-caption"
          data-emphasis={emphasis}
          aria-hidden="true"
          className="pointer-events-none absolute left-1/2 z-[1] -translate-x-1/2 text-center font-medium tracking-wide text-[var(--room-fg-muted,rgba(255,255,255,0.7))]"
          style={{
            bottom: VOICE_ROOM_LOWER_ZONE_BOTTOM,
            // Scale the type rather than transform the box, so the caption
            // stays on the lower zone's baseline instead of drifting off it.
            fontSize: `calc(${VOICE_ROOM_CAPTION_TEXT} * ${treatment.scale})`,
          }}
          initial={reduce ? false : { opacity: 0, y: 6 }}
          animate={{ opacity: treatment.opacity, y: 0 }}
          exit={reduce ? { opacity: 0 } : { opacity: 0, y: -6 }}
          transition={{ duration: reduce ? 0 : 0.28, ease: "easeOut" }}
        >
          {label}
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

function VoiceThinkingIndicator({
  viewport,
  eyesBottom,
}: {
  viewport: { w: number; h: number };
  eyesBottom: number;
}) {
  const reduce = useReducedMotion();
  // Hang the triad's center a short gap below the eyes' bottom edge. The gap
  // scales with the room box, NOT with the dot size, so the two stay
  // independent. Clamped so it never rides off the bottom of a short frame.
  const top = Math.min(
    viewport.h - 24,
    eyesBottom + 0.06 * Math.min(viewport.w, viewport.h),
  );
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute left-1/2 z-[1] flex -translate-x-1/2 -translate-y-1/2 items-center"
      // Dots are sized in `em` off the caption's own type size, so the triad
      // reads as a peer of the "Thinking" caption below it and the two stay
      // locked to each other at every viewport.
      style={{ top, fontSize: VOICE_ROOM_CAPTION_TEXT, gap: "0.45em" }}
    >
      {[0, 1, 2].map((i) => (
        <motion.span
          key={i}
          className="block rounded-full"
          style={{
            width: "0.5em",
            height: "0.5em",
            backgroundColor: "var(--room-fg, #ffffff)",
          }}
          initial={reduce ? false : { opacity: 0.3, scale: 0.75 }}
          animate={
            reduce
              ? { opacity: 0.6 }
              : { opacity: [0.3, 1, 0.3], scale: [0.75, 1, 0.75] }
          }
          transition={
            reduce
              ? { duration: 0 }
              : {
                  duration: 1.1,
                  repeat: Infinity,
                  ease: "easeInOut",
                  delay: i * 0.18,
                }
          }
        />
      ))}
    </div>
  );
}

export type VoiceRespondingStyle =
  | "waves"
  | "rings"
  | "halo"
  | "waveform"
  | "pulse";

/**
 * Smoothed output-amplitude → `--resp-amp` on a ref, for the responding
 * treatments to read in CSS. Imperative rAF (never React state), mirroring the
 * listening waveform's amplitude loop.
 */
function useRespondingAmp(getAmplitude?: () => number) {
  const ref = useRef<HTMLDivElement | null>(null);
  const getRef = useRef(getAmplitude);
  const reduce = useReducedMotion();
  useEffect(() => {
    getRef.current = getAmplitude;
  }, [getAmplitude]);
  useEffect(() => {
    if (reduce) {
      return;
    }
    const node = ref.current;
    if (!node) {
      return;
    }
    const smoother = createAmplitudeSmoother({ attackMs: 90, releaseMs: 260 });
    let raf = 0;
    let lastTime = performance.now();
    let lastWritten = "";
    const tick = (now: number) => {
      const dt = now - lastTime;
      lastTime = now;
      const get = getRef.current;
      const target = get ? Math.min(1, Math.max(0, get())) : 0;
      const v = smoother.step(target, dt).toFixed(3);
      if (v !== lastWritten) {
        lastWritten = v;
        node.style.setProperty("--resp-amp", v);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [reduce]);
  return ref;
}

function VoiceRespondingTreatment({
  style,
  engine,
  getAmplitude,
  waveStyle,
  wavePlacement,
  wavePalette,
  ink = "voice",
  viewport,
}: {
  style: VoiceRespondingStyle;
  engine: VoiceWaveEngine;
  getAmplitude?: () => number;
  waveStyle: VoiceWaveStyle;
  wavePlacement: VoiceWavePlacement;
  wavePalette: VoiceWavePalette;
  /** See {@link VoiceBandInk}. */
  ink?: VoiceBandInk;
  viewport: { w: number; h: number };
}) {
  const ampRef = useRespondingAmp(getAmplitude);
  const reduce = useReducedMotion();
  // Size against the room box (not `vh`/`vw`, which ignore the Storybook frame
  // and resolve against the window) so proportions match app and Storybook.
  const M = Math.min(viewport.w, viewport.h);

  if (style === "waves") {
    return getAmplitude ? (
      <WaveBand
        engine={engine}
        getAmplitude={getAmplitude}
        waveStyle={waveStyle}
        palette={wavePalette}
        placement={wavePlacement}
        color={ink === "voice" ? BAND_VOICE.responding.color : undefined}
        peakOpacity={BAND_VOICE.responding.peakOpacity}
        opacityKnee={BAND_VOICE.responding.opacityKnee}
      />
    ) : null;
  }

  if (style === "waveform") {
    return getAmplitude ? (
      <WaveBand
        engine={engine}
        getAmplitude={getAmplitude}
        waveStyle={waveStyle}
        palette="tone"
        placement={wavePlacement}
      />
    ) : null;
  }

  if (style === "pulse") {
    // The whole color field lightens gently on speech peaks.
    return (
      <div
        ref={ampRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-0"
        style={{
          backgroundColor: "var(--room-fg, #ffffff)",
          opacity: "calc(var(--resp-amp, 0) * 0.14)",
        }}
      />
    );
  }

  if (style === "halo") {
    // A soft radial bloom behind the eyes, swelling + brightening with speech.
    return (
      <div
        ref={ampRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-0 flex items-center justify-center"
      >
        <div
          // Tint (with iOS-15 rgba fallback) lives in `.voice-responding-halo`;
          // the amplitude-driven size/scale/opacity stay inline.
          className="voice-responding-halo"
          style={{
            width: Math.round(0.9 * M),
            height: Math.round(0.9 * M),
            borderRadius: "9999px",
            transform: "scale(calc(0.8 + var(--resp-amp, 0) * 0.5))",
            opacity: "calc(0.35 + var(--resp-amp, 0) * 0.65)",
            transformOrigin: "center",
          }}
        />
      </div>
    );
  }

  // `rings`: concentric rings expanding outward from the room's center;
  // overall presence scales with the TTS amplitude. A sketch alternative to the
  // shipped band, reachable only from Storybook.
  return (
    <div
      ref={ampRef}
      aria-hidden="true"
      data-testid="voice-responding-rings"
      className="pointer-events-none absolute inset-0 z-0 flex items-center justify-center"
      style={{ opacity: "calc(0.25 + var(--resp-amp, 0) * 0.75)" }}
    >
      {[0, 1, 2].map((i) => (
        <motion.span
          key={i}
          // Border tint (with iOS-15 rgba fallback) lives in
          // `.voice-responding-ring`; the amplitude-driven size stays inline.
          className="voice-responding-ring absolute rounded-full border-2"
          style={{
            width: Math.round(0.5 * M),
            height: Math.round(0.5 * M),
          }}
          initial={reduce ? false : { scale: 0.4, opacity: 0.55 }}
          animate={
            reduce
              ? { opacity: 0.2 }
              : { scale: [0.4, 1.75], opacity: [0.55, 0] }
          }
          transition={
            reduce
              ? { duration: 0 }
              : {
                  duration: 2.4,
                  repeat: Infinity,
                  ease: "easeOut",
                  delay: i * 0.8,
                }
          }
        />
      ))}
    </div>
  );
}

/**
 * Rest position + entrance geometry for the eyes, per placement. The eyes grow
 * from the entry origin (start offset by `origin − restCenter`, scaled down)
 * and settle at rest with a small dip.
 */
function eyeLayout(
  placement: VoiceEyePlacement,
  eyesW: number,
  eyesH: number,
  w: number,
  h: number,
  origin: { x: number; y: number },
): {
  restTop: number;
  startX: number;
  startY: number;
  dipY: number;
} {
  const bottomRestTop = h - (1 - EYE_REST_CUTOFF) * eyesH;
  const restTop = placement === "center" ? (h - eyesH) / 2 : bottomRestTop;
  // Rest center (the eyes are horizontally centered: left = (w − eyesW) / 2).
  const restCenterX = w / 2;
  const restCenterY = restTop + eyesH / 2;
  return {
    restTop,
    startX: origin.x - restCenterX,
    startY: origin.y - restCenterY,
    // A small settle dip below rest as they land.
    dipY: eyesH * 0.12,
  };
}

export function VoiceRoomEyes({
  art,
  viewport,
  placement = "center",
  entranceOrigin,
  entrance: requestedEntrance = "grow",
  sizeScale = 1,
  dimmed = false,
  eyeReaction = null,
  getAmplitude,
}: {
  art: VoiceRoomEyeArt;
  /** The room box the eyes are framed in (the caller's live viewport size). */
  viewport: { w: number; h: number };
  placement?: VoiceEyePlacement;
  /** Room-local point the eyes grow from on entrance. Defaults to room center.
   *  Unread when {@link entrance} is `"presented"`. */
  entranceOrigin?: { x: number; y: number };
  /** How the eyes arrive. See `voice-room-entrance.ts`. */
  entrance?: VoiceRoomEntrance;
  eyeReaction?: VoiceEyeReaction;
  /** Amplitude source (0–1) for {@link eyeReaction}, polled in a rAF loop. */
  getAmplitude?: () => number;
  sizeScale?: number;
  dimmed?: boolean;
}) {
  const reduce = useReducedMotion();
  const { w, h } = viewport;
  const entrance = withReducedMotion(requestedEntrance, reduce === true);
  const playEntrance = entrance === "grow";
  const reactiveRef = useReactiveEyes(eyeReaction, getAmplitude);

  // The parallax offset and the blink are decorative, so both drive the DOM
  // through a ref rather than React state: a pointer-rate or frame-rate
  // updater in the commit stream is what walks React's nested-update counter
  // to its limit. See docs/CONVENTIONS.md, "Keep decorative animation out of
  // the commit stream". The rendered values below stay constant so a re-render
  // never clobbers the imperative write.
  const parallaxRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (reduce) {
      return;
    }
    const onMove = (e: MouseEvent) => {
      const node = parallaxRef.current;
      if (!node) {
        return;
      }
      const x = (e.clientX / window.innerWidth - 0.5) * 2;
      const y = (e.clientY / window.innerHeight - 0.5) * 2;
      node.style.transform = `translate(${x * CURSOR_MAX_X}px, ${y * CURSOR_MAX_Y}px)`;
    };
    window.addEventListener("mousemove", onMove);
    return () => window.removeEventListener("mousemove", onMove);
  }, [reduce]);

  const eyelidsRef = useRef<SVGGElement | null>(null);
  const setBlink = useCallback((closed: boolean) => {
    const node = eyelidsRef.current;
    if (node) {
      node.style.transform = closed ? "scaleY(0.1)" : "scaleY(1)";
    }
  }, []);

  const [entranceDone, setEntranceDone] = useState(!playEntrance);
  useEffect(() => {
    if (reduce || !entranceDone) {
      return;
    }
    let cancelled = false;
    let t: ReturnType<typeof setTimeout>;
    const blink = (next: () => void) => {
      if (cancelled) {
        return;
      }
      setBlink(true);
      t = setTimeout(() => {
        if (cancelled) {
          return;
        }
        setBlink(false);
        t = setTimeout(next, 140);
      }, 140);
    };
    const idle = () => {
      t = setTimeout(() => blink(idle), 2500 + Math.random() * 4000);
    };
    blink(() => blink(idle));
    // Leaving the lids open on teardown keeps a torn-down or re-armed loop
    // from stranding the eyes mid-blink.
    return () => {
      cancelled = true;
      clearTimeout(t);
      setBlink(false);
    };
  }, [reduce, entranceDone, setBlink]);

  // Poke-the-eyes delight: clicking the eyes fires a single blink and a quick
  // springy wobble that settles back. The blink goes through the same
  // `setBlink` the idle loop uses (its own timeout is tracked so rapid clicks
  // don't leak), and the wobble rides a dedicated controls-driven layer so it
  // can't fight the entrance keyframes or the per-state scale tween. Reduced
  // motion keeps the discrete blink and skips the wobble.
  const wobble = useAnimationControls();
  const manualBlinkTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (manualBlinkTimeout.current) {
        clearTimeout(manualBlinkTimeout.current);
      }
    },
    [],
  );
  const reactToClick = useCallback(() => {
    setBlink(true);
    if (manualBlinkTimeout.current) {
      clearTimeout(manualBlinkTimeout.current);
    }
    manualBlinkTimeout.current = setTimeout(() => setBlink(false), 140);
    if (reduce) {
      return;
    }
    void wobble.start({
      scaleX: [1, 1.06, 0.96, 1],
      scaleY: [1, 0.92, 1.04, 1],
      rotate: [0, -2.5, 1.5, 0],
      transition: { duration: 0.5, ease: "easeOut" },
    });
  }, [reduce, wobble, setBlink]);

  const originX = entranceOrigin?.x ?? w / 2;
  const originY = entranceOrigin?.y ?? (ENTER_FROM_CENTER_VH / 100) * h;
  const geometry = useMemo(() => {
    const eyesH = eyeDisplayHeight(art, w, h);
    const eyesW = (eyesH * art.bbox.w) / art.bbox.h;
    const { restTop, startX, startY, dipY } = eyeLayout(
      placement,
      eyesW,
      eyesH,
      w,
      h,
      { x: originX, y: originY },
    );
    return {
      eyesW,
      eyesH,
      left: (w - eyesW) / 2,
      restTop,
      startX,
      startY,
      dipY,
    };
  }, [art, w, h, placement, originX, originY]);

  const cx = art.bbox.x + art.bbox.w / 2;
  const cy = art.bbox.y + art.bbox.h / 2;

  return (
    <motion.div
      aria-hidden="true"
      data-testid="voice-room-eyes"
      className="pointer-events-none absolute"
      style={{
        left: geometry.left,
        top: geometry.restTop,
        width: geometry.eyesW,
        height: geometry.eyesH,
        transformOrigin: "center",
      }}
      {...eyesEntranceMotion(entrance, geometry, entranceDone)}
      onAnimationComplete={() => setEntranceDone(true)}
    >
      <motion.div
        style={{ transformOrigin: "center" }}
        animate={{ scale: sizeScale }}
        transition={
          reduce
            ? { duration: 0 }
            : { duration: EYE_RESIZE_MS / 1000, ease: "easeInOut" }
        }
      >
        {/* The opacity fades the eyes back while reconnecting. */}
        <div
          style={{
            opacity: dimmed ? 0.4 : 1,
            transition: "opacity 0.5s ease",
          }}
        >
          <motion.div
            className="pointer-events-auto cursor-pointer"
            style={{ transformOrigin: "center" }}
            animate={wobble}
            onClick={reactToClick}
          >
            <div
              ref={parallaxRef}
              data-testid="voice-room-eyes-parallax"
              style={{
                transform: "translate(0px, 0px)",
                transition: "transform 0.5s cubic-bezier(0.22, 1, 0.36, 1)",
              }}
            >
              {/* Audio reaction: its own layer so the per-frame amplitude
                  transform composes with the blink squish below and the size
                  tween above instead of overwriting either. */}
              <div
                ref={reactiveRef}
                className="voice-room-eyes-reactive"
                data-eye-reaction={eyeReaction ?? undefined}
              >
                <svg
                  viewBox={`${art.bbox.x} ${art.bbox.y} ${art.bbox.w} ${art.bbox.h}`}
                  width={geometry.eyesW}
                  height={geometry.eyesH}
                  style={{ overflow: "visible", display: "block" }}
                >
                  <g
                    ref={eyelidsRef}
                    style={{
                      transform: "scaleY(1)",
                      transformOrigin: `${cx}px ${cy}px`,
                      transition: "transform 0.14s ease-in-out",
                    }}
                  >
                    {art.paths.map((p, i) => (
                      <path key={i} d={p.svgPath} fill={p.color} />
                    ))}
                  </g>
                </svg>
              </div>
            </div>
          </motion.div>
        </div>
      </motion.div>
    </motion.div>
  );
}
