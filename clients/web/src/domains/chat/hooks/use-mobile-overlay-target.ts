import { useEffect, useState } from "react";

import { useIsMobile } from "@/hooks/use-is-mobile";

export function useMobileOverlayTarget(): HTMLElement | null {
  const isMobile = useIsMobile();
  const [target, setTarget] = useState<HTMLElement | null>(null);

  useEffect(() => {
    setTarget(isMobile ? document.getElementById("viewport-overlays") : null);
  }, [isMobile]);

  return target;
}
