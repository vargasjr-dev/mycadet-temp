/**
 * The call detail pane — the approved mockup's right column (boards 03 +
 * 07). The pane's identity comes from the selected call: the title carries
 * the call kind, the kind's color runs through the 2px border, and the body
 * renders that kind's sections — stats rows, then request/response wells
 * (or markdown for thinking).
 */

import { useQuery } from "@tanstack/react-query";
import { type ReactNode } from "react";

import { useLlmCallDetail } from "@/domains/chat/inspector/inspector-detail-api";
import { llmLogPayloadQueryOptions } from "@/domains/chat/inspector/inspector-payload-api";
import { t } from "@/i18n";
import type {
  LLMContextSection,
  LLMRequestLogEntry,
} from "@mycadet/assistant-api";

import { inspectorColors as c } from "@/domains/chat/inspector/inspector-tokens";
import {
  formatClockTime,
  formatDurationMs,
  formatTimelineCost,
} from "@/domains/chat/inspector/timeline/timeline-format";
import { JsonWell } from "./json-well";

export type CallPaneVariant =
  | "assistant"
  | "thinking"
  | "tool"
  | "tool-in-flight"
  | "failed"
  | "compaction";

export function callPaneVariant(log: LLMRequestLogEntry): CallPaneVariant {
  if (log.callSite === "compactionAgent") {
    return "compaction";
  }
  if (log.error != null || log.agentLoopExitReason != null) {
    return "failed";
  }
  if (log.summary == null && log.responseSections == null) {
    return "tool-in-flight";
  }
  if ((log.summary?.responseToolCallCount ?? 0) > 0) {
    return "tool";
  }
  if (log.latency?.firstTokenKind === "thinking") {
    return "thinking";
  }
  return "assistant";
}

interface VariantIdentity {
  title: string;
  accent: string;
}

function variantIdentity(variant: CallPaneVariant): VariantIdentity {
  switch (variant) {
    case "thinking":
      return { title: t("chat:inspectPage.paneThinking"), accent: c.thinking };
    case "tool":
      return {
        title: t("chat:inspectPage.paneToolSuccess"),
        accent: c.positive,
      };
    case "tool-in-flight":
      return {
        title: t("chat:inspectPage.paneToolInFlight"),
        accent: c.purple,
      };
    case "failed":
      return {
        title: t("chat:inspectPage.paneAssistantFailed"),
        accent: c.negative,
      };
    case "compaction":
      return {
        title: t("chat:inspectPage.paneCompaction"),
        accent: c.mid,
      };
    case "assistant":
      return {
        title: t("chat:inspectPage.paneCallDetail"),
        accent: c.assistant,
      };
  }
}

interface CallDetailPaneProps {
  log: LLMRequestLogEntry;
  assistantId: string | undefined;
}

export function CallDetailPane({
  log,
  assistantId,
}: CallDetailPaneProps): ReactNode {
  // Summary-view daemons omit the sections on the list; the detail fetch
  // fills them in for the selected call. Payloads (raw request/response
  // JSON) load reactively and the wells fill when they land.
  const hasInlineSections = Boolean(
    log.requestSections || log.responseSections,
  );
  const { data: detail } = useLlmCallDetail(
    hasInlineSections ? undefined : assistantId,
    log.id,
  );
  const { data: payload } = useQuery(
    llmLogPayloadQueryOptions(assistantId, log.id),
  );

  const enriched: LLMRequestLogEntry = detail
    ? {
        ...log,
        requestSections: log.requestSections ?? detail.requestSections,
        responseSections: log.responseSections ?? detail.responseSections,
      }
    : log;

  const variant = callPaneVariant(enriched);
  const { title, accent } = variantIdentity(variant);

  return (
    <div
      className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto rounded-xl p-4"
      style={{ background: c.panel, border: `2px solid ${accent}` }}
    >
      <header className="flex items-baseline justify-between gap-3">
        <span className="text-[13px] font-semibold" style={{ color: accent }}>
          {title}
        </span>
        <span className="font-mono text-[9.5px]" style={{ color: c.text3 }}>
          {enriched.id}
        </span>
      </header>
      <StatRows log={enriched} variant={variant} />
      <PaneBody log={enriched} variant={variant} payload={payload} />
    </div>
  );
}

function StatRows({
  log,
  variant,
}: {
  log: LLMRequestLogEntry;
  variant: CallPaneVariant;
}): ReactNode {
  const summary = log.summary;
  const rows: Array<{ label: string; value: string; color?: string }> = [];

  if (variant === "assistant" || variant === "thinking") {
    if (summary?.model != null) {
      rows.push({
        label: t("chat:inspectPage.labelModel"),
        value: summary.model,
        color: c.text2,
      });
    }
    if (variant === "assistant") {
      if (summary?.estimatedCostUsd != null) {
        rows.push({
          label: t("chat:inspectPage.labelCost"),
          value: formatTimelineCost(summary.estimatedCostUsd),
          color: c.positive,
        });
      }
      rows.push({
        label: t("chat:inspectPage.labelStarted"),
        value: formatClockTime(log.createdAt),
        color: c.text2,
      });
      if (log.latency?.ttftMs != null) {
        rows.push({
          label: t("chat:inspectPage.labelTtft"),
          value: formatDurationMs(log.latency.ttftMs),
          color: c.text,
        });
      }
      if (log.latency?.providerDurationMs != null) {
        rows.push({
          label: t("chat:inspectPage.labelDecode"),
          value: formatDurationMs(log.latency.providerDurationMs),
          color: c.text,
        });
      }
      if (summary?.status != null) {
        rows.push({
          label: t("chat:inspectPage.labelStatus"),
          value: summary.status,
          color: c.text2,
        });
      }
      if (summary?.inputTokens != null || summary?.outputTokens != null) {
        rows.push({
          label: t("chat:inspectPage.labelTokens"),
          value: `↑ ${summary?.inputTokens ?? 0}  ↓ ${summary?.outputTokens ?? 0}`,
          color: c.text,
        });
      }
      if (
        summary?.cacheReadInputTokens != null &&
        summary.inputTokens != null &&
        summary.inputTokens > 0
      ) {
        rows.push({
          label: t("chat:inspectPage.labelCacheRead"),
          value: `${Math.round((summary.cacheReadInputTokens / summary.inputTokens) * 100)}%`,
          color: c.positive,
        });
      }
    } else {
      rows.push({
        label: t("chat:inspectPage.labelDuration"),
        value: formatDurationMs(log.latency?.ttftMs ?? summary?.durationMs),
        color: c.text,
      });
    }
  } else if (variant === "tool" || variant === "tool-in-flight") {
    if (summary?.model != null) {
      rows.push({
        label: t("chat:inspectPage.labelModel"),
        value: summary.model,
        color: c.text2,
      });
    }
    const toolName = summary?.toolCallNames?.[0];
    if (toolName != null) {
      rows.push({
        label: t("chat:inspectPage.labelTool"),
        value: toolName,
        color: c.text,
      });
    }
    if (variant === "tool") {
      rows.push({
        label: t("chat:inspectPage.labelDuration"),
        value: formatDurationMs(summary?.durationMs),
        color: c.text,
      });
    } else {
      rows.push({
        label: t("chat:inspectPage.labelStarted"),
        value: formatClockTime(log.createdAt),
        color: c.text2,
      });
      rows.push({
        label: t("chat:inspectPage.labelElapsed"),
        value: t("chat:inspectPage.rowAssistantInFlight"),
        color: c.mid,
      });
    }
  } else if (variant === "failed") {
    if (summary?.model != null) {
      rows.push({
        label: t("chat:inspectPage.labelModel"),
        value: summary.model,
        color: c.text2,
      });
    }
    rows.push({
      label: t("chat:inspectPage.labelStarted"),
      value: formatClockTime(log.createdAt),
      color: c.text2,
    });
    rows.push({
      label: t("chat:inspectPage.labelDuration"),
      value: formatDurationMs(summary?.durationMs),
      color: c.text,
    });
    if (log.error?.message != null) {
      rows.push({
        label: t("chat:inspectPage.labelError"),
        value: log.error.message,
        color: c.negative,
      });
    } else if (log.agentLoopExitReason != null) {
      rows.push({
        label: t("chat:inspectPage.labelExit"),
        value: log.agentLoopExitReason,
        color: c.negative,
      });
    }
  } else {
    if (summary?.model != null) {
      rows.push({
        label: t("chat:inspectPage.labelModel"),
        value: summary.model,
        color: c.text2,
      });
    }
    if (summary?.inputTokens != null && summary?.outputTokens != null) {
      rows.push({
        label: t("chat:inspectPage.labelTokens"),
        value: `${summary.inputTokens} → ${summary.outputTokens}`,
        color: c.text,
      });
    }
    rows.push({
      label: t("chat:inspectPage.labelDuration"),
      value: formatDurationMs(summary?.durationMs),
      color: c.text,
    });
  }

  return (
    <div className="flex flex-col">
      {rows.map((row) => (
        <div
          key={row.label}
          className="flex items-baseline justify-between gap-3 py-[3px]"
        >
          <span className="text-[10.5px]" style={{ color: c.text3 }}>
            {row.label}
          </span>
          <span
            className="truncate text-right font-mono text-[10.5px] font-semibold"
            style={{ color: row.color ?? c.text }}
            title={row.value}
          >
            {row.value}
          </span>
        </div>
      ))}
    </div>
  );
}

function PaneBody({
  log,
  variant,
  payload,
}: {
  log: LLMRequestLogEntry;
  variant: CallPaneVariant;
  payload:
    | {
        requestPayload: unknown;
        responsePayload: unknown;
      }
    | undefined;
}): ReactNode {
  switch (variant) {
    case "thinking": {
      const thinking = sectionText(log.responseSections, "thinking");
      return <MarkdownishBody text={thinking} />;
    }
    case "assistant":
      return (
        <>
          <WellSection label={t("chat:inspectPage.sectionRequest")}>
            {requestWell(log, payload)}
          </WellSection>
          <WellSection label={t("chat:inspectPage.sectionResponseRaw")}>
            {responseRawWell(log, payload)}
          </WellSection>
        </>
      );
    case "tool":
    case "tool-in-flight":
      return (
        <>
          <WellSection label={t("chat:inspectPage.sectionCall")}>
            {requestWell(log, payload)}
          </WellSection>
          <WellSection label={t("chat:inspectPage.sectionResponse")}>
            {log.responseSections ? (
              <JsonWell
                json={log.responseSections}
                ariaLabel={t("chat:inspectPage.wellToolResponseAria")}
              />
            ) : payload != null ? (
              <JsonWell
                json={payload.responsePayload}
                ariaLabel={t("chat:inspectPage.wellToolResponseAria")}
              />
            ) : (
              <PendingWell />
            )}
          </WellSection>
        </>
      );
    case "failed":
      return (
        <WellSection label={t("chat:inspectPage.sectionRequest")}>
          {requestWell(log, payload)}
        </WellSection>
      );
    case "compaction":
      return (
        <WellSection label={t("chat:inspectPage.sectionRequest")}>
          {requestWell(log, payload)}
        </WellSection>
      );
  }
}

function sectionText(
  sections: LLMContextSection[] | null | undefined,
  kind: string,
): string {
  if (!sections?.length) {
    return "";
  }
  return sections
    .filter((section) => section.kind === kind && section.text != null)
    .map((section) => section.text)
    .join("\n\n");
}

function MarkdownishBody({ text }: { text: string }): ReactNode {
  if (!text.trim()) {
    return (
      <p className="text-[11.5px]" style={{ color: c.text3 }}>
        {t("chat:inspectPage.noThinkingText")}
      </p>
    );
  }
  return (
    <div
      className="whitespace-pre-wrap text-[11.5px] leading-5"
      style={{ color: c.text2 }}
    >
      {text}
    </div>
  );
}

function WellSection({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}): ReactNode {
  return (
    <section className="flex flex-col gap-2">
      <span
        className="text-[9.5px] font-semibold tracking-[0.8px]"
        style={{ color: c.text3 }}
      >
        {label}
      </span>
      {children}
    </section>
  );
}

function requestWell(
  log: LLMRequestLogEntry,
  payload: { requestPayload: unknown } | undefined,
): ReactNode {
  if (payload != null && payload.requestPayload != null) {
    return (
      <JsonWell
        json={payload.requestPayload}
        ariaLabel={t("chat:inspectPage.wellRequestAria")}
        maxLines={24}
      />
    );
  }
  if (log.requestSections?.length) {
    return (
      <JsonWell
        json={log.requestSections}
        ariaLabel={t("chat:inspectPage.wellRequestSectionsAria")}
        maxLines={24}
      />
    );
  }
  return (
    <p className="text-[10.5px]" style={{ color: c.text3 }}>
      {t("chat:inspectPage.noRequestRecorded")}
    </p>
  );
}

function responseRawWell(
  log: LLMRequestLogEntry,
  payload: { responsePayload: unknown } | undefined,
): ReactNode {
  if (payload != null && payload.responsePayload != null) {
    return (
      <JsonWell
        json={payload.responsePayload}
        ariaLabel={t("chat:inspectPage.wellResponseRawAria")}
        maxLines={20}
      />
    );
  }
  if (log.responseSections?.length) {
    return (
      <JsonWell
        json={log.responseSections}
        ariaLabel={t("chat:inspectPage.wellResponseSectionsAria")}
        maxLines={20}
      />
    );
  }
  return (
    <p className="text-[10.5px]" style={{ color: c.text3 }}>
      {t("chat:inspectPage.noResponseRecorded")}
    </p>
  );
}

function PendingWell(): ReactNode {
  return (
    <div
      className="flex flex-col gap-2 rounded-lg p-4"
      style={{ background: c.inset, border: `1px solid ${c.mid}` }}
    >
      <span
        className="font-mono text-[11px] font-semibold"
        style={{ color: c.mid }}
      >
        {t("chat:inspectPage.runningWell")}
      </span>
      <span className="font-mono text-[10.5px]" style={{ color: c.text3 }}>
        {t("chat:inspectPage.streamingWell")}
      </span>
    </div>
  );
}
