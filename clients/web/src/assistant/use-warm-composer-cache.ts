import { useQuery } from "@tanstack/react-query";

import { composerGlobalThresholdOptions } from "@/domains/chat/utils/draft-composer-configuration";
import {
  composerSettingsGetOptions,
  configGetOptions,
} from "@/generated/daemon/@tanstack/react-query.gen";
import { assistantCapabilityOptions } from "@/hooks/use-assistant-capability";
import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";

/**
 * Pre-warms the composer's configuration cache the moment a real assistant
 * id exists.
 *
 * The composer's draft-initialization waits on config, global thresholds,
 * the composerSettings capability, and (when supported) the preferences
 * read. Without this warm-up, the first conversation opening — e.g. the
 * send flow mounting the composer — is what triggers those dials, so a
 * first send pays four reads ahead of the message. Mounted at the root
 * layout instead: the dials happen once at boot/resolution time, and by
 * the time a message is being sent every composer mount reads warm cache —
 * the send flow dials only the send API.
 *
 * The window is long because the underlying data is daemon-static between
 * writes: config PATCHes write the server's response straight into the
 * cache (configGetSetQueryData), and thresholds/settings saves invalidate
 * the same way, so a long window never serves stale writes.
 */
const WARM_STALE_TIME_MS = 10 * 60_000;

export function useWarmComposerCache(): void {
  const assistantId = useActiveAssistantId();

  const capability = useQuery({
    ...assistantCapabilityOptions("composerSettings", assistantId),
    staleTime: WARM_STALE_TIME_MS,
  });
  const supported = capability.data === true;

  useQuery({
    ...configGetOptions({ path: { assistant_id: assistantId ?? "" } }),
    // The empty fallback never dials — the enabled gate stops the query,
    // and the transport contract (assertScopedAssistantsPath) refuses a
    // collapsed scoped path if a future caller drops the gate.
    enabled: !!assistantId,
    staleTime: WARM_STALE_TIME_MS,
  });
  useQuery({
    ...composerGlobalThresholdOptions(assistantId ?? ""),
    enabled: !!assistantId,
    staleTime: WARM_STALE_TIME_MS,
  });
  useQuery({
    ...composerSettingsGetOptions({
      path: { assistant_id: assistantId ?? "" },
    }),
    enabled: !!assistantId && supported,
    staleTime: WARM_STALE_TIME_MS,
  });
}
