// Surface state types and the correlated-pair helpers that build/restore
// them. Kept in a standalone module — with only lightweight imports
// (`api/surfaces`, telemetry tag validation, a plain-object guard) — so
// consumers that just need to parse or restore a surface entry (e.g. the
// surface route resolver) don't pull in the heavy `conversation-surfaces`
// dependency graph and create an import cycle.

import {
  coerceSurfaceDataRecord,
  safeParseSurfaceData,
  type SurfaceDataByType,
  type SurfaceType,
} from "../api/surfaces.js";
import { isPlainObject } from "../util/object.js";

/** Action snapshot stored with a surface (style stays a loose string). */
export interface StoredSurfaceAction {
  id: string;
  label: string;
  style?: string;
  data?: Record<string, unknown>;
}

/**
 * A correlated `surfaceType`/`data` pair per surface type. Generic code
 * indexes the map (`SurfaceShowPairMap[K]`) so the compiler keeps the
 * pairing; checking `pair.surfaceType` narrows `pair.data`.
 */
type SurfaceShowPairMap = {
  [K in SurfaceType]: { surfaceType: K; data: SurfaceDataByType[K] };
};

/** Union of all correlated `surfaceType`/`data` pairs. */
export type SurfaceShowPair = SurfaceShowPairMap[SurfaceType];

/** A live or restored surface. Restored data includes client-owned and legacy fields. */
export interface SurfaceStateEntry {
  surfaceType?: string;
  data: Record<string, unknown>;
  title?: string;
  actions?: StoredSurfaceAction[];
}

/** A surface shown during the current turn, tracked for message persistence. */
export interface CurrentTurnSurface {
  surfaceId: string;
  surfaceType: string;
  title?: string;
  data: Record<string, unknown>;
  actions?: StoredSurfaceAction[];
  display?: string;
  persistent?: boolean;
  toolCallId?: string;
  /** Completion stamped before the turn's surface block is persisted. */
  completed?: boolean;
  completionSummary?: string;
}

function surfacePairDecoder<K extends SurfaceType>(surfaceType: K) {
  return (data: unknown, preserveExtraFields: boolean) => {
    const parsed = safeParseSurfaceData(surfaceType, data);
    if (parsed === undefined) {
      return undefined;
    }
    return {
      surfaceType,
      data:
        preserveExtraFields && isPlainObject(data)
          ? { ...data, ...parsed }
          : parsed,
    };
  };
}

const surfacePairDecoders: {
  [K in SurfaceType]: (
    data: unknown,
    preserveExtraFields: boolean,
  ) => SurfaceShowPairMap[K] | undefined;
} = {
  card: surfacePairDecoder("card"),
  channel_setup: surfacePairDecoder("channel_setup"),
  choice: surfacePairDecoder("choice"),
  copy_block: surfacePairDecoder("copy_block"),
  form: surfacePairDecoder("form"),
  list: surfacePairDecoder("list"),
  table: surfacePairDecoder("table"),
  confirmation: surfacePairDecoder("confirmation"),
  dynamic_page: surfacePairDecoder("dynamic_page"),
  file_upload: surfacePairDecoder("file_upload"),
  document_preview: surfacePairDecoder("document_preview"),
  task_preferences: surfacePairDecoder("task_preferences"),
  work_result: surfacePairDecoder("work_result"),
  skill_card: surfacePairDecoder("skill_card"),
  call_summary: surfacePairDecoder("call_summary"),
  visual: surfacePairDecoder("visual"),
  voice_picker: surfacePairDecoder("voice_picker"),
};

export function buildSurfaceShowPair<K extends SurfaceType>(
  surfaceType: K,
  data: unknown,
  preserveExtraFields = false,
): SurfaceShowPairMap[K] | undefined {
  return surfacePairDecoders[surfaceType](data, preserveExtraFields);
}

/**
 * Correlated-pair constructor for surface types whose schemas are total
 * over object inputs (every type except `card`). The throw is unreachable
 * for record payloads; it exists so a schema regression fails loudly
 * instead of rendering the wrong surface.
 */
export function parseShowPairOrThrow<K extends SurfaceType>(
  surfaceType: K,
  data: Record<string, unknown>,
): SurfaceShowPairMap[K] {
  const pair = buildSurfaceShowPair(surfaceType, data);
  if (pair === undefined) {
    throw new Error(
      `ui_show data for "${surfaceType}" failed its canonical schema`,
    );
  }
  return pair;
}

/**
 * Parse a persisted/loose `actions` value into stored actions, dropping
 * entries without a string `id` and `label`. Returns `undefined` for a
 * non-array so an actionless surface stays actionless.
 */
export function parseStoredActions(
  value: unknown,
): StoredSurfaceAction[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.flatMap((action): StoredSurfaceAction[] => {
    if (!isPlainObject(action)) {
      return [];
    }
    const { id, label, style, data } = action;
    if (typeof id !== "string" || typeof label !== "string") {
      return [];
    }
    return [
      {
        id,
        label,
        ...(typeof style === "string" ? { style } : {}),
        ...(isPlainObject(data) ? { data } : {}),
      },
    ];
  });
}

/**
 * Map a persisted `ui_surface` history block to a live `surfaceState` entry.
 * The block is untyped JSON from the messages table: both `surfaceType` and
 * `data` are preserved VERBATIM. Only a missing/blank `surfaceType` falls
 * back to the legacy `dynamic_page` default (for pre-field blocks) — an
 * unknown but non-empty type string (e.g. a newer/custom client-rendered
 * surface) is kept intact so a restart serves the recorded type rather than
 * coercing the client into rendering the wrong surface.
 *
 * `data` is deliberately NOT re-parsed through the canonical schema. The
 * `surfaceState` entry is served to clients (the `GET /v1/surfaces/:id`
 * in-memory fast path, and the `ui_update` merge base), and the canonical
 * schemas are not guaranteed supersets of what a client renderer reads
 * (e.g. `document_preview.content`/`mimeType`, or legacy/pre-schema rows) —
 * schema-parsing here would strip those keys on reload and regress display.
 */
export function restoreSurfaceStateEntry(
  b: Record<string, unknown>,
): SurfaceStateEntry & { surfaceType: string } {
  const surfaceType =
    typeof b.surfaceType === "string" && b.surfaceType.trim().length > 0
      ? b.surfaceType
      : "dynamic_page";
  return {
    surfaceType,
    data: coerceSurfaceDataRecord(b.data),
    title: typeof b.title === "string" ? b.title : undefined,
    actions: parseStoredActions(b.actions),
  };
}
