import { useTranslation } from "@/i18n";

import { ChevronDown, ChevronUp, Globe } from "lucide-react";
import { useMemo } from "react";

import { cn } from "@/utils/misc";
import { StreamingShimmerText } from "@/domains/chat/components/streaming-shimmer-text";
import {
  ActivityLinkButton,
  type ActivityLinkButtonProps,
} from "@/domains/chat/components/single-activity/activity-link-button";
import { deriveStepLabel } from "@/domains/chat/components/tool-progress-card/derive-step-label";
import { useActionDisplayLabel } from "@/domains/chat/components/tool-progress-card/action-display-label";
import {
  toolDetailPayloadFromToolCall,
  type ToolCallCardStep,
} from "@/domains/chat/utils/tool-call-card-utils";
import {
  WebSearchErrorRow,
  WebSearchStepRow,
} from "@/domains/chat/components/web-search/web-search-step-row";
import { WebsiteCarousel } from "@/domains/chat/components/web-search/website-carousel";
import { SiteFavicon } from "@/domains/chat/components/web-search/site-favicon";
import { sameThinkingTarget, useViewerStore } from "@/stores/viewer-store";
import type { ChatMessageToolCall } from "@/domains/chat/api/event-types";
import type { WebSearchResultItem } from "@mycadet/assistant-api";

export type SingleActivityProps =
  | {
      variant: "thinking";
      /** The accumulated reasoning text (markdown), shown in the drawer. */
      content: string;
      /** Whether the reasoning is still streaming in (drives the glyph + label). */
      isStreaming?: boolean;
      /**
       * Stable identity of this reasoning run (the owning message id + its
       * group index in `groupContentBlocks`). Carried into the drawer payload so
       * the open panel re-derives live text instead of freezing `content`.
       */
      messageId?: string;
      groupIndex?: number;
    }
  | {
      variant: "tool";
      toolCall: ChatMessageToolCall;
    }
  | {
      variant: "web";
      /** Fallback static title (latest searched website) when the carousel isn't shown. */
      info: string;
      /** Websites to feed the rotating WebsiteCarousel in the header info slot. */
      carouselItems: WebSearchResultItem[];
      /** Card-level state: while `loading` the "Web Search" label shimmers. */
      state: "loading" | "complete" | "error";
      /** The single web step to render when expanded (favicon chips / error). Null during the brief loading window before metadata arrives. */
      step: Extract<
        ToolCallCardStep,
        { kind: "web_search" | "web_search_error" }
      > | null;
      /** Controlled expand state + change handler (owned by the caller). */
      expanded: boolean;
      onExpandChange: (next: boolean) => void;
    };

export function SingleActivity(props: SingleActivityProps) {
  const { t } = useTranslation("chat");
  const resolveActionDisplayLabel = useActionDisplayLabel();
  // Both variants TOGGLE the shared tool-detail drawer and read its active
  // payload to drive the selected highlight. Hooks run unconditionally; the only
  // early return (empty, settled thinking) happens after them below.
  const toggleToolDetail = useViewerStore.use.toggleToolDetail();
  const activeDetail = useViewerStore.use.activeToolDetail();

  const carouselItems =
    props.variant === "web" ? props.carouselItems : undefined;
  const carouselNode = useMemo(
    () =>
      carouselItems && carouselItems.length > 0 ? (
        <WebsiteCarousel items={carouselItems} />
      ) : null,
    [carouselItems],
  );

  if (props.variant === "web") {
    const { info, carouselItems, state, step, expanded, onExpandChange } =
      props;
    const isError = state === "error";
    // The settled header shows the LAST result's title (`info`); pull the
    // matching result so we can render its favicon immediately left of it.
    const latest = carouselItems.at(-1);
    const ExpandChevron = expanded ? ChevronUp : ChevronDown;
    return (
      <div className="flex flex-col items-start">
        <button
          type="button"
          data-testid="inline-web-link"
          aria-expanded={expanded}
          aria-label={t("singleActivity.webSearch")}
          onClick={() => onExpandChange(!expanded)}
          className={cn(
            "group inline-flex items-center gap-2 -mx-1.5 px-1.5 py-1 rounded-md text-left text-[13px] font-medium transition-colors cursor-pointer",
            "focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ring)]",
            "text-[var(--content-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--content-default)]",
            isError && "text-[var(--system-negative-strong)]",
          )}
        >
          <span
            className={cn(
              "inline-flex shrink-0 items-center text-[var(--content-tertiary)]",
              isError && "text-[var(--system-negative-strong)]",
            )}
          >
            <Globe className="size-4 shrink-0" aria-hidden />
          </span>
          {state === "loading" ? (
            <StreamingShimmerText
              data-testid="inline-web-loading"
              className="shrink-0"
            >
              {t("singleActivity.webSearch")}
            </StreamingShimmerText>
          ) : (
            <span className="shrink-0">{t("singleActivity.webSearch")}</span>
          )}
          <span aria-hidden className="shrink-0 text-[var(--content-tertiary)]">
            |
          </span>
          {/* While searching, rotate through the sites being searched; once
              settled, show the latest page title as static text (the carousel's
              absolutely-positioned chip has no intrinsic width inline, so it
              only belongs in the loading state where the fixed-width slot gives
              it room). */}
          {state === "loading" && carouselNode ? (
            <span className="inline-flex w-[220px] min-w-0 items-center">
              {carouselNode}
            </span>
          ) : latest && (latest.faviconUrl || latest.domain || latest.title) ? (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <SiteFavicon
                faviconUrl={latest.faviconUrl}
                domain={latest.domain}
                title={info}
                className="shrink-0"
              />
              <span className="min-w-0 max-w-[280px] truncate text-[var(--content-default)]">
                {info}
              </span>
            </span>
          ) : (
            <span className="min-w-0 max-w-[280px] truncate text-[var(--content-default)]">
              {info}
            </span>
          )}
          <ExpandChevron
            className="size-3.5 shrink-0 text-[var(--content-tertiary)]"
            aria-hidden
          />
        </button>
        {expanded && step != null ? (
          <div className="pl-6">
            {step.kind === "web_search_error" ? (
              <WebSearchErrorRow step={step} />
            ) : (
              <WebSearchStepRow step={step} />
            )}
          </div>
        ) : null}
      </div>
    );
  }

  let view: ActivityLinkButtonProps;

  if (props.variant === "thinking") {
    const { content, isStreaming = false, messageId, groupIndex } = props;
    // While streaming, render even before any reasoning text has landed so this
    // link can be the single thinking affordance from the start of the turn.
    // Once settled, an empty thought process has nothing to show, so collapse it.
    if (!content && !isStreaming) {
      return null;
    }
    view = {
      dataTestId: "thought-process-link",
      ariaLabel: "View thinking",
      label: "Thinking",
      shimmerLabel: isStreaming,
      tone: "default",
      active:
        activeDetail?.kind === "thinking" &&
        sameThinkingTarget(activeDetail, {
          messageId,
          thinkingGroupIndex: groupIndex,
          thinkingText: content,
        }),
      onClick: () =>
        toggleToolDetail({
          kind: "thinking",
          toolCallId: "",
          toolName: "",
          title: t("thinkingDetail.title"),
          activity: "",
          input: {},
          status: "completed",
          thinkingText: content,
          messageId,
          thinkingGroupIndex: groupIndex,
        }),
    };
  } else {
    const { toolCall } = props;
    const { activity, info, title, actionDisplayKey } =
      deriveStepLabel(toolCall);
    const label = resolveActionDisplayLabel({
      activity,
      actionDisplayKey,
      fallback: activity || info || title,
    });
    const isError =
      Boolean(toolCall.isError) ||
      toolCall.confirmationDecision === "denied" ||
      toolCall.confirmationDecision === "timed_out";
    view = {
      dataTestId: "inline-tool-link",
      ariaLabel: `View details: ${label}`,
      label,
      tone: isError ? "error" : "default",
      // A lone run never opens the drawer for a thinking payload; match purely
      // on the active tool-call id.
      active:
        activeDetail != null &&
        activeDetail.kind !== "thinking" &&
        activeDetail.toolCallId === toolCall.id,
      onClick: () => toggleToolDetail(toolDetailPayloadFromToolCall(toolCall)),
    };
  }

  return <ActivityLinkButton {...view} />;
}
