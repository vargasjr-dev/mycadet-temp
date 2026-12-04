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
 * Defaults to hidden: the buttons only come back once the config positively
 * confirms logging is on. The daemon materializes schema defaults into every
 * config answer (`getConfig()` runs `applyNestedDefaults`), so an untouched
 * config still reads `enabled: true` — but an in-flight query, a fetch
 * failure, or an older daemon without the `/v1/config` endpoint all read as
 * "unknown", and unknown keeps the buttons down. The inspect page itself
 * still owns the disabled state for deep links — its enable-logging toggle
 * invalidates this same query, so the buttons reappear without a reload.
 */
export function useInspectAvailable(): boolean {
  const assistantId = useActiveAssistantId();
  const { data: config } = useQuery({
    ...configGetOptions({ path: { assistant_id: assistantId } }),
    staleTime: 60_000,
  });
  return config?.llmRequestLogs?.enabled === true;
}
