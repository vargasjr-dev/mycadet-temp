/**
 * The assistant's tool calls, newest first, with filters for the outcome and
 * the tool. A row opens to show the call's input and the start of its result.
 *
 */

import {
  Button,
  Collapsible,
  Tag,
  type TagTone,
} from "@mycadet/design-library";
import { Select } from "@mycadet/design-library/components/select";
import { ChevronRight, Loader2 } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";

import { useTranslation } from "@/i18n";
import { formatFullLocalDate, formatRelativeDate } from "@/utils/format-date";
import { routes } from "@/utils/routes";

import type {
  ToolActivity,
  ToolActivityFilter,
  ToolActivityOutcome,
} from "./use-tool-activity";

const ALL = "all";

const OUTCOME_TONE: Record<ToolActivityOutcome, TagTone> = {
  ran: "neutral",
  failed: "negative",
  blocked: "warning",
};

export interface ToolActivityViewProps {
  invocations: ToolActivity[];
  toolNames: string[];
  filter: ToolActivityFilter;
  onFilterChange: (filter: ToolActivityFilter) => void;
  isPending: boolean;
  isError: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => void;
  onRetry: () => void;
}

export function ToolActivityView({
  invocations,
  toolNames,
  filter,
  onFilterChange,
  isPending,
  isError,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
  onRetry,
}: ToolActivityViewProps) {
  const { t } = useTranslation("settings");
  const filtered = Boolean(filter.outcome || filter.toolName);

  const outcomeOptions = [
    { value: ALL, label: t("activity.allOutcomes") },
    { value: "ran", label: t("activity.outcome.ran") },
    { value: "failed", label: t("activity.outcome.failed") },
    { value: "blocked", label: t("activity.outcome.blocked") },
  ];
  // A tool chosen before the list knew it still needs an option to show.
  const toolOptions = [
    { value: ALL, label: t("activity.allTools") },
    ...[
      ...new Set([...toolNames, ...(filter.toolName ? [filter.toolName] : [])]),
    ].map((name) => ({ value: name, label: name })),
  ];

  return (
    <div className="flex flex-col gap-4">
      <p
        className="text-body-medium-lighter"
        style={{ color: "var(--content-secondary)" }}
      >
        {t("activity.description")}
      </p>

      <div className="flex flex-wrap gap-2">
        <Select<string>
          aria-label={t("activity.outcomeFilterAria")}
          value={filter.outcome ?? ALL}
          options={outcomeOptions}
          onChange={(value) =>
            onFilterChange({
              ...filter,
              outcome: parseOutcome(value),
            })
          }
        />
        <Select<string>
          aria-label={t("activity.toolFilterAria")}
          value={filter.toolName ?? ALL}
          options={toolOptions}
          menuMaxHeight={320}
          onChange={(value) =>
            onFilterChange({
              ...filter,
              toolName: value === ALL ? undefined : value,
            })
          }
        />
      </div>

      {isPending ? (
        <div className="flex justify-center py-12">
          <Loader2
            size={20}
            className="animate-spin"
            style={{ color: "var(--content-tertiary)" }}
          />
        </div>
      ) : isError ? (
        <Note>
          {t("activity.loadFailed")}{" "}
          <Button variant="ghost" size="compact" onClick={onRetry}>
            {t("activity.retry")}
          </Button>
        </Note>
      ) : invocations.length === 0 ? (
        <Note>{filtered ? t("activity.noMatches") : t("activity.empty")}</Note>
      ) : (
        <>
          <Collapsible.Root
            type="multiple"
            className="flex flex-col overflow-hidden rounded-md border"
            style={{ borderColor: "var(--border-base)" }}
          >
            {invocations.map((invocation) => (
              <ActivityRow
                key={invocation.id}
                invocation={invocation}
                scoped={Boolean(filter.conversationId)}
              />
            ))}
          </Collapsible.Root>
          {hasNextPage ? (
            <div className="flex justify-center">
              <Button
                variant="ghost"
                disabled={isFetchingNextPage}
                leftIcon={
                  isFetchingNextPage ? (
                    <Loader2 className="animate-spin" />
                  ) : undefined
                }
                onClick={onLoadMore}
              >
                {t("activity.loadMore")}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function parseOutcome(value: string): ToolActivityOutcome | undefined {
  return value === "ran" || value === "failed" || value === "blocked"
    ? value
    : undefined;
}

function Note({ children }: { children: ReactNode }) {
  return (
    <p
      className="rounded-md border px-4 py-10 text-center text-body-medium-lighter"
      style={{
        borderColor: "var(--border-base)",
        color: "var(--content-tertiary)",
      }}
    >
      {children}
    </p>
  );
}

function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(1)} s`;
  }
  return `${Math.round(ms / 60_000)} min`;
}

/** The input as indented JSON, or as it was stored when it does not parse. */
function formatInput(input: string): string {
  try {
    return JSON.stringify(JSON.parse(input), null, 2);
  } catch {
    return input;
  }
}

function ActivityRow({
  invocation,
  scoped,
}: {
  invocation: ToolActivity;
  scoped: boolean;
}) {
  const { t } = useTranslation("settings");
  const when = new Date(invocation.createdAt).toISOString();
  return (
    <Collapsible.Item
      value={invocation.id}
      className="border-b last:border-b-0"
      style={{ borderColor: "var(--border-base)" }}
    >
      <Collapsible.Trigger className="group flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-[var(--surface-hover)]">
        <ChevronRight
          className="h-4 w-4 shrink-0 transition-transform group-data-[state=open]:rotate-90"
          style={{ color: "var(--content-tertiary)" }}
          aria-hidden
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            className="truncate pb-0.5 font-mono text-body-medium-default"
            style={{ color: "var(--content-default)" }}
          >
            {invocation.toolName}
          </span>
          <span
            className="truncate pb-0.5 text-body-small-lighter"
            style={{ color: "var(--content-tertiary)" }}
            title={formatFullLocalDate(when)}
          >
            {formatRelativeDate(when)}
            {" · "}
            {formatDuration(invocation.durationMs)}
            {" · "}
            {invocation.conversationTitle ?? t("activity.untitledConversation")}
          </span>
        </span>
        <Tag tone={OUTCOME_TONE[invocation.outcome]}>
          {t(`activity.outcome.${invocation.outcome}`)}
        </Tag>
      </Collapsible.Trigger>
      <Collapsible.Content
        className="flex flex-col gap-3 border-t px-4 py-3"
        style={{ borderColor: "var(--border-base)" }}
      >
        <Detail label={t("activity.input")}>
          {formatInput(invocation.input)}
        </Detail>
        <Detail label={t("activity.result")}>
          {invocation.result || t("activity.noResult")}
        </Detail>
        <p
          className="text-body-small-lighter"
          style={{ color: "var(--content-tertiary)" }}
        >
          {t("activity.risk", { level: invocation.riskLevel })}
          {invocation.model ? ` · ${invocation.model}` : ""}
          {" · "}
          <Link
            to={routes.conversation(invocation.conversationId)}
            className="underline underline-offset-2"
            style={{ color: "var(--content-secondary)" }}
          >
            {t("activity.openConversation")}
          </Link>
          {!scoped && (
            <>
              {" · "}
              <Link
                className="underline underline-offset-2"
                to={routes.settings.monitoringForConversation(
                  invocation.conversationId,
                )}
              >
                {t("activity.conversationTools")}
              </Link>
            </>
          )}
        </p>
      </Collapsible.Content>
    </Collapsible.Item>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span
        className="text-label-small-default"
        style={{ color: "var(--content-secondary)" }}
      >
        {label}
      </span>
      <pre
        className="max-h-64 overflow-auto rounded-md px-3 py-2 font-mono text-body-small-default break-words whitespace-pre-wrap"
        style={{
          background: "var(--surface-base)",
          color: "var(--content-default)",
        }}
      >
        {children}
      </pre>
    </div>
  );
}
