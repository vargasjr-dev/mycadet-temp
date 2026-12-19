import { useCallback, useEffect, useState } from "react";

import { captureError } from "@/lib/error-reporting/capture-error";

export const CONNECTING_STUCK_TIMEOUT_MS = 30_000;

export function useStuckConnecting(
  connectingReason: string | null,
  timeoutMs: number = CONNECTING_STUCK_TIMEOUT_MS,
): { connectingStuck: boolean; resetStuckConnecting: () => void } {
  const [stuck, setStuck] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (connectingReason === null) {
      setStuck(false);
      return;
    }
    const timer = setTimeout(() => {
      setStuck(true);
      captureError(
        new Error(`Chat stuck in Connecting state (${connectingReason})`),
        {
          context: "chat.connecting_stuck",
          tags: { reason: connectingReason },
          extra: { timeoutMs, attempt },
        },
      );
    }, timeoutMs);
    return () => clearTimeout(timer);
  }, [connectingReason, timeoutMs, attempt]);

  const resetStuckConnecting = useCallback(() => {
    setStuck(false);
    setAttempt((n) => n + 1);
  }, []);

  return { connectingStuck: stuck, resetStuckConnecting };
}
