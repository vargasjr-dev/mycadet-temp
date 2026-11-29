import type { NotificationAvatarMediaType } from "@mycadet/avatar-manifest/notification-avatar";
import type { Resvg as ResvgType } from "@resvg/resvg-js";

import { getLogger } from "../util/logger.js";
import { getObjectProperty } from "../util/object.js";

const log = getLogger("resvg-lazy");

/** Raster formats resvg decodes inside an `<image>` href; anything else renders blank. */
export const RESVG_DECODABLE_TYPES: ReadonlySet<string> = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/gif",
]);

/** Whether a sniffed media type is one resvg can draw into an SVG. */
export function isResvgDecodableType(
  mediaType: string | null,
): mediaType is NotificationAvatarMediaType {
  return mediaType !== null && RESVG_DECODABLE_TYPES.has(mediaType);
}

type ResvgLoadResult =
  | { available: true; Resvg: typeof ResvgType }
  | { available: false; error: Error };

let cached: ResvgLoadResult | undefined;

function isResvgConstructor(value: unknown): value is typeof ResvgType {
  return (
    typeof value === "function" &&
    typeof getObjectProperty(
      getObjectProperty(value, "prototype"),
      "render",
    ) === "function"
  );
}

function loadResvg(): ResvgLoadResult {
  try {
    // Inline require is necessary here: @resvg/resvg-js loads a cloud-specific
    // native .node addon at import time. A top-level import would crash the daemon
    // on startup inside bun --compile binaries where native addons are unavailable.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod: unknown = require("@resvg/resvg-js");
    const Resvg = getObjectProperty(mod, "Resvg");
    if (!isResvgConstructor(Resvg)) {
      throw new TypeError("Invalid Resvg native module");
    }
    return { available: true, Resvg };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    // Log once at warn level (not error) — the daemon should keep running and
    // callers should fall back to a non-native path (ASCII only, or a 503 at
    // the HTTP layer). Emitting at error level would flag every install
    // that skipped the cloud-specific optional dependency as a daemon
    // defect.
    log.warn(
      {
        err: error,
        platform: process.platform,
        arch: process.arch,
        module: `@resvg/resvg-js-${process.platform}-${process.arch}`,
      },
      "Failed to load @resvg/resvg-js native module — avatar PNG rendering will be unavailable. " +
        "The cloud-specific optional dependency is likely missing.",
    );
    return { available: false, error };
  }
}

function getLoadResult(): ResvgLoadResult {
  if (!cached) {
    cached = loadResvg();
  }
  return cached;
}

/**
 * Returns `true` if the native @resvg/resvg-js binding loaded successfully on
 * first access. Callers should check this before calling `getResvg()` and fall
 * back to a non-native path (e.g. ASCII-only rendering, or a 503 at the HTTP
 * layer) when it is `false`.
 *
 * Loading is attempted lazily on first access and the result is cached, so
 * calling this multiple times is cheap and does not re-emit warnings.
 */
export function isResvgAvailable(): boolean {
  return getLoadResult().available;
}

/**
 * Returns the Resvg constructor, loading the native module on first call.
 * Defers the native-addon require so the daemon can start even when the
 * platform-specific binary is unavailable (e.g. inside a bun --compile
 * single-file executable).
 *
 * Throws if the native module could not be loaded. Callers that need to
 * degrade gracefully should check `isResvgAvailable()` first.
 */
export function getResvg(): typeof ResvgType {
  const result = getLoadResult();
  if (!result.available) {
    throw result.error;
  }
  return result.Resvg;
}

/**
 * Test-only hook to reset the cached load result between test cases. Do not
 * call from production code.
 */
export function __resetResvgCacheForTests(): void {
  cached = undefined;
}

/**
 * Test-only hook to force the cached load result to a specific state without
 * exercising the real `require`. Useful for asserting the unavailable path
 * without depending on Bun's module-mock behavior (which re-imports the real
 * module after the factory throws once).
 */
export function __setResvgCacheForTests(result: ResvgLoadResult): void {
  cached = result;
}
