import { useCallback, useEffect, useState } from "react";

export function useDraftOverride<T>(
  serverValue: T,
): [T, (draft: T | undefined) => void] {
  const [draft, setDraft] = useState<{ value: T } | undefined>(undefined);

  useEffect(() => {
    if (draft !== undefined && serverValue === draft.value) {
      setDraft(undefined);
    }
  }, [serverValue, draft]);

  const effective = draft !== undefined ? draft.value : serverValue;
  const updateDraft = useCallback(
    (d: T | undefined) => setDraft(d === undefined ? undefined : { value: d }),
    [],
  );
  return [effective, updateDraft];
}
