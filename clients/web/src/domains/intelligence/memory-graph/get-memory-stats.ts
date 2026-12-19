import { queryOptions } from "@tanstack/react-query";

import { memoryStatsGet } from "@/generated/daemon/sdk.gen";
import {
  ApiError,
  assertHasResponse,
  extractErrorMessage,
} from "@/utils/api-errors";

/** Coarse memory tier, mirroring the daemon's `memoryTier()` buckets. */
export type MemoryTier = "off" | "v1" | "v2" | "v3";

export type MemoryStatsResult =
  | {
      kind: "ready";
      concepts: number;
      graphSupported: boolean;
      tier: MemoryTier | undefined;
    }
  | { kind: "unsupported" };

export function conceptPageCount(
  result: MemoryStatsResult | undefined,
): number | undefined {
  if (result?.kind !== "ready") {
    return undefined;
  }
  const hasCorpus = result.tier
    ? result.tier === "v2" || result.tier === "v3"
    : result.graphSupported;
  return hasCorpus ? result.concepts : undefined;
}

const FAILURE_MESSAGE = "Failed to load memory stats.";

export function memoryStatsOptions(assistantId: string) {
  return queryOptions<MemoryStatsResult>({
    queryKey: ["memory-stats", assistantId] as const,
    staleTime: 5 * 60_000,
    queryFn: async (): Promise<MemoryStatsResult> => {
      const { data, error, response } = await memoryStatsGet({
        path: { assistant_id: assistantId },
        throwOnError: false,
      });

      assertHasResponse(response, error, FAILURE_MESSAGE);

      // An assistant/daemon predating the `/memory/stats` route answers 404;
      // treat that as "not supported here" so the card omits its count instead
      // of showing a wrong 0 (BACKWARDS_COMPAT read rule).
      if (response.status === 404) {
        return { kind: "unsupported" };
      }

      if (!response.ok) {
        throw new ApiError(
          response.status,
          extractErrorMessage(error, response, FAILURE_MESSAGE),
        );
      }

      return {
        kind: "ready",
        concepts: data?.concepts ?? 0,
        graphSupported: data?.graph_supported ?? true,
        tier: data?.tier,
      };
    },
  });
}
