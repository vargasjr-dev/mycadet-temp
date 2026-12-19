import {
  queryOptions,
  useQuery,
  type QueryClient,
} from "@tanstack/react-query";
import { getPendingInteractions } from "@/domains/chat/api/interactions";

const pendingKey = (assistantId: string) =>
  ["pending-interactions", assistantId] as const;

export function pendingInteractionsQuery(
  assistantId: string,
  conversationId: string,
) {
  return queryOptions({
    queryKey: [...pendingKey(assistantId), conversationId],
    queryFn: () => getPendingInteractions(assistantId, conversationId),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
}

export function usePendingInteractions(
  assistantId: string,
  conversationId: string,
) {
  return useQuery(pendingInteractionsQuery(assistantId, conversationId));
}

export function invalidatePendingInteractions(
  client: QueryClient,
  assistantId: string,
  conversationId?: string,
) {
  const queryKey = conversationId
    ? pendingInteractionsQuery(assistantId, conversationId).queryKey
    : pendingKey(assistantId);
  // A registration can race the first snapshot. TanStack otherwise reuses
  // that still-running read even though it predates the event.
  const filters = { queryKey };
  void client.cancelQueries(filters);
  return client.invalidateQueries(filters);
}
