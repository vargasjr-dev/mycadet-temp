import { useTranslation } from "@/i18n";

import {
  Bolt,
  Brain,
  Check,
  CheckCircle2,
  Code,
  FileText,
  Globe,
  Monitor,
  Pen,
  Plug,
  Sparkles,
  SquareTerminal,
  UserPlus,
  type LucideIcon,
} from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { Tooltip, Typography } from "@mycadet/design-library";

import type { IconName } from "@/domains/chat/components/tool-progress-card/derive-step-label";
import { useActionDisplayLabel } from "@/domains/chat/components/tool-progress-card/action-display-label";
import { ThreeDotIndicator } from "@/domains/chat/components/tool-progress-card/three-dot-indicator";
import { thinkingPreview } from "@/domains/chat/utils/thinking-preview";
import {
  formatMs,
  type ToolCallCardStep,
} from "@/domains/chat/utils/tool-call-card-utils";
import { cn } from "@/utils/misc";

/** Concrete lucide icon for each `IconName` produced by `deriveStepLabel`. */
export const ICON_MAP: Record<IconName, LucideIcon> = {
  code: Code,
  terminal: SquareTerminal,
  file: FileText,
  globe: Globe,
  pen: Pen,
  monitor: Monitor,
  plug: Plug,
  sparkle: Sparkles,
  "user-plus": UserPlus,
  bolt: Bolt,
  brain: Brain,
};

/**
 * Derive the human-readable phase label for a step. Contiguous steps that
 * share the same label collapse into a single `PhaseSection`.
 *
 * `tool` branch:
 *   - "Working" (bash) and other "Working (...)" titles → kept verbatim
 *   - "Reading" / "Editing" / "Running ..." → grouped under "Working"
 *   - "Using a skill" → kept verbatim
 *   - "Using ..." (MCP / server) → kept verbatim (server name is the label)
 *   - Any other title falls back to the title itself so unrecognized tools
 *     still produce a sensible section heading.
 */
export function phaseFromStep(step: ToolCallCardStep): string {
  if (step.kind === "thinking") {
    return "Thinking";
  }
  if (step.kind === "web_search" || step.kind === "web_search_error") {
    return "Searching the web";
  }
  if (step.kind === "tool_error") {
    return "Error";
  }
  // step.kind === "tool"
  const title = step.title;
  if (isWorkingPhaseLabel(title)) {
    return title;
  }
  if (
    title === "Reading" ||
    title === "Editing" ||
    title.startsWith("Running")
  ) {
    return "Working";
  }
  if (title === "Using a skill") {
    return "Using a skill";
  }
  if (title.startsWith("Using ")) {
    return title;
  }
  return title;
}

/** Whether a phase label belongs to the general working phase family. */
export function isWorkingPhaseLabel(label: string): boolean {
  return label.startsWith("Working");
}

/**
 * Best-effort parse of a `formatMs`-style duration label back into a raw ms
 * value so we can sum phase totals. Handles every output the formatter
 * produces (`"<1s"`, `"Ns"`, `"Nm"`, `"Nh"`) plus an empty / missing label.
 * Re-formatting the sum via `formatMs` collapses the coarse units back into a
 * single readable label, so the per-unit rounding here is acceptable.
 */
function parseDurationLabel(label: string): number {
  if (!label || label === "<1s") {
    return 0;
  }
  const match = /^(\d+)(s|m|h)$/.exec(label);
  if (!match) {
    return 0;
  }
  const value = Number(match[1]);
  switch (match[2]) {
    case "h":
      return value * 3_600_000;
    case "m":
      return value * 60_000;
    default:
      return value * 1_000;
  }
}

/**
 * Earliest known start time (epoch ms) across a phase's steps, or `null` when
 * none carry timing. Both `tool` and `thinking` steps stamp `startedAt`, so a
 * thinking phase surfaces the same "Started at …" hover on its duration as a
 * tool phase.
 */
function phaseStartedAt(steps: ToolCallCardStep[]): number | null {
  let earliest: number | null = null;
  for (const step of steps) {
    if (
      (step.kind === "tool" || step.kind === "thinking") &&
      step.startedAt != null
    ) {
      earliest =
        earliest == null ? step.startedAt : Math.min(earliest, step.startedAt);
    }
  }
  return earliest;
}

/** Format an epoch-ms timestamp as a local clock time for the duration tooltip. */
function formatStartTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

function PhaseDurationLabel({
  durationLabel,
  startedAt,
}: {
  durationLabel: string;
  startedAt: number | null;
}) {
  const { t } = useTranslation("chat");
  const label = (
    <Typography
      variant="label-medium-default"
      className="text-[var(--content-tertiary)]"
    >
      {durationLabel}
    </Typography>
  );
  if (startedAt == null) {
    return label;
  }
  return (
    <Tooltip
      content={t("phaseGroupedStepList.startedAt", {
        time: formatStartTime(startedAt),
      })}
      side="top"
      align="end"
    >
      <span className="cursor-default">{label}</span>
    </Tooltip>
  );
}

/** Total of `formatMs`-style labels, re-formatted via `formatMs`. */
export function sumDurationLabels(labels: string[]): string {
  let total = 0;
  let anyPresent = false;
  for (const label of labels) {
    if (!label) {
      continue;
    }
    anyPresent = true;
    total += parseDurationLabel(label);
  }
  if (!anyPresent) {
    return "";
  }
  return formatMs(total);
}

/** Header status states a phase can render. */
type PhaseHeaderStatus = "completed" | "running";

export function phaseHeaderStatus(
  steps: ToolCallCardStep[],
): PhaseHeaderStatus {
  if (steps.length === 0) {
    return "running";
  }
  for (const step of steps) {
    if (step.kind === "tool") {
      if (step.status === "running") {
        return "running";
      }
      continue;
    }
    if (step.kind === "web_search") {
      if (step.title === "Searching the web") {
        return "running";
      }
    }
  }
  return "completed";
}

/** Phase-grouped section as consumed by the renderer. */
export interface PhaseSection {
  label: string;
  steps: ToolCallCardStep[];
}

/** Collapse contiguous same-phase steps into sections preserving order. */
export function groupStepsByPhase(steps: ToolCallCardStep[]): PhaseSection[] {
  const sections: PhaseSection[] = [];
  for (const step of steps) {
    const label = phaseFromStep(step);
    const last = sections[sections.length - 1];
    if (last && last.label === label) {
      last.steps.push(step);
    } else {
      sections.push({ label, steps: [step] });
    }
  }
  return sections;
}

export interface PhaseGroupedStepListProps {
  steps: ToolCallCardStep[];
  /**
   * Optional per-step renderer. When omitted, each step renders as the
   * default pill chip (icon + truncated info). The web-search consumer
   * passes a renderer that preserves the favicon / overflow / error chips.
   */
  renderStep?: (step: ToolCallCardStep) => ReactNode;
  /** Optional content rendered after the final step in each phase section. */
  renderPhaseFooter?: (section: PhaseSection) => ReactNode;
  timeline?: boolean;
}

export function PhaseGroupedStepList({
  steps,
  renderStep,
  renderPhaseFooter,
  timeline = false,
}: PhaseGroupedStepListProps) {
  if (steps.length === 0) {
    return null;
  }
  const sections = groupStepsByPhase(steps);

  // Pre-compute the global-index offset for each section so we don't
  // need a mutable counter during render.
  const sectionOffsets: number[] = [];
  let offset = 0;
  for (const section of sections) {
    sectionOffsets.push(offset);
    offset += section.steps.length;
  }

  const renderSectionSteps = (
    section: PhaseSection,
    baseIndex: number,
  ): ReactNode =>
    section.steps.map((step, stepIdx) => {
      const key = stepKey(step, baseIndex + stepIdx);
      return (
        <Fragment key={key}>
          {renderStep ? renderStep(step) : <DefaultStepPill step={step} />}
        </Fragment>
      );
    });

  if (timeline) {
    return (
      <div className="flex w-full flex-col">
        {sections.map((section, sectionIdx) => (
          <TimelinePhaseSection
            key={`${section.label}-${sectionIdx}`}
            section={section}
            baseIndex={sectionOffsets[sectionIdx]!}
            isLast={sectionIdx === sections.length - 1}
            renderSectionSteps={renderSectionSteps}
            renderPhaseFooter={renderPhaseFooter}
          />
        ))}
      </div>
    );
  }

  return (
    <div className="flex w-full flex-col gap-3">
      {sections.map((section, sectionIdx) => {
        const totalDuration = sumDurationLabels(
          section.steps.map((s) =>
            "durationLabel" in s ? s.durationLabel : "",
          ),
        );
        const status = phaseHeaderStatus(section.steps);
        const baseIndex = sectionOffsets[sectionIdx];
        return (
          <div
            key={`${section.label}-${sectionIdx}`}
            data-testid="phase-section"
            data-phase-label={section.label}
            className="flex flex-col gap-1"
          >
            <PhaseHeaderRow
              label={section.label}
              durationLabel={totalDuration}
              status={status}
            />
            <div className="flex min-w-0 flex-col items-start gap-1 pl-[24px]">
              {renderSectionSteps(section, baseIndex)}
              {renderPhaseFooter?.(section)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function TimelinePhaseSection({
  section,
  baseIndex,
  isLast,
  renderSectionSteps,
  renderPhaseFooter,
}: {
  section: PhaseSection;
  baseIndex: number;
  isLast: boolean;
  renderSectionSteps: (section: PhaseSection, baseIndex: number) => ReactNode;
  renderPhaseFooter?: (section: PhaseSection) => ReactNode;
}) {
  const totalDuration = sumDurationLabels(
    section.steps.map((s) => ("durationLabel" in s ? s.durationLabel : "")),
  );
  const status = phaseHeaderStatus(section.steps);
  const isThinking = section.steps[0]?.kind === "thinking";

  return (
    <div
      data-testid="phase-section"
      data-phase-label={section.label}
      className="relative flex flex-col gap-2"
    >
      {!isLast && <TimelineConnector />}
      {/* Header row: circular node + label share ONE items-center row so the
          icon is vertically centered with the title regardless of line-height;
          the duration is pushed to the right edge. */}
      <div
        data-testid="phase-header"
        className="flex items-center justify-between gap-2 py-[2px]"
      >
        <span className="flex min-w-0 items-center gap-2">
          <TimelineNode status={status} isThinking={isThinking} />
          <Typography
            variant="body-medium-default"
            className="text-[var(--content-default)]"
          >
            {section.label}
          </Typography>
        </span>
        {totalDuration ? (
          <PhaseDurationLabel
            durationLabel={totalDuration}
            startedAt={phaseStartedAt(section.steps)}
          />
        ) : null}
      </div>
      {/* Steps aligned under the phase title (icon 14px + the row's 8px gap →
          22px). The whole timeline body is already indented under the card
          header by its container, so the pills only need to align with their
          own phase title here. Non-last sections add `pb-3` so the connector
          line runs unbroken down to the next circle. */}
      <div
        className={cn(
          "flex min-w-0 flex-col items-start gap-1 pl-[22px]",
          !isLast && "pb-3",
        )}
      >
        {renderSectionSteps(section, baseIndex)}
        {renderPhaseFooter?.(section)}
      </div>
    </div>
  );
}

export function TimelineConnector({ className }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={cn(
        "absolute bottom-0 left-[6.5px] top-6 w-px bg-[var(--border-subtle)]",
        className,
      )}
    />
  );
}

export function TimelineNode({
  status,
  isThinking,
}: {
  status: PhaseHeaderStatus;
  isThinking: boolean;
}) {
  if (isThinking) {
    return (
      <Brain
        aria-hidden="true"
        data-testid="phase-header-status-icon"
        data-status="thinking"
        className="h-[14px] w-[14px] shrink-0 text-[var(--content-secondary)]"
      />
    );
  }
  return <TimelineNodeIcon status={status} testId="phase-header-status-icon" />;
}

function TimelineNodeIcon({
  status,
  testId,
}: {
  status: PhaseHeaderStatus;
  testId: string;
}) {
  if (status === "completed") {
    return (
      <CheckCircle2
        aria-hidden="true"
        data-testid={testId}
        data-status="completed"
        className="h-[14px] w-[14px] shrink-0 text-[var(--system-positive-strong)]"
      />
    );
  }
  // 3px dots with a 2px gap measure 13px, matching the 14px `CheckCircle2`
  // this swaps with almost exactly. The 8px default is ~30px wide and made the
  // node jump in size the moment a step started running. Same sizing the
  // subagent avatar badge uses.
  return (
    <ThreeDotIndicator
      data-testid={testId}
      className="shrink-0"
      dotSize={3}
      gap={2}
    />
  );
}

export function stepKey(step: ToolCallCardStep, idx: number): string {
  if (step.kind === "tool" && step.toolCallId) {
    return step.toolCallId;
  }
  return `${step.kind}-${idx}`;
}

function PhaseHeaderRow({
  label,
  durationLabel,
  status,
}: {
  label: string;
  durationLabel: string;
  status: PhaseHeaderStatus;
}) {
  return (
    <div
      data-testid="phase-header"
      className="flex items-center justify-between py-[2px]"
    >
      <div className="flex items-center gap-1">
        {status === "completed" ? (
          <Check
            aria-hidden="true"
            data-testid="phase-header-status-icon"
            data-status="completed"
            className="h-[14px] w-[14px] text-[var(--system-positive-strong)]"
          />
        ) : (
          <ThreeDotIndicator
            data-testid="phase-header-status-icon"
            className="shrink-0"
          />
        )}
        <Typography
          variant="body-medium-default"
          className="text-[var(--content-default)]"
        >
          {label}
        </Typography>
      </div>
      {durationLabel ? (
        <Typography
          variant="label-medium-default"
          className="text-[var(--content-tertiary)]"
        >
          {durationLabel}
        </Typography>
      ) : null}
    </div>
  );
}

export function stepRendersPill(
  step: ToolCallCardStep,
  resolveActionDisplayLabel: ReturnType<typeof useActionDisplayLabel>,
): boolean {
  switch (step.kind) {
    case "thinking":
      return true;
    case "tool":
      return Boolean(
        resolveActionDisplayLabel({
          activity: step.activity,
          actionDisplayKey: step.actionDisplayKey,
          fallback: step.info,
        }),
      );
    case "tool_error":
    case "web_search_error":
    case "web_search":
      return true;
  }
}

export function DefaultStepPill({ step }: { step: ToolCallCardStep }) {
  const resolveActionDisplayLabel = useActionDisplayLabel();
  if (step.kind === "thinking") {
    return (
      <StepPill>
        <PillText>{thinkingPreview(step.text)}</PillText>
      </StepPill>
    );
  }
  if (step.kind === "tool") {
    const Glyph = ICON_MAP[step.iconName] ?? Bolt;
    if (!stepRendersPill(step, resolveActionDisplayLabel)) {
      return null;
    }
    return (
      <StepPill>
        <Glyph
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 text-[var(--content-secondary)]"
        />
        <PillText>
          {resolveActionDisplayLabel({
            activity: step.activity,
            actionDisplayKey: step.actionDisplayKey,
            fallback: step.info,
          })}
        </PillText>
      </StepPill>
    );
  }
  if (step.kind === "tool_error") {
    return (
      <StepPill>
        <PillText>{step.message}</PillText>
      </StepPill>
    );
  }
  if (step.kind === "web_search_error") {
    return (
      <StepPill>
        <PillText>{step.errorMessage}</PillText>
      </StepPill>
    );
  }
  return (
    <StepPill>
      <PillText>{step.title}</PillText>
    </StepPill>
  );
}

/**
 * Wrap a string in a Typography element configured to truncate when its
 * surrounding pill is narrower than the text. The truncate utility requires
 * `display: block | inline-block` to fire, so the Typography variant here
 * stays default-display rather than inline-flex (which a previous version
 * tried, suppressing ellipsis entirely).
 */
function PillText({ children }: { children: ReactNode }) {
  return (
    <Typography
      variant="body-small-default"
      className="min-w-0 truncate text-inherit"
    >
      {children}
    </Typography>
  );
}

function StepPill({ children }: { children: ReactNode }) {
  return (
    <div
      data-testid="phase-step-pill"
      className="inline-flex min-w-0 max-w-full items-center gap-1 self-start rounded-full border border-[var(--border-element)] bg-transparent px-2 py-1 text-[var(--content-default)]"
    >
      {children}
    </div>
  );
}
