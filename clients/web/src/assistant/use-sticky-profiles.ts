import { useEffect, useState } from "react";

import type { ConfigGetResponse } from "@/generated/daemon/types.gen";

type Llm = ConfigGetResponse["llm"];

/** The `llm.profiles` map as served by `GET /v1/config`. */
export type ProfileMap = NonNullable<NonNullable<Llm>["profiles"]>;

export interface StickyProfiles {
  profiles: ProfileMap;
  profileOrder: string[];
}

const EMPTY: StickyProfiles = { profiles: {}, profileOrder: [] };

export function useStickyProfiles(
  llm: Llm | undefined,
  resetKey?: string,
): StickyProfiles {
  const liveProfiles = llm?.profiles;
  const liveOrder = llm?.profileOrder;
  const hasLive = !!liveProfiles && Object.keys(liveProfiles).length > 0;

  const [sticky, setSticky] = useState<StickyProfiles>(EMPTY);

  // Reset the retained snapshot when the context changes (React's "adjust state
  // during render" pattern). Runs before the effect below so a context switch
  // never serves the previous context's stale profiles.
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    setSticky(EMPTY);
  }

  useEffect(() => {
    if (hasLive) {
      setSticky({ profiles: liveProfiles, profileOrder: liveOrder ?? [] });
    }
  }, [hasLive, liveProfiles, liveOrder]);

  if (hasLive) {
    return { profiles: liveProfiles, profileOrder: liveOrder ?? [] };
  }
  return resetKey !== prevResetKey ? EMPTY : sticky;
}
