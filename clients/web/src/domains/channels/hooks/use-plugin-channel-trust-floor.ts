import { useCallback, useMemo } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  assistantChannelAdmissionPolicyListOptions,
  assistantChannelAdmissionPolicyListQueryKey,
} from "@/generated/gateway/@tanstack/react-query.gen";
import {
  setChannelPolicy,
  toChannelPolicyViews,
} from "@/lib/channel-admission-policy/api";
import type { AdmissionPolicy } from "@/lib/channel-admission-policy/types";
import { useSupportsChannelTrustFloors } from "@/lib/backwards-compat/channel-trust-floors";
import { toastOnError } from "@/utils/mutation-error";

/** The one channel id every plugin channel's inbound is admitted under. */
const PLUGIN_CHANNEL_TYPE = "plugin";

export interface PluginChannelTrustFloor {
  /** The stored floor, or `undefined` while loading or when unsupported. */
  policy?: AdmissionPolicy;
  /** True until the floor has loaded at least once. */
  isLoading: boolean;
  /** True when the floor failed to load. */
  isError: boolean;
  /** True while a write is in flight. */
  isSaving: boolean;
  /**
   * Persist a floor, or `undefined` when this gateway has no floors at all.
   * Absent means the control renders nowhere rather than offering a setting
   * the gateway would refuse.
   */
  onChange?: (policy: AdmissionPolicy) => void;
}

export function usePluginChannelTrustFloor(
  assistantId: string,
): PluginChannelTrustFloor {
  const queryClient = useQueryClient();
  const enabled = useSupportsChannelTrustFloors();

  const pathOptions = useMemo(
    () => ({ path: { assistant_id: assistantId } }),
    [assistantId],
  );
  const queryKey = useMemo(
    () => assistantChannelAdmissionPolicyListQueryKey(pathOptions),
    [pathOptions],
  );

  const query = useQuery({
    ...assistantChannelAdmissionPolicyListOptions(pathOptions),
    enabled: enabled && Boolean(assistantId),
    select: toChannelPolicyViews,
  });

  const mutation = useMutation({
    mutationFn: (policy: AdmissionPolicy) =>
      setChannelPolicy(assistantId, PLUGIN_CHANNEL_TYPE, policy),
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
    onError: toastOnError("Failed to save channel policy"),
  });

  const onChange = useCallback(
    (policy: AdmissionPolicy) => {
      mutation.mutate(policy);
    },
    [mutation],
  );

  if (!enabled) {
    return {
      policy: undefined,
      isLoading: false,
      isError: false,
      isSaving: false,
      onChange: undefined,
    };
  }

  return {
    policy: query.data?.find((p) => p.channelType === PLUGIN_CHANNEL_TYPE)
      ?.policy,
    // `isPending` stays true until the first successful fetch, so the control
    // can hold rather than flash the default over a stored non-default floor
    // and let it be overwritten.
    isLoading: query.isPending,
    isError: query.isError,
    isSaving: mutation.isPending,
    onChange,
  };
}
