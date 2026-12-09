/**
 * A code well rendering pretty-printed JSON with the mockup's token tints:
 * keys violet, strings green, numbers/booleans orange, punctuation muted.
 * The inspector's request/response wells.
 */

import type { ReactNode } from "react";

import { inspectorColors as c } from "@/domains/chat/inspector/inspector-tokens";

interface JsonWellProps {
  json: unknown;
  ariaLabel: string;
  maxLines?: number;
}

export function JsonWell({
  json,
  ariaLabel,
  maxLines,
}: JsonWellProps): ReactNode {
  const rendered = prettyJson(json);
  const lines = rendered.split("\n");
  const visible =
    maxLines != null && lines.length > maxLines
      ? [...lines.slice(0, maxLines), "…"]
      : lines;

  return (
    <pre
      aria-label={ariaLabel}
      className="overflow-auto rounded-lg font-mono text-[9.5px] leading-[14px]"
      style={{
        background: c.inset,
        border: `1px solid ${c.border}`,
        padding: 12,
        margin: 0,
        color: c.text3,
        maxHeight: maxLines != null ? 14 * visible.length + 24 : undefined,
      }}
    >
      {visible.map((line, index) => (
        <div key={index}>{tintLine(line)}</div>
      ))}
    </pre>
  );
}

function prettyJson(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch {
    return String(value);
  }
}

const STRING_KEY = /^(\s*)("(?:[^"\\]|\\.)*")(\s*:)(.*)$/;
const STRING_VALUE = /^(\s*)(.*)$/;

function tintLine(line: string): ReactNode {
  const keyMatch = STRING_KEY.exec(line);
  if (keyMatch) {
    return (
      <>
        <span>{keyMatch[1]}</span>
        <span style={{ color: c.purple }}>{keyMatch[2]}</span>
        <span>{keyMatch[3]}</span>
        <span>{tintValue(keyMatch[4] ?? "")}</span>
      </>
    );
  }
  const plain = STRING_VALUE.exec(line);
  return (
    <>
      <span>{plain?.[1] ?? line}</span>
      <span>{tintValue(line.slice((plain?.[1] ?? "").length))}</span>
    </>
  );
}

function tintValue(value: string): ReactNode {
  if (!value) {
    return null;
  }
  // Values inherit the mockup tints: quoted strings green, numbers and
  // booleans orange, everything else (braces, commas) muted.
  const parts = value.split(/("(?:[^"\\]|\\.)*")/g);
  return parts.map((part, index) => {
    if (part.startsWith('"')) {
      return (
        <span key={index} style={{ color: c.positive }}>
          {part}
        </span>
      );
    }
    const pieces = part.split(
      /(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\btrue\b|\bfalse\b|\bnull\b)/g,
    );
    return pieces.map((piece, pieceIndex) => {
      const tinted =
        /^-?\d/.test(piece) ||
        piece === "true" ||
        piece === "false" ||
        piece === "null";
      return tinted ? (
        <span key={`${index}-${pieceIndex}`} style={{ color: c.negative }}>
          {piece}
        </span>
      ) : (
        <span key={`${index}-${pieceIndex}`}>{piece}</span>
      );
    });
  });
}
