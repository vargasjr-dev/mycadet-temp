import { useEffect } from "react";

import { useInteractionStore } from "@/domains/chat/interaction-store";

export function useAcpAutoContinue(onContinue: () => void): void {
  const pendingAcpContinue = useInteractionStore.use.pendingAcpContinue();

  useEffect(() => {
    if (!pendingAcpContinue) {
      return;
    }
    const store = useInteractionStore.getState();
    store.clearAcpContinue();
    store.dismissAcpConnect();
    onContinue();
  }, [pendingAcpContinue, onContinue]);
}
