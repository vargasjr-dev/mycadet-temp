import { useQuery } from "@tanstack/react-query";

import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import { configGetOptions } from "@/generated/daemon/@tanstack/react-query.gen";

/**
 * Whether Inspect affordances should render.
 *
 * Aligned with the daemon's `llmRequestLogs.enabled` master switch — the same
 * config that decides whether the underlying data is recorded at all. With
 * logging off the inspector's read routes answer `LLM_REQUEST_LOGS_DISABLED`,
 * so there is nothing to inspect and the entry points (message hover actions,
 * conversation header, side-menu rows) hide instead of dead-ending.
 *
 * Defaults to showing: `enabled` defaults to `true` daemon-side, the raw
 * config omits the block entirely when the user never touched it, and while
 * the config query is in flight (or against an older daemon without the
 * config endpoint) the buttons must not flash away. The inspect page itself
 * still owns the disabled state for deep links — its enable-logging toggle
 * invalidates this same query, so the buttons reappear without a reload.
 */
export function useInspectAvailable(): boolean {
  const assistantId = useActiveAssistantId();
  const { data: config } = useQuery({
    ...configGetOptions({ path: { assistant_id: assistantId } }),
    enabled: assistantId.length > 0,
    staleTime: 60_000,
  });
  // Mirrors the daemon's own read idiom (llm-request-logs-access.ts):
  // only an explicit `false` turns the feature off.
  return config?.llmRequestLogs?.enabled !== false;
}
