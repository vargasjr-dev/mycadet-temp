/**
 * The turn timeline — the approved mockup's center column. Turn cards
 * (orange label, right-aligned stats) stack their entry rows: an inset pill
 * with a 2px type-color bar on the left, a letter badge, the title, and a
 * right-aligned mono duration (cost sits left of it on assistant rows).
 *
 * Geometry and colors mirror `designer/scripts/generate-inspector-svg.py`
 * (board 03); values come from `inspector-tokens.ts`.
 */

import type { ReactNode } from "react";

import { t } from "@/i18n";
import { inspectorColors as c } from "@/domains/chat/inspector/inspector-tokens";
import { formatDurationMs, formatTimelineCost } from "./timeline-format";
import type { TimelineRow, TimelineTurn } from "./timeline-model";

const ROW_HEIGHT = 36;
const SELECTED_ASSISTANT_ROW_HEIGHT = 44;
const TURN_CARD_TOP = 52;
const TURN_CARD_BOTTOM_PAD = 16;

/** Badge glyphs — symbols, not copy; kept off JSX literals for the i18n lint. */
const GLYPHS = {
  user: "U",
  tool: "T",
  result: "R",
  assistant: "A",
  thinking: "∗",
  compaction: "C",
  aborted: "✗",
} as const;

interface TurnTimelineProps {
  turns: TimelineTurn[];
  selectedLogId: string | undefined;
  onSelectLog: (logId: string) => void;
}

export function TurnTimeline({
  turns,
  selectedLogId,
  onSelectLog,
}: TurnTimelineProps): ReactNode {
  return (
    <div className="flex flex-col gap-6">
      {turns.map((turn) => (
        <TurnCard
          key={turn.key}
          turn={turn}
          selectedLogId={selectedLogId}
          onSelectLog={onSelectLog}
        />
      ))}
    </div>
  );
}

function TurnCard({
  turn,
  selectedLogId,
  onSelectLog,
}: {
  turn: TimelineTurn;
  selectedLogId: string | undefined;
  onSelectLog: (logId: string) => void;
}): ReactNode {
  return (
    <section
      className="rounded-xl"
      style={{
        background: c.panel,
        border: `1px solid ${c.border}`,
        padding: `${TURN_CARD_TOP - 8}px 16px ${TURN_CARD_BOTTOM_PAD}px 16px`,
      }}
      aria-label={t("chat:inspectPage.turnAria", { index: turn.index })}
    >
      <header className="mb-2 flex items-baseline justify-between gap-3">
        <span
          className="text-[12.5px] font-semibold"
          style={{ color: c.orange }}
        >
          {t("chat:inspectPage.turnLabel", { index: turn.index })}
        </span>
        <span className="font-mono text-[10px]" style={{ color: c.text3 }}>
          {turnStatsLabel(turn)}
        </span>
      </header>
      <div className="flex flex-col gap-2">
        {turn.rows.map((row) => (
          <TimelineRowCard
            key={row.key}
            row={row}
            selected={isRowSelected(row, selectedLogId)}
            onSelectLog={onSelectLog}
          />
        ))}
      </div>
    </section>
  );
}

function isRowSelected(
  row: TimelineRow,
  selectedLogId: string | undefined,
): boolean {
  return "logId" in row && row.logId === selectedLogId;
}

function turnStatsLabel(turn: TimelineTurn): string {
  const parts = [`${turn.stats.calls} calls`];
  if (turn.stats.durationMs != null) {
    parts.push(formatDurationMs(turn.stats.durationMs));
  }
  if (turn.stats.costUsd != null) {
    parts.push(formatTimelineCost(turn.stats.costUsd));
  }
  return parts.join(" · ");
}

interface RowCardProps {
  row: TimelineRow;
  selected: boolean;
  onSelectLog: (logId: string) => void;
}

function TimelineRowCard({
  row,
  selected,
  onSelectLog,
}: RowCardProps): ReactNode {
  switch (row.kind) {
    case "user":
      return <UserRow row={row} />;
    case "tool":
      return (
        <ToolRow row={row} selected={selected} onSelectLog={onSelectLog} />
      );
    case "result":
      return (
        <ResultRow row={row} selected={selected} onSelectLog={onSelectLog} />
      );
    case "assistant":
      return (
        <AssistantRow row={row} selected={selected} onSelectLog={onSelectLog} />
      );
    case "thinking":
      return (
        <ThinkingRow row={row} selected={selected} onSelectLog={onSelectLog} />
      );
    case "compaction":
      return (
        <CompactionRow
          row={row}
          selected={selected}
          onSelectLog={onSelectLog}
        />
      );
    case "aborted":
      return (
        <AbortedRow row={row} selected={selected} onSelectLog={onSelectLog} />
      );
  }
}

/** Rows backed by an LLM log are buttons that drive the detail pane. */
function SelectableRow({
  logId,
  selected,
  onSelectLog,
  height,
  fill,
  accent,
  children,
}: {
  logId: string;
  selected: boolean;
  onSelectLog: (logId: string) => void;
  height: number;
  fill: string;
  accent: string;
  children: ReactNode;
}): ReactNode {
  return (
    <button
      type="button"
      onClick={() => onSelectLog(logId)}
      aria-pressed={selected}
      className="relative flex w-full items-center rounded-lg text-left"
      style={{
        height,
        background: selected ? fill : c.inset,
        border: `1px solid ${selected ? accent : c.border}`,
      }}
    >
      <span
        aria-hidden
        className="absolute left-0 top-0 h-full"
        style={{
          width: 2,
          background: accent,
          borderTopLeftRadius: 8,
          borderBottomLeftRadius: 8,
        }}
      />
      {children}
    </button>
  );
}

function Badge({
  glyph,
  bg,
  fg,
  size = 20,
}: {
  glyph: string;
  bg: string;
  fg: string;
  size?: number;
}): ReactNode {
  return (
    <span
      aria-hidden
      className="flex shrink-0 items-center justify-center font-semibold"
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.25,
        background: bg,
        color: fg,
        fontSize: size * 0.45,
      }}
    >
      {glyph}
    </span>
  );
}

function UserRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "user" }>;
}): ReactNode {
  return (
    <div
      className="relative flex w-full items-center rounded-lg"
      style={{
        height: ROW_HEIGHT,
        background: c.inset,
        border: `1px solid ${c.border}`,
      }}
    >
      <TypeBar accent={c.border} />
      <span className="flex items-center gap-3 pl-3">
        <Badge glyph={GLYPHS.user} bg={c.active} fg={c.text} />
        <span
          className="truncate text-[11.5px] font-medium"
          style={{ color: c.text }}
        >
          {row.text || t("chat:inspectPage.emptyMessage")}
        </span>
      </span>
    </div>
  );
}

function TypeBar({ accent }: { accent: string }): ReactNode {
  return (
    <span
      aria-hidden
      className="absolute left-0 top-0 h-full"
      style={{
        width: 2,
        background: accent,
        borderTopLeftRadius: 8,
        borderBottomLeftRadius: 8,
      }}
    />
  );
}

function ToolRow({
  row,
  selected,
  onSelectLog,
}: {
  row: Extract<TimelineRow, { kind: "tool" }>;
  selected: boolean;
  onSelectLog: (logId: string) => void;
}): ReactNode {
  if (row.logId == null) {
    return (
      <StaticRow accent={c.purple} height={ROW_HEIGHT}>
        <Badge glyph={GLYPHS.tool} bg={c.purpleWeak} fg={c.purple} />
        <span
          className="truncate text-[11.5px] font-semibold"
          style={{ color: c.purple }}
        >
          {t("chat:inspectPage.rowTool", { name: row.name })}
        </span>
        <RightDuration durationMs={row.durationMs} />
      </StaticRow>
    );
  }
  return (
    <SelectableRow
      logId={row.logId}
      selected={selected}
      onSelectLog={onSelectLog}
      height={ROW_HEIGHT}
      fill={c.inset}
      accent={c.purple}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3 pl-3">
        <Badge glyph={GLYPHS.tool} bg={c.purpleWeak} fg={c.purple} />
        <span
          className="truncate text-[11.5px] font-semibold"
          style={{ color: c.purple }}
        >
          {t("chat:inspectPage.rowTool", { name: row.name })}
        </span>
      </span>
      <RightDuration durationMs={row.durationMs} />
    </SelectableRow>
  );
}

function ResultRow({
  row,
  selected,
  onSelectLog,
}: {
  row: Extract<TimelineRow, { kind: "result" }>;
  selected: boolean;
  onSelectLog: (logId: string) => void;
}): ReactNode {
  const body = (
    <>
      <span className="flex min-w-0 flex-1 items-center gap-3 pl-3">
        <Badge glyph={GLYPHS.result} bg={c.positiveWeak} fg={c.positive} />
        <span className="truncate text-[11.5px]" style={{ color: c.positive }}>
          {row.isError
            ? t("chat:inspectPage.rowResultError")
            : t("chat:inspectPage.rowResult")}
        </span>
      </span>
      <RightDuration durationMs={row.durationMs} />
    </>
  );
  if (row.logId == null) {
    return (
      <StaticRow accent={c.positive} height={ROW_HEIGHT}>
        {body}
      </StaticRow>
    );
  }
  return (
    <SelectableRow
      logId={row.logId}
      selected={selected}
      onSelectLog={onSelectLog}
      height={ROW_HEIGHT}
      fill={c.inset}
      accent={c.positive}
    >
      {body}
    </SelectableRow>
  );
}

function RightDuration({
  durationMs,
}: {
  durationMs: number | null;
}): ReactNode {
  return (
    <span className="pr-3 font-mono text-[10px]" style={{ color: c.text3 }}>
      {formatDurationMs(durationMs)}
    </span>
  );
}

function StaticRow({
  accent,
  height,
  children,
}: {
  accent: string;
  height: number;
  children: ReactNode;
}): ReactNode {
  return (
    <div
      className="relative flex w-full items-center rounded-lg"
      style={{ height, background: c.inset, border: `1px solid ${c.border}` }}
    >
      <TypeBar accent={accent} />
      {children}
    </div>
  );
}

function AssistantRow({
  row,
  selected,
  onSelectLog,
}: {
  row: Extract<TimelineRow, { kind: "assistant" }>;
  selected: boolean;
  onSelectLog: (logId: string) => void;
}): ReactNode {
  return (
    <SelectableRow
      logId={row.logId}
      selected={selected}
      onSelectLog={onSelectLog}
      height={selected ? SELECTED_ASSISTANT_ROW_HEIGHT : ROW_HEIGHT}
      fill={c.assistantWeak}
      accent={c.assistant}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3 pl-3">
        <Badge glyph={GLYPHS.assistant} bg={c.assistantWeak} fg={c.assistant} />
        <span
          className="truncate text-[11.5px] font-semibold"
          style={{ color: c.assistant }}
        >
          {t("chat:inspectPage.rowAssistant")}
          {row.model ? ` · ${row.model}` : ""}
        </span>
        {row.inFlight ? (
          <span className="font-mono text-[10px]" style={{ color: c.mid }}>
            {t("chat:inspectPage.rowAssistantInFlight")}
          </span>
        ) : null}
      </span>
      {row.costUsd != null ? (
        <span
          className="font-mono text-[11px] font-semibold"
          style={{ color: c.positive, marginRight: 12 }}
        >
          {formatTimelineCost(row.costUsd)}
        </span>
      ) : null}
      <span className="pr-3 font-mono text-[10px]" style={{ color: c.text3 }}>
        {formatDurationMs(row.durationMs)}
      </span>
    </SelectableRow>
  );
}

function ThinkingRow({
  row,
  selected,
  onSelectLog,
}: {
  row: Extract<TimelineRow, { kind: "thinking" }>;
  selected: boolean;
  onSelectLog: (logId: string) => void;
}): ReactNode {
  return (
    <SelectableRow
      logId={row.logId}
      selected={selected}
      onSelectLog={onSelectLog}
      height={ROW_HEIGHT}
      fill={c.inset}
      accent={c.thinking}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3 pl-3">
        <Badge glyph={GLYPHS.thinking} bg={c.thinkingWeak} fg={c.thinking} />
        <span
          className="truncate text-[11.5px] font-semibold"
          style={{ color: c.thinking }}
        >
          {t("chat:inspectPage.rowThinking")}
        </span>
      </span>
      <span className="pr-3 font-mono text-[10px]" style={{ color: c.text3 }}>
        {formatDurationMs(row.durationMs)}
      </span>
    </SelectableRow>
  );
}

function CompactionRow({
  row,
  selected,
  onSelectLog,
}: {
  row: Extract<TimelineRow, { kind: "compaction" }>;
  selected: boolean;
  onSelectLog: (logId: string) => void;
}): ReactNode {
  return (
    <SelectableRow
      logId={row.logId}
      selected={selected}
      onSelectLog={onSelectLog}
      height={32}
      fill={c.midWeak}
      accent={c.mid}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3 pl-3">
        <Badge glyph={GLYPHS.compaction} bg={c.active} fg={c.text} size={18} />
        <span
          className="truncate text-[10.5px] font-semibold"
          style={{ color: c.text }}
        >
          {t("chat:inspectPage.rowCompaction")}
        </span>
        {row.tokenDetail ? (
          <span
            className="truncate font-mono text-[10px]"
            style={{ color: c.text2 }}
          >
            {row.tokenDetail}
          </span>
        ) : null}
      </span>
      <span className="pr-3 font-mono text-[10px]" style={{ color: c.text3 }}>
        {formatDurationMs(row.durationMs)}
      </span>
    </SelectableRow>
  );
}

function AbortedRow({
  row,
  selected,
  onSelectLog,
}: {
  row: Extract<TimelineRow, { kind: "aborted" }>;
  selected: boolean;
  onSelectLog: (logId: string) => void;
}): ReactNode {
  return (
    <SelectableRow
      logId={row.logId}
      selected={selected}
      onSelectLog={onSelectLog}
      height={ROW_HEIGHT}
      fill={c.negativeWeak}
      accent={c.negative}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3 pl-3">
        <Badge glyph={GLYPHS.aborted} bg={c.active} fg={c.text} size={18} />
        <span
          className="truncate text-[11px] font-semibold"
          style={{ color: c.text }}
        >
          {t("chat:inspectPage.rowAborted", { reason: row.reason })}
        </span>
      </span>
      <span className="pr-3 font-mono text-[10px]" style={{ color: c.text3 }}>
        {formatDurationMs(row.durationMs)}
      </span>
    </SelectableRow>
  );
}
