import { useEffect, useRef } from "react";

import {
  useSubagentStore,
  type SubagentEntry,
  type SubagentTimelineEvent,
} from "@/domains/chat/subagent-store";
import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";
import { useSubagentSteps } from "@/domains/chat/subagent-step-projection";
import { canAddressSubagentDetail } from "@/domains/chat/store-helpers/subagent-detail-addressability";
import type { SubagentStatus } from "@mycadet/assistant-api";
import { isActiveStatus } from "@/utils/subagent-status";
import { deriveStepLabelFromName } from "@/domains/chat/components/tool-progress-card/derive-step-label";
import { titleCaseToolName } from "@/domains/chat/components/tool-call-chip/utils";
import { thinkingPreview } from "@/domains/chat/utils/thinking-preview";
import { truncate } from "@/domains/chat/utils/truncate";
import {
  extractDomain,
  parseWebSearchResultText,
} from "@/domains/chat/utils/web-search-result-text";
import {
  formatMs,
  WEB_TOOL_NAMES,
  type ToolCallCardData,
  type ToolCallCardStep,
} from "@/domains/chat/utils/tool-call-card-utils";
import type { ToolDetailPayload } from "@/stores/viewer-store";
import { readToolInputString } from "@/domains/chat/utils/tool-input";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TEXT_PREVIEW_MAX = 160;

/**
 * Shared frozen empty events array for the spawn-race window (no entry yet).
 * A stable reference keeps the projector's identity check happy so the hook
 * doesn't churn while waiting for the `subagent_spawned` event.
 */
const EMPTY_EVENTS: SubagentTimelineEvent[] = [];

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

export type ToolMeta = {
  startTs: number;
  toolName: string;
  toolUseId?: string;
};

/** Trim newlines + collapse whitespace, then clamp to TEXT_PREVIEW_MAX. */
function trimTextPreview(input: string): string {
  const collapsed = input.replace(/\s+/g, " ").trim();
  return truncate(collapsed, TEXT_PREVIEW_MAX);
}

function webFetchReadingText(event: SubagentTimelineEvent): string {
  const fromInput = readToolInputString(event.input ?? {}, "url");
  const raw = (fromInput || event.content || "").trim();
  const domain = raw ? extractDomain(raw) : "";
  return domain ? `Reading ${domain}` : "Reading…";
}

function durationLabelBetween(
  startTs: number | undefined,
  endTs: number,
): string {
  const delta =
    typeof startTs === "number" && Number.isFinite(startTs)
      ? endTs - startTs
      : 0;
  return delta > 0 ? formatMs(delta) : "";
}

/**
 * Build a `web_search_error` step from a failed web-search follow-up. Shared by
 * the `tool_result` and `error` branches (a failed web search can arrive as
 * either type). Distinct from the exported `buildWebSearchErrorStep` in
 * `tool-call-card-utils`, which builds from the rich `ToolActivityMetadata` the
 * subagent timeline doesn't carry.
 */
function webSearchErrorStep(
  durationLabel: string,
  event: SubagentTimelineEvent,
): Extract<ToolCallCardStep, { kind: "web_search_error" }> {
  return {
    kind: "web_search_error",
    title: "Web search failed",
    durationLabel,
    errorMessage:
      trimTextPreview(event.result ?? event.content) || "Web search failed",
    detailKey: event.toolUseId,
  };
}

function reconstructInputBag(
  toolName: string,
  content: string,
): Record<string, unknown> {
  const name = toolName.toLowerCase();
  if (!content) {
    return {};
  }

  switch (name) {
    case "bash":
    case "host_bash":
      return { command: content };
    case "str_replace_editor":
    case "text_editor":
      // Fallback only: the summary lacks the editor sub-command, so route
      // through "Editing" by default (safer than mis-classifying a write as a
      // read). Callers prefer the raw `event.input` (which carries `command`)
      // and only reach this when it's absent.
      return { path: content };
    case "computer":
      return { action: content };
    case "skill":
    case "skill_execute":
    case "skill_invoke":
    case "skill_load":
      return { skill: content };
    case "subagent_spawn":
      return { label: content };
    default:
      return {};
  }
}

/**
 * Map a subagent `tool_call` timeline event into a fresh in-flight `tool`
 * step. Exposed for testability.
 *
 * Routes through the shared `deriveStepLabelFromName` helper so the inline
 * card's step pills inherit tool-specific titles + icons (`code` for bash,
 * `sparkle` for skills, etc.) rather than always rendering `bolt` / generic
 * "Using <Tool>" labels. Derives from the raw `event.input` when present,
 * falling back to `reconstructInputBag(content)` only for older events that
 * lack it.
 *
 * `toolCallId` mirrors `toolUseId` so the renderer key + result matcher
 * have a stable identifier.
 */
export function mapToolEventToStep(
  event: SubagentTimelineEvent,
): Extract<ToolCallCardStep, { kind: "tool" }> {
  const toolName = event.toolName ?? "";
  const content = event.content ?? "";
  const input = event.input ?? reconstructInputBag(toolName, content);
  const label = deriveStepLabelFromName(toolName, input);
  return {
    kind: "tool",
    durationLabel: "",
    toolCallId: event.toolUseId ?? "",
    iconName: label.iconName,
    title: label.title,
    info: label.info || content,
    activity: label.activity,
    actionDisplayKey: label.actionDisplayKey,
    status: "running",
  };
}

function matchInFlightTool(
  candidates: Array<{ toolCallId: string; toolName: string; running: boolean }>,
  event: { toolUseId?: string; toolName?: string },
): number {
  for (let i = candidates.length - 1; i >= 0; i--) {
    const candidate = candidates[i]!;
    if (!candidate.running) {
      continue;
    }
    if (event.toolUseId) {
      if (candidate.toolCallId === event.toolUseId) {
        return i;
      }
      continue;
    }
    if (!event.toolName || candidate.toolName === event.toolName) {
      return i;
    }
  }
  return -1;
}

/**
 * Find the index of the most recent in-flight tool step that matches a
 * follow-up event (`tool_result` or `error`). Thin adapter over
 * `matchInFlightTool` projecting the `(steps, toolMeta)` parallel arrays into
 * the shared candidate shape.
 *
 * Returns -1 when no in-flight step matches.
 */
function findMatchingInFlightToolIndex(
  steps: ToolCallCardStep[],
  toolMeta: Array<ToolMeta | undefined>,
  event: { toolUseId?: string; toolName?: string },
): number {
  return matchInFlightTool(
    steps.map((step, i) => {
      const meta = toolMeta[i];
      if (step.kind === "tool") {
        return {
          toolCallId: step.toolCallId,
          toolName: meta?.toolName ?? "",
          running: step.status === "running",
        };
      }
      // A `web_search` step carries no id on its shape, so its `toolUseId` is
      // tracked in `toolMeta`. It's in-flight while its title is still the
      // present-tense placeholder; the `tool_result`/`error` follow-up flips it
      // to past tense (or a `web_search_error`).
      if (step.kind === "web_search") {
        return {
          toolCallId: meta?.toolUseId ?? "",
          toolName: meta?.toolName ?? "",
          running: step.title === "Searching the web",
        };
      }
      return { toolCallId: "", toolName: meta?.toolName ?? "", running: false };
    }),
    event,
  );
}

/**
 * Translate the subagent's status to a shell-compatible visual state.
 * `awaiting_input` is treated as `"loading"` (the subagent is waiting on
 * a human reply but the card chrome still reads as in-flight). `aborted`
 * surfaces as `"error"` so the card doesn't read as a clean completion.
 */
function deriveCardState(status: SubagentStatus): ToolCallCardData["state"] {
  switch (status) {
    case "running":
    case "pending":
    case "awaiting_input":
      return "loading";
    case "completed":
      return "complete";
    case "failed":
    case "aborted":
    case "interrupted":
      return "error";
    default:
      return "loading";
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Pure per-event reducer for the timeline projection: mutates the parallel
 * `(steps, toolMeta)` arrays in place exactly as a single iteration of
 * `computeSubagentSteps`'s loop. The shared step-folding logic so an
 * incremental replay can't drift from the full rebuild. No-op for unhandled
 * event types.
 */
export function applyTimelineEvent(
  steps: ToolCallCardStep[],
  toolMeta: Array<ToolMeta | undefined>,
  event: SubagentTimelineEvent,
): void {
  if (event.type === "text") {
    const text = trimTextPreview(event.content);
    if (text.length === 0) {
      return;
    }
    steps.push({
      kind: "thinking",
      durationLabel: "",
      text,
      detailKey: event.id,
    });
    toolMeta.push(undefined);
    return;
  }

  if (event.type === "tool_call") {
    const toolName = event.toolName ?? "";
    // Route web tools to the dedicated step kinds so their phase labels match
    // main chat ("Searching the web" / "Thinking") instead of the generic
    // "Working" bucket the tool path produces. Mirrors the main-chat split in
    // `tool-call-card-utils` (`buildWebSearchStep` / `buildWebFetchStep`).
    if (WEB_TOOL_NAMES.has(toolName)) {
      if (toolName === "web_fetch") {
        steps.push({
          kind: "thinking",
          durationLabel: "",
          text: webFetchReadingText(event),
          detailKey: event.toolUseId,
        });
        toolMeta.push(undefined);
      } else {
        const query =
          readToolInputString(event.input ?? {}, "query") ||
          event.content ||
          undefined;
        steps.push({
          kind: "web_search",
          query,
          title: "Searching the web",
          durationLabel: "",
          linkCount: 0,
          results: [],
          detailKey: event.toolUseId,
        });
        toolMeta.push({
          startTs: event.timestamp,
          toolName,
          toolUseId: event.toolUseId,
        });
      }
      return;
    }
    steps.push(mapToolEventToStep(event));
    toolMeta.push({ startTs: event.timestamp, toolName });
    return;
  }

  if (event.type === "tool_result") {
    const matchIndex = findMatchingInFlightToolIndex(steps, toolMeta, event);
    if (matchIndex === -1) {
      return;
    }
    const target = steps[matchIndex]!;
    const start = toolMeta[matchIndex]?.startTs;
    const durationLabel = durationLabelBetween(start, event.timestamp);
    // `web_search` signals completion via title tense (not a `status` field):
    // success flips "Searching" → "Searched"; an error becomes a
    // `web_search_error` step (both still group under "Searching the web").
    if (target.kind === "web_search") {
      if (event.isError) {
        steps[matchIndex] = webSearchErrorStep(durationLabel, event);
        return;
      }
      const results = parseWebSearchResultText(event.result ?? event.content);
      steps[matchIndex] = {
        ...target,
        title: "Searched the web",
        // Backfill the query from the result's metadata. The originating
        // `tool_call` carried empty input live (Anthropic resolves web_search
        // input only at completion), so `target.query` is usually undefined
        // until this result lands `searchQuery`. The history/detail path
        // already has it on the call, hence the `target.query ||` precedence.
        query: target.query || event.searchQuery,
        durationLabel,
        linkCount: results.length,
        results,
      };
      return;
    }
    if (target.kind !== "tool") {
      return;
    }
    steps[matchIndex] = {
      ...target,
      status: event.isError ? "error" : "completed",
      durationLabel,
    };
    return;
  }

  if (event.type === "error") {
    const matchIndex = findMatchingInFlightToolIndex(steps, toolMeta, event);
    if (matchIndex !== -1) {
      const target = steps[matchIndex]!;
      if (target.kind === "tool") {
        steps[matchIndex] = { ...target, status: "error" };
      } else if (target.kind === "web_search") {
        steps[matchIndex] = webSearchErrorStep(
          durationLabelBetween(toolMeta[matchIndex]?.startTs, event.timestamp),
          event,
        );
      }
    }
    const message = trimTextPreview(event.content) || "Subagent error";
    steps.push({ kind: "tool_error", message });
    toolMeta.push(undefined);
    return;
  }
}

/**
 * Build the `(steps, toolMeta)` parallel arrays for a subagent's full event
 * list by folding `applyTimelineEvent` over each event. The single source of
 * truth for the timeline projection's step state, consumed by
 * `computeSubagentCardData`.
 */
export function computeSubagentSteps(events: SubagentTimelineEvent[]): {
  steps: ToolCallCardStep[];
  toolMeta: Array<ToolMeta | undefined>;
} {
  const steps: ToolCallCardStep[] = [];
  // Parallel array tracking per-step metadata not carried on the shared step
  // shapes (see `ToolMeta`). Indexed by `steps` position; `undefined` for
  // entries with no follow-up (thinking, tool_error, web_fetch).
  const toolMeta: Array<ToolMeta | undefined> = [];

  for (const event of events) {
    applyTimelineEvent(steps, toolMeta, event);
  }

  return { steps, toolMeta };
}

export function computeSubagentCardData(
  entry: SubagentEntry,
): ToolCallCardData {
  return deriveSubagentCardData(entry, computeSubagentSteps(entry.events));
}

/**
 * The cheap O(1) tail of `computeSubagentCardData`: given an entry and an
 * already-projected `{ steps, toolMeta }`, derive the carousel meta (state,
 * current-step title/info, step count) and assemble the card props. Split out so
 * `useSubagentCardData` can feed it the incremental projector's output instead
 * of re-walking the timeline. Reads only the last step, so it's safe to run on
 * every render.
 */
/**
 * A settled (terminal) entry whose timeline hasn't been fetched yet. Shared by
 * the projection (which renders it as "Loading" rather than claiming "0
 * steps": the subagent DID have steps, they just haven't loaded) and the
 * demand effect in {@link useSubagentCardData} (which issues the fetch that
 * resolves it), so the two can't drift: whatever renders as loading is exactly
 * what gets fetched. `!isActiveStatus` so live cards keep their streaming
 * "Working" state; `canAddressSubagentDetail` so a card on an old daemon that
 * can never fetch falls back to steady behavior instead of spinning forever;
 * `events.length === 0` so an already-loaded card is untouched; and
 * `detailSettled` bounds it to one fetch attempt (set on success, empty, AND
 * failure, so neither branch can loop).
 */
function isLoadingDetail(entry: SubagentEntry): boolean {
  return (
    !isActiveStatus(entry.status) &&
    canAddressSubagentDetail(entry) &&
    entry.events.length === 0 &&
    !entry.detailSettled
  );
}

export function deriveSubagentCardData(
  entry: SubagentEntry,
  {
    steps,
    toolMeta,
  }: { steps: ToolCallCardStep[]; toolMeta: Array<ToolMeta | undefined> },
): ToolCallCardData {
  if (isLoadingDetail(entry)) {
    return {
      state: "loading",
      currentStepTitle: "Loading",
      currentStepInfo: entry.label,
      // Empty so the card chrome renders no step-count pill (the shell hides
      // "", "0 …", and "1 …"); a real count follows once the fetch settles.
      stepCount: "",
      steps,
      carouselItems: [],
    };
  }

  const state = deriveCardState(entry.status);
  const { currentStepTitle, currentStepInfo } = deriveCurrentStep(
    entry,
    steps,
    toolMeta,
  );

  const stepCount = `${steps.length} step${steps.length === 1 ? "" : "s"}`;

  return {
    state,
    currentStepTitle,
    currentStepInfo,
    stepCount,
    steps,
    carouselItems: [],
  };
}

function deriveCurrentStep(
  entry: SubagentEntry,
  steps: ToolCallCardStep[],
  toolMeta: Array<ToolMeta | undefined>,
): { currentStepTitle: string; currentStepInfo: string } {
  const isTerminal =
    entry.status === "completed" ||
    entry.status === "failed" ||
    entry.status === "aborted" ||
    entry.status === "interrupted";

  if (steps.length === 0) {
    // Branch on the actual terminal status so a subagent that failed, aborted,
    // or was interrupted before emitting any events doesn't read as "Finished".
    let title: string;
    if (entry.status === "failed") {
      title = "Failed";
    } else if (entry.status === "aborted") {
      title = "Aborted";
    } else if (entry.status === "interrupted") {
      title = "Interrupted";
    } else if (entry.status === "completed") {
      title = "Finished";
    } else {
      title = "Working";
    }
    return {
      currentStepTitle: title,
      currentStepInfo: entry.error || entry.label,
    };
  }

  const latest = steps[steps.length - 1]!;

  if (latest.kind === "thinking") {
    // Subagent has emitted text most recently. If it's still running
    // we're "Thinking"; if it's terminal we surface the past tense so
    // the resting card doesn't read as live.
    return {
      currentStepTitle: isTerminal ? "Thought" : "Thinking",
      currentStepInfo: thinkingPreview(latest.text),
    };
  }

  if (latest.kind === "tool") {
    const inFlight = latest.status === "running";
    if (inFlight) {
      return {
        currentStepTitle: "Working",
        currentStepInfo: latest.info,
      };
    }
    if (!isTerminal) {
      return {
        currentStepTitle: "Finalizing",
        currentStepInfo: latest.info,
      };
    }
    const toolName = toolMeta[steps.length - 1]?.toolName ?? "";
    return {
      currentStepTitle: toolName
        ? `Used ${titleCaseToolName(toolName)}`
        : "Done",
      currentStepInfo: latest.info,
    };
  }

  if (latest.kind === "tool_error") {
    return {
      currentStepTitle: "Errored",
      currentStepInfo: latest.message,
    };
  }

  if (latest.kind === "web_search") {
    // Title already carries the tense ("Searching the web" / "Searched the
    // web"), set at call time and flipped on the matched result.
    return { currentStepTitle: latest.title, currentStepInfo: "" };
  }

  if (latest.kind === "web_search_error") {
    return {
      currentStepTitle: latest.title,
      currentStepInfo: latest.errorMessage,
    };
  }

  // Every step kind is handled above; this neutral return only satisfies the
  // exhaustive-union check.
  return { currentStepTitle: "", currentStepInfo: "" };
}

/**
 * React hook: subscribe to the subagent store entry for `subagentId`
 * and project it into `ToolCallCardData`. Returns `null` when no entry
 * exists yet (spawn race) so callers can short-circuit rendering.
 *
 * Rendering is the demand signal for the timeline: when the projection would
 * show the "Loading" placeholder (a terminal entry whose events were never
 * streamed to this client, e.g. one recovered by reconcile after a reload),
 * the hook fetches the detail itself, so every surface that renders a card
 * (transcript spawn group, header Activity list, overlay) settles without its
 * host remembering to kick a fetch. Same self-hydration contract as
 * `useWorkflowCardData`. Safe by construction: `fetchDetailIfNeeded` dedups
 * concurrent demands via `fetchedAt`, and the `isLoadingDetail` predicate goes
 * false once the fetch settles (`detailSettled`), so the effect fires at most
 * once per entry per attempt window.
 */
export function useSubagentCardData(
  subagentId: string,
): ToolCallCardData | null {
  const entry = useSubagentStore((state) => state.byId[subagentId]);
  const assistantId = useResolvedAssistantStore((s) => s.assistantId);
  // A boolean dep, not `entry`: per-tick identity bumps (usage, status) must
  // not re-run the effect; only the loading-detail state flipping should.
  const needsDetail = entry !== undefined && isLoadingDetail(entry);
  useEffect(() => {
    if (needsDetail && assistantId) {
      void useSubagentStore
        .getState()
        .fetchDetailIfNeeded(assistantId, subagentId);
    }
  }, [needsDetail, assistantId, subagentId]);
  const projected = useSubagentSteps(entry?.events ?? EMPTY_EVENTS);

  const lastRef = useRef<ToolCallCardData | null>(null);

  // Intentional render-phase ref usage: `lastRef` caches the last projected
  // card so we can preserve its identity across renders that produce an equal
  // result (so the inline card's `React.memo` bails). Same pattern as
  // `useSubagentSteps` / `use-event-stream.ts`.
  /* eslint-disable react-hooks/refs -- per-instance card-identity cache (see above) */
  if (!entry) {
    lastRef.current = null;
    return null;
  }

  const next = deriveSubagentCardData(entry, projected);
  const last = lastRef.current;
  // Preserve `cardData` identity when the projected steps and the cheap meta
  // scalars are all unchanged, so the inline card's `React.memo` / shell bails.
  // `toolMeta`/`carouselItems` aren't read downstream; comparing `steps`
  // identity (stable across no-op deltas) plus the derived scalars is sufficient.
  if (
    last != null &&
    last.steps === next.steps &&
    last.state === next.state &&
    last.currentStepTitle === next.currentStepTitle &&
    last.currentStepInfo === next.currentStepInfo &&
    last.stepCount === next.stepCount
  ) {
    return last;
  }
  lastRef.current = next;
  return next;
  /* eslint-enable react-hooks/refs */
}

/**
 * Pure per-event reducer for the detail-map projection: mutates the parallel
 * `(payloads, meta)` arrays in place exactly as a single iteration of
 * `buildSubagentStepDetails`'s loop. The detail-map counterpart to
 * `applyTimelineEvent` so an incremental replay folds through the same logic.
 * No-op for unhandled event types.
 */
export function applyDetailEvent(
  payloads: ToolDetailPayload[],
  meta: Array<{ startTs: number; running: boolean }>,
  event: SubagentTimelineEvent,
): void {
  // Text events become clickable "thinking" pills. Carry the FULL content
  // (the timeline pill shows only a collapsed preview) and key by the event
  // id to match the step's `detailKey`. Skip whitespace-only text exactly as
  // `computeSubagentCardData` does so steps and payloads stay aligned.
  if (event.type === "text") {
    if ((event.content ?? "").trim().length === 0) {
      return;
    }
    payloads.push({
      toolCallId: event.id,
      toolName: "",
      title: "Thought",
      activity: "",
      input: {},
      status: "completed",
      durationLabel: "",
      kind: "thinking",
      thinkingText: event.content,
    });
    meta.push({ startTs: event.timestamp, running: false });
    return;
  }

  if (event.type === "tool_call") {
    const toolCallId = event.toolUseId ?? "";
    if (!toolCallId) {
      return;
    }
    const toolName = event.toolName ?? "";
    // Web search → a dedicated detail payload carrying the query and (once the
    // result lands) the parsed source list, rendered as favicon chips rather
    // than the raw technical-details body. Mirrors the `web_search` step the
    // timeline projection builds, keyed by the same `toolUseId`.
    if (toolName === "web_search") {
      const query =
        readToolInputString(event.input ?? {}, "query") ||
        event.content ||
        undefined;
      payloads.push({
        toolCallId,
        toolName,
        title: "Searched the web",
        activity: "",
        input: event.input ?? {},
        status: "running",
        durationLabel: "",
        kind: "web_search",
        searchQuery: query,
        searchResults: [],
      });
      meta.push({ startTs: event.timestamp, running: true });
      return;
    }
    const labelInput =
      event.input ?? reconstructInputBag(toolName, event.content ?? "");
    const label = deriveStepLabelFromName(toolName, labelInput);
    payloads.push({
      toolCallId,
      toolName,
      title: label.title,
      activity: label.activity,
      input: event.input ?? {},
      status: "running",
      durationLabel: "",
      kind: "tool",
    });
    meta.push({ startTs: event.timestamp, running: true });
    return;
  }

  // A follow-up carrying a result. A FAILED tool result is mapped to a raw
  // `error`-typed event (see `mapInnerEventType`) yet still carries its
  // `result` + `isError`, so we resolve both `tool_result` and `error`
  // against the in-flight list regardless of the mapped type.
  if (event.type === "tool_result" || event.type === "error") {
    const matchIndex = matchInFlightTool(
      payloads.map((payload, i) => ({
        toolCallId: payload.toolCallId,
        toolName: payload.toolName,
        // The timeline never tracks a `web_fetch` as in flight, so a follow-up
        // that names neither a tool id nor a tool must not close one here
        // either: the two projections would close different calls.
        running:
          meta[i]!.running &&
          (payload.toolName !== "web_fetch" ||
            Boolean(event.toolUseId || event.toolName)),
      })),
      event,
    );
    if (matchIndex === -1) {
      return;
    }
    const target = payloads[matchIndex]!;
    const start = meta[matchIndex]!.startTs;
    // Shared with `computeSubagentCardData` so the non-positive-delta
    // suppression (synthetic equal-timestamp history events → "") can't drift
    // between the two projections.
    const durationLabel = durationLabelBetween(start, event.timestamp);
    // Web search → parse the raw result text into the same source chips the
    // timeline renders; everything else keeps the raw `result` for the
    // technical-details body.
    payloads[matchIndex] =
      target.kind === "web_search"
        ? {
            ...target,
            status: event.isError ? "error" : "completed",
            durationLabel,
            searchQuery: target.searchQuery || event.searchQuery,
            searchResults: event.isError
              ? []
              : parseWebSearchResultText(event.result ?? event.content),
            // Keep the full result either way. On failure it is the provider
            // or backend error, shown untruncated where the timeline chip only
            // carries a `trimTextPreview` snippet. On success it is the text
            // the model actually read, snippets and any written answer
            // included, which the source chips drop; the drawer offers it as
            // Raw output.
            result: event.result ?? event.content,
          }
        : {
            ...target,
            result: event.result ?? event.content,
            status: event.isError ? "error" : "completed",
            durationLabel,
          };
    meta[matchIndex]!.running = false;
  }
}

export function buildSubagentStepDetails(
  events: SubagentTimelineEvent[],
): Map<string, ToolDetailPayload> {
  const payloads: ToolDetailPayload[] = [];
  // Parallel array: start timestamp + running flag per payload, used for
  // matching follow-ups and duration calc. Indexed by `payloads` position.
  const meta: Array<{ startTs: number; running: boolean }> = [];

  for (const event of events) {
    applyDetailEvent(payloads, meta, event);
  }

  return new Map(payloads.map((payload) => [payload.toolCallId, payload]));
}
