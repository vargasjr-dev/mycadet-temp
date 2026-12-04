import { isPlainObject } from "./object.js";
/**
 * Parse JSON without throwing — returns null on failure.
 */
export function parseJsonSafe(text: string | null | undefined): unknown;
export function parseJsonSafe<T>(
  text: string | null | undefined,
  decoder: { parse(value: unknown): T },
): T | null;
export function parseJsonSafe(
  text: string | null | undefined,
  decoder?: { parse(value: unknown): unknown },
): unknown {
  if (text == null) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(text);
    return decoder ? decoder.parse(value) : value;
  } catch {
    return null;
  }
}

/** Parse a JSON object, rejecting other JSON values. */
export function parseJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new SyntaxError("Expected a JSON object");
  }
  return parsed;
}

/** Tolerant JSON parse that returns `{}` for invalid or non-object payloads. */
export function safeParseRecord(raw: string): Record<string, unknown> {
  try {
    return parseJsonRecord(raw);
  } catch {
    return {};
  }
}
