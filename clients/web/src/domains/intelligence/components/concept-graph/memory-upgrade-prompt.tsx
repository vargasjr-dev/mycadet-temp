import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Sparkles } from "lucide-react";
import { useEffect } from "react";

import { memoryStatsOptions } from "@/domains/intelligence/memory-graph/get-memory-stats";
import { invalidateMemoryQueries } from "@/domains/intelligence/memory-graph/invalidate-memory-queries";
import { useTranslation } from "@/i18n";
import { Button } from "@mycadet/design-library";

import { CenteredMessage } from "./centered-message";
import {
  describeMemoryUnavailable,
  memoryStatusErrorCopy,
} from "./memory-unavailable-copy";

export interface MemoryUpgradePromptProps {
  assistantId: string;
  onOpenThread?: (message: string) => void;
}

export function MemoryUpgradePrompt({
  assistantId,
  onOpenThread,
}: MemoryUpgradePromptProps) {
  const { t } = useTranslation("intelligence");
  const queryClient = useQueryClient();
  // Deduped with the Memory page's own stats query by React Query, so this
  // costs no extra request.
  const stats = useQuery(memoryStatsOptions(assistantId));

  // Re-check on arrival. Both memory reads hold a 5-minute `staleTime`, and
  // every fix this surface offers happens elsewhere: the assistant flips
  // `memory.enabled` in a chat, or the user toggles it in Settings. Coming
  // straight back would otherwise replay the cached pre-fix answer and read as
  // "the thing I just did didn't work". The `assistantConfig` sync tag covers
  // the writes that publish one, but not every path does, so this surface does
  // not depend on that. Cheap by construction: `GET /memory-graph`
  // short-circuits before building whenever the graph is unsupported, which is
  // the only state this component renders in.
  useEffect(() => {
    invalidateMemoryQueries(queryClient, assistantId);
  }, [queryClient, assistantId]);

  // Say nothing until the tier is known: the fallback copy would otherwise
  // flash "isn't available" for a beat before resolving into "upgrade".
  if (stats.isLoading) {
    return null;
  }

  const tier = stats.data?.kind === "ready" ? stats.data.tier : undefined;
  // A failed stats read leaves `tier` undefined exactly as an older daemon
  // does, but the two mean opposite things: one is "this assistant can't tell
  // us", the other is "we couldn't ask". Only the first justifies telling
  // someone to update their assistant.
  const copy = stats.isError
    ? memoryStatusErrorCopy()
    : describeMemoryUnavailable(tier);

  // Bound to a const so it narrows inside the click handlers.
  const seed = copy.prompt;

  let action: React.ReactNode = null;
  if (copy.action === "upgrade" && onOpenThread && seed) {
    action = (
      <Button
        variant="primary"
        size="compact"
        leftIcon={<Sparkles />}
        onClick={() => {
          // The route's `onOpenThread` reports its own `chat_from_node`; this
          // is the narrower signal that says which chat, and why.
          onOpenThread(seed);
        }}
      >
        {t("memoryUpgradePrompt.upgradeMemory")}
      </Button>
    );
  } else if (copy.action === "retry") {
    action = (
      <Button
        variant="outlined"
        size="compact"
        leftIcon={<RefreshCw />}
        onClick={() => {
          void stats.refetch();
        }}
      >
        {t("memoryUpgradePrompt.tryAgain")}
      </Button>
    );
  } else if (copy.action === "settings" && onOpenThread && seed) {
    action = (
      <Button
        variant="primary"
        size="compact"
        leftIcon={<Sparkles />}
        onClick={() => {
          onOpenThread(seed);
        }}
      >
        {t("memoryUpgradePrompt.turnMemoryOn")}
      </Button>
    );
  }

  return (
    <CenteredMessage title={copy.title} detail={copy.detail} action={action} />
  );
}
