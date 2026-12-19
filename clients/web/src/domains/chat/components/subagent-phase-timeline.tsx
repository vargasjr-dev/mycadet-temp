import { useTranslation } from "@/i18n";

import { Brain, Globe } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { memo, useCallback, useMemo, useState } from "react";

import { Typography } from "@mycadet/design-library";

import {
  DefaultStepPill,
  groupStepsByPhase,
  phaseHeaderStatus,
  stepKey,
  stepRendersPill,
  sumDurationLabels,
  TimelineConnector,
  TimelineNode,
  type PhaseSection,
} from "@/domains/chat/components/tool-progress-card/phase-grouped-step-list";
import { useActionDisplayLabel } from "@/domains/chat/components/tool-progress-card/action-display-label";
import { HeaderStepCarousel } from "@/domains/chat/components/tool-progress-card/header-step-carousel";
import { ToolStepPill } from "@/domains/chat/components/tool-progress-card/tool-step-pill";
import {
  WebSearchErrorRow,
  WebSearchStepRow,
} from "@/domains/chat/components/web-search/web-search-step-row";
import { thinkingPreview } from "@/domains/chat/utils/thinking-preview";
import type { ToolCallCardStep } from "@/domains/chat/utils/tool-call-card-utils";
import { cn } from "@/utils/misc";

function sectionKey(section: PhaseSection, index: number): string {
  const first = section.steps[0];
  return `${index}-${section.label}-${first ? stepKey(first, index) : ""}`;
}

function runningStep(section: PhaseSection): ToolCallCardStep | undefined {
  for (let i = section.steps.length - 1; i >= 0; i--) {
    const step = section.steps[i]!;
    if (step.kind === "tool" && step.status === "running") {
      return step;
    }
    if (step.kind === "web_search" && step.title === "Searching the web") {
      return step;
    }
  }
  return undefined;
}

/**
 * Live activity sub-label for a running tool phase: the running tool's
 * `activity`/`info`, falling back to the phase label. Search phases derive their
 * trailing label from {@link mostRecentSearchQuery} instead (the query lands
 * with the result, not at call time), so they don't route through here.
 */
function runningActivity(
  step: ToolCallCardStep | undefined,
  fallback: string,
): string {
  if (!step) {
    return fallback;
  }
  if (step.kind === "tool") {
    return step.activity || step.info || fallback;
  }
  return fallback;
}

function mostRecentSearchQuery(section: PhaseSection): string | undefined {
  for (let i = section.steps.length - 1; i >= 0; i--) {
    const step = section.steps[i]!;
    if (step.kind === "web_search" && step.query) {
      return step.query;
    }
  }
  return undefined;
}

function latestThinkingText(section: PhaseSection): string | undefined {
  for (let i = section.steps.length - 1; i >= 0; i--) {
    const step = section.steps[i]!;
    if (step.kind === "thinking" && step.text) {
      return thinkingPreview(step.text);
    }
  }
  return undefined;
}

/**
 * Detail-map key for a step that can open a nested detail view: a tool step's
 * `toolCallId`, or a thinking step's `detailKey` (stamped by the subagent
 * projection). `undefined` for steps with no detail / no key, which stay
 * non-interactive. A tool key is the call's id in the subagent's history.
 */
function stepDetailKey(step: ToolCallCardStep): string | undefined {
  if (step.kind === "tool") {
    return step.toolCallId || undefined;
  }
  if (step.kind === "thinking") {
    return step.detailKey;
  }
  if (step.kind === "web_search") {
    return step.detailKey;
  }
  if (step.kind === "web_search_error") {
    return step.detailKey;
  }
  return undefined;
}

export function SubagentPhaseTimeline({
  steps,
  onStepDetailClick,
  expandedKeys,
  onExpandedKeysChange,
  isRunning = false,
}: {
  steps: ToolCallCardStep[];
  /**
   * When supplied, expanded steps that have a detail (tool calls and thinking
   * segments) render as clickable `ToolStepPill` buttons; clicking one calls
   * back with that step's detail key (see `stepDetailKey`). Optional so this
   * component is deploy-safe without a consumer wired up.
   */
  onStepDetailClick?: (detailKey: string) => void;
  expandedKeys?: Set<string>;
  /**
   * Controlled-expansion setter. Takes a functional updater so the parent can
   * pass a stable `setState`-style setter (React's
   * `Dispatch<SetStateAction<Set<string>>>` satisfies this). Receiving a stable
   * identity here lets `toggle` below stay `useCallback`-stable across
   * expand/collapse, which keeps the memoized rows from all re-rendering on a
   * single toggle.
   */
  onExpandedKeysChange?: (updater: (prev: Set<string>) => Set<string>) => void;
  isRunning?: boolean;
}) {
  // Expanded section keys. Controlled by the parent when `expandedKeys` is
  // supplied (so the state outlives an unmount); otherwise managed internally.
  // Default collapsed.
  const [internalExpanded, setInternalExpanded] = useState<Set<string>>(
    new Set(),
  );
  const expanded = expandedKeys ?? internalExpanded;
  const toggle = useCallback(
    (key: string) => {
      const update = (prev: Set<string>): Set<string> => {
        const next = new Set(prev);
        if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
        }
        return next;
      };
      if (onExpandedKeysChange) {
        onExpandedKeysChange(update);
        return;
      }
      setInternalExpanded(update);
    },
    [onExpandedKeysChange],
  );

  const sections = useMemo(() => groupStepsByPhase(steps), [steps]);
  if (sections.length === 0) {
    return null;
  }

  return (
    <div className="flex w-full flex-col">
      {sections.map((section, index) => {
        const key = sectionKey(section, index);
        const isLast = index === sections.length - 1;
        return (
          <SubagentPhaseRow
            key={key}
            section={section}
            isLast={isLast}
            isActiveTail={isLast && isRunning}
            expanded={expanded.has(key)}
            sectionKeyValue={key}
            onToggle={toggle}
            onStepDetailClick={onStepDetailClick}
          />
        );
      })}
    </div>
  );
}

// Memoized so a single expand/collapse re-renders only the toggled row and a
// no-op parent re-render re-renders none. The bail relies on every prop being
// reference-stable on those re-renders: `section` (from the stable `sections`
// `useMemo`) and the `onToggle` / `onStepDetailClick` callbacks. A genuine
// `steps` change re-runs `groupStepsByPhase`, producing fresh `section` objects
// that correctly bust the memo for the rows that changed.
const SubagentPhaseRow = memo(function SubagentPhaseRow({
  section,
  isLast,
  isActiveTail,
  expanded,
  sectionKeyValue,
  onToggle,
  onStepDetailClick,
}: {
  section: PhaseSection;
  isLast: boolean;
  /**
   * The last row while the subagent is still running. Keeps the node pulsing
   * after this phase's own steps settle, so the next same-type step merges back
   * in (this row stays the tail) instead of a transient "Working" row flashing.
   */
  isActiveTail: boolean;
  expanded: boolean;
  sectionKeyValue: string;
  onToggle: (key: string) => void;
  onStepDetailClick?: (detailKey: string) => void;
}) {
  const { t } = useTranslation("chat");
  const resolveActionDisplayLabel = useActionDisplayLabel();
  const reduce = useReducedMotion();
  const rawStatus = phaseHeaderStatus(section.steps);
  const status =
    rawStatus === "running" && !isActiveTail ? "completed" : rawStatus;
  const nodePulses = status === "running" || isActiveTail;
  const isThinking = section.steps[0]?.kind === "thinking";
  const stepCount = section.steps.length;

  const isSearch = section.label === "Searching the web";
  const searchQuery = isSearch ? mostRecentSearchQuery(section) : undefined;

  // The "N steps" pill only makes sense for a multi-step phase.
  const showStepCount = stepCount >= 2;
  const isExpandable = section.steps.some(
    (step) =>
      stepRendersPill(step, resolveActionDisplayLabel) ||
      (Boolean(onStepDetailClick) && Boolean(stepDetailKey(step))),
  );

  const totalDuration =
    status === "running"
      ? ""
      : sumDurationLabels(
          section.steps.map((s) =>
            "durationLabel" in s ? s.durationLabel : "",
          ),
        );
  const running = status === "running" ? runningStep(section) : undefined;
  const activity =
    status === "running" && !isSearch
      ? runningActivity(running, section.label)
      : "";
  const showSearchTrailing =
    isSearch && (status === "running" || Boolean(searchQuery));
  const searchTrailing = searchQuery ?? section.label;
  const isThinkingTail = isThinking && nodePulses;
  const thinkingTrailing = isThinkingTail
    ? (latestThinkingText(section) ?? section.label)
    : undefined;
  const hasTrailingDetail =
    status === "running" ||
    showSearchTrailing ||
    isThinkingTail ||
    Boolean(totalDuration);
  const stepCountLabel = `${stepCount} step${stepCount === 1 ? "" : "s"}`;

  return (
    // Non-last rows reserve 16px below (`pb-4`) so consecutive group rows sit
    // 16px apart; the absolute connector spans this padding to bridge bullets.
    <div
      data-testid="subagent-phase-section"
      data-phase-label={section.label}
      className={cn("relative flex flex-col gap-2", !isLast && "pb-4")}
    >
      {!isLast && (
        <TimelineConnector className="top-[17.5px] -bottom-[4.5px]" />
      )}

      <button
        type="button"
        data-testid="subagent-phase-header"
        disabled={!isExpandable}
        aria-expanded={isExpandable ? expanded : undefined}
        onClick={isExpandable ? () => onToggle(sectionKeyValue) : undefined}
        className={cn(
          "flex h-[22px] w-full items-center gap-2 text-left",
          isExpandable && "cursor-pointer",
        )}
      >
        <span
          aria-hidden
          className="flex h-[14px] w-[14px] shrink-0 items-center justify-center"
        >
          <span className="h-[5px] w-[5px] rounded-full bg-[var(--content-disabled)]" />
        </span>

        <TimelineNode
          status={nodePulses ? "running" : status}
          // A thinking phase normally shows a static brain; while it's the
          // active (pulsing) tail, fall through to the running node so it shows
          // the three-dot indicator like every other in-progress phase.
          isThinking={isThinking && !nodePulses}
        />
        <Typography
          variant="body-medium-default"
          className="shrink-0 text-[var(--content-default)]"
        >
          {section.label}
        </Typography>

        {hasTrailingDetail && (
          <span
            aria-hidden
            // `leading-none` caps the bare glyph's line-box: without it the span
            // inherits a ~1.4 line-height that the fixed-height row would have to
            // clip. Belt-and-suspenders with the row's `h-[22px]`.
            className="shrink-0 leading-none text-[var(--content-tertiary)] opacity-10"
          >
            |
          </span>
        )}

        {showSearchTrailing ? (
          <span className="flex min-w-0 flex-1 items-center gap-1">
            <Globe
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-[var(--content-tertiary)]"
            />
            <HeaderStepCarousel
              currentStepTitle=""
              currentStepInfo={searchTrailing}
            />
          </span>
        ) : isThinkingTail ? (
          <span className="flex min-w-0 flex-1 items-center gap-1">
            <Brain
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-[var(--content-tertiary)]"
            />
            <HeaderStepCarousel
              currentStepTitle=""
              currentStepInfo={thinkingTrailing ?? section.label}
            />
          </span>
        ) : status === "running" ? (
          <span className="flex min-w-0 flex-1 items-center gap-1">
            <Brain
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-[var(--content-tertiary)]"
            />
            <HeaderStepCarousel
              currentStepTitle=""
              currentStepInfo={activity}
            />
          </span>
        ) : totalDuration ? (
          <Typography
            variant="body-small-default"
            className="min-w-0 truncate text-[var(--content-tertiary)]"
          >
            {t("subagentPhaseTimeline.workedFor", { duration: totalDuration })}
          </Typography>
        ) : null}

        {isExpandable && showStepCount && (
          <span
            data-testid="subagent-phase-step-count"
            className="ml-auto inline-flex shrink-0 items-center self-stretch whitespace-nowrap rounded-full bg-[var(--surface-base)] px-2"
          >
            <Typography
              variant="body-small-default"
              className="whitespace-nowrap text-[var(--content-secondary)]"
            >
              {stepCountLabel}
            </Typography>
          </span>
        )}
      </button>

      <AnimatePresence initial={false}>
        {isExpandable && expanded && (
          <motion.div
            key="phase-steps"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={
              reduce
                ? { duration: 0 }
                : { duration: 0.25, ease: [0.16, 1, 0.3, 1] }
            }
            className="overflow-hidden"
          >
            <div className="flex flex-col items-start gap-1 pl-[22px]">
              {section.steps.map((step, stepIdx) => {
                // A step with a detail key + a wired handler renders a clickable
                // `ToolStepPill` that opens its nested detail; everything else keeps
                // the non-interactive `DefaultStepPill`.
                const detailKey = onStepDetailClick
                  ? stepDetailKey(step)
                  : undefined;
                if (detailKey && onStepDetailClick) {
                  if (step.kind === "tool") {
                    return (
                      <ToolStepPill
                        key={stepKey(step, stepIdx)}
                        variant="tool"
                        iconName={step.iconName}
                        label={resolveActionDisplayLabel({
                          activity: step.activity,
                          actionDisplayKey: step.actionDisplayKey,
                          fallback: step.activity || step.info || step.title,
                        })}
                        ariaLabel={t("subagentPhaseTimeline.viewToolDetails")}
                        onClick={() => onStepDetailClick(detailKey)}
                      />
                    );
                  }
                  if (step.kind === "thinking") {
                    return (
                      <ToolStepPill
                        key={stepKey(step, stepIdx)}
                        variant="tool"
                        iconName="brain"
                        label={thinkingPreview(step.text)}
                        ariaLabel={t("subagentPhaseTimeline.viewReasoning")}
                        onClick={() => onStepDetailClick(detailKey)}
                      />
                    );
                  }
                  if (step.kind === "web_search") {
                    // The search's query becomes a clickable pill; its result
                    // sources move into the nested detail (query + links), mirroring
                    // the thinking-pill → reasoning-detail pattern. Falls back to the
                    // inline query label + chips below when no detail handler is
                    // wired (deploy-safe).
                    return (
                      <ToolStepPill
                        key={stepKey(step, stepIdx)}
                        variant="tool"
                        iconName="globe"
                        label={step.query || step.title}
                        ariaLabel={t("subagentPhaseTimeline.viewSearchDetails")}
                        onClick={() => onStepDetailClick(detailKey)}
                      />
                    );
                  }
                  if (step.kind === "web_search_error") {
                    return (
                      <ToolStepPill
                        key={stepKey(step, stepIdx)}
                        variant="tool"
                        iconName="globe"
                        label={step.errorMessage}
                        ariaLabel={t("subagentPhaseTimeline.viewSearchError")}
                        onClick={() => onStepDetailClick(detailKey)}
                      />
                    );
                  }
                }
                // Web steps render as their own chip clusters (favicon chips /
                // error chip) rather than the title-only `DefaultStepPill`, matching
                // main chat. `web_search` results are parsed from the tool result by
                // `computeSubagentCardData`.
                if (step.kind === "web_search") {
                  return (
                    <div
                      key={stepKey(step, stepIdx)}
                      className="flex w-full flex-col gap-1"
                    >
                      {step.query ? (
                        <Typography
                          variant="body-small-default"
                          className="text-[var(--content-secondary)]"
                        >
                          {`"${step.query}"`}
                        </Typography>
                      ) : null}
                      <WebSearchStepRow step={step} />
                    </div>
                  );
                }
                if (step.kind === "web_search_error") {
                  return (
                    <WebSearchErrorRow
                      key={stepKey(step, stepIdx)}
                      step={step}
                    />
                  );
                }
                return (
                  <DefaultStepPill key={stepKey(step, stepIdx)} step={step} />
                );
              })}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
});
