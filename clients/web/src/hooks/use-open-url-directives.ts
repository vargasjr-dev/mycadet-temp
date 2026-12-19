import { useNavigate } from "react-router";

import { toast } from "@mycadet/design-library/components/toast";

import {
  dispatchOpenUrl,
  openUrlInPopupOrTab,
} from "@/domains/chat/utils/oauth-popup-links";
import { useBusSubscription } from "@/hooks/use-bus-subscription";
import { t } from "@/i18n";
import { useIsNativePlatform } from "@/runtime/native-platform";
import { canHandleForegroundDirective } from "@/runtime/window-attention";
import type { AssistantEventEnvelope } from "@mycadet/assistant-api";

/** Keep the retry visible long enough to notice and click. */
const BLOCKED_OPEN_TOAST_DURATION_MS = 15_000;

export function handleOpenUrlDirectiveEnvelope(
  envelope: AssistantEventEnvelope,
  deps: { isNative: boolean; push: (path: string) => void },
): void {
  const event = envelope.message;
  if (event.type !== "open_url") {
    return;
  }
  if (envelope.conversationId !== undefined || event.conversationId) {
    return;
  }

  if (!canHandleForegroundDirective(deps.isNative)) {
    return;
  }

  const outcome = dispatchOpenUrl(event.url, deps);
  if (outcome.kind === "blocked") {
    // The toast action runs from a real click, which browsers never block.
    toast.warning(t("useOpenUrlDirectives.blocked"), {
      duration: BLOCKED_OPEN_TOAST_DURATION_MS,
      action: {
        label: t("useOpenUrlDirectives.openPage"),
        onClick: () => {
          openUrlInPopupOrTab(outcome.url);
        },
      },
    });
  }
}

export function useOpenUrlDirectives(): void {
  const navigate = useNavigate();
  const isNative = useIsNativePlatform();

  useBusSubscription("sse.event", (envelope) => {
    handleOpenUrlDirectiveEnvelope(envelope, {
      isNative,
      push: (path) => {
        void navigate(path);
      },
    });
  });
}
