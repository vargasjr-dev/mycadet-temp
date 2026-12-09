/**
 * The conversation summary pane — the detail column's no-selection state
 * (board 06): the conversation's identifier and its headline numbers.
 */

import type { ReactNode } from "react";

import { t } from "@/i18n";
import { inspectorColors as c } from "@/domains/chat/inspector/inspector-tokens";
import {
  formatClockTime,
  formatTimelineCost,
} from "@/domains/chat/inspector/timeline/timeline-format";

interface ConversationPanelProps {
  conversationId: string;
  turns: number;
  calls: number;
  costUsd: number | null | undefined;
  startedMs: number | null | undefined;
}

export function ConversationPanel({
  conversationId,
  turns,
  calls,
  costUsd,
  startedMs,
}: ConversationPanelProps): ReactNode {
  const rows: Array<{ label: string; value: string; color: string }> = [
    {
      label: t("chat:inspectPage.labelTurns"),
      value: String(turns),
      color: c.text,
    },
    {
      label: t("chat:inspectPage.labelCalls"),
      value: String(calls),
      color: c.text,
    },
    {
      label: t("chat:inspectPage.labelCost"),
      value:
        costUsd != null
          ? t("chat:inspectPage.costTotalSuffix", {
              cost: formatTimelineCost(costUsd),
            })
          : "—",
      color: c.positive,
    },
    {
      label: t("chat:inspectPage.labelStarted"),
      value: formatClockTime(startedMs),
      color: c.text2,
    },
  ];

  return (
    <div
      className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto rounded-xl p-4"
      style={{ background: c.panel, border: `1px solid ${c.border}` }}
    >
      <header className="flex items-baseline justify-between gap-3">
        <span className="text-[13px] font-semibold" style={{ color: c.text }}>
          {t("chat:inspectPage.paneConversation")}
        </span>
        <span className="font-mono text-[9.5px]" style={{ color: c.text3 }}>
          {conversationId}
        </span>
      </header>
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
              className="font-mono text-[10.5px] font-semibold"
              style={{ color: row.color }}
            >
              {row.value}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
