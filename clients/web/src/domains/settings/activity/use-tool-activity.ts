import { infiniteQueryOptions, useInfiniteQuery } from "@tanstack/react-query";

import { auditGet } from "@/generated/daemon/sdk.gen";
import type {
  AuditGetData,
  AuditGetResponse,
} from "@/generated/daemon/types.gen";

export type ToolActivity = AuditGetResponse["invocations"][number];
export type ToolActivityOutcome = ToolActivity["outcome"];

export interface ToolActivityFilter {
  toolName?: string;
  outcome?: ToolActivityOutcome;
}

const PAGE_SIZE = 50;

export function toolActivityQueryOptions(
  assistantId: string,
  filter: ToolActivityFilter,
) {
  return infiniteQueryOptions({
    queryKey: ["toolActivity", assistantId, filter],
    queryFn: async ({ pageParam }): Promise<AuditGetResponse> => {
      const query: AuditGetData["query"] = {
        limit: PAGE_SIZE,
        ...(pageParam ? { before: pageParam } : {}),
        ...(filter.toolName ? { toolName: filter.toolName } : {}),
        ...(filter.outcome ? { outcome: filter.outcome } : {}),
      };
      const { data } = await auditGet({
        path: { assistant_id: assistantId },
        query,
        throwOnError: true,
      });
      return data;
    },
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // An assistant that predates this page refuses the request every time.
    retry: false,
  });
}

/** The tool calls the assistant made, newest first, a page at a time. */
export function useToolActivity(
  assistantId: string,
  filter: ToolActivityFilter,
) {
  const query = useInfiniteQuery(toolActivityQueryOptions(assistantId, filter));
  const pages = query.data?.pages ?? [];
  return {
    invocations: pages.flatMap((page) => page.invocations),
    // Only the first page names the tools.
    toolNames: pages[0]?.toolNames ?? [],
    isPending: query.isPending,
    isError: query.isError,
    hasNextPage: query.hasNextPage,
    isFetchingNextPage: query.isFetchingNextPage,
    fetchNextPage: () => void query.fetchNextPage(),
    refetch: () => void query.refetch(),
  };
}
