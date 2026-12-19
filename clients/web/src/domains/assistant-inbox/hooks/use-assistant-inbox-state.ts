import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { useEmailAddresses, emailKeys } from "@/lib/email-api";
import { useDomains, domainKeys } from "@/lib/assistant-domains";
import {
  getActiveAssistantId,
  getAssistantName,
} from "@/stores/resolved-assistant-store";
import { useEnvironmentStore } from "@/stores/environment-store";

import { resolveInboxStatus, type InboxStatus } from "../resolve-inbox-status";

export interface AssistantInboxState {
  status: InboxStatus;
  /** The assistant id the routes key on. */
  assistantId: string;
  /** The assistant as the store lists it; falls back to the name given. */
  assistantName: string;
  /** The public handle, which is the subdomain of the address. */
  handle: string;
  /** Whether a domain row exists already, so setup knows what to create. */
  hasDomain: boolean;
  /** The registered address, once there is one. */
  address: string | null;
  /** Its platform id, which the usage endpoint keys on. */
  addressId: string | null;
  rootDomain: string;
  /** Re-read the address and domain lists, after setup registers them. */
  refreshAddresses: () => Promise<void>;
}

export function useAssistantInboxState(
  fallbackName: string,
): AssistantInboxState {
  const queryClient = useQueryClient();
  const rootDomain = useEnvironmentStore.use.emailRootDomain();

  const assistantId = getActiveAssistantId();

  const addressesQuery = useEmailAddresses(assistantId);
  const domainsQuery = useDomains(assistantId);

  const addresses = addressesQuery.data;
  const domain = domainsQuery.data?.[0];

  const refreshAddresses = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: emailKeys.emailAddresses(assistantId),
      }),
      queryClient.invalidateQueries({
        queryKey: domainKeys.domains(assistantId),
      }),
    ]);
  }, [queryClient, assistantId]);

  return {
    status: resolveInboxStatus({
      addressCount: addresses?.length,
      domainsSettled: domainsQuery.isFetched,
    }),
    assistantId,
    assistantName: getAssistantName() || fallbackName,
    handle: domain?.subdomain ?? assistantId,
    hasDomain: !!domain,
    address: addresses?.[0]?.address ?? null,
    addressId: addresses?.[0]?.id ?? null,
    rootDomain,
    refreshAddresses,
  };
}
