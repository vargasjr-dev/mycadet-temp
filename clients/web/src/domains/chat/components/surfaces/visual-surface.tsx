import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";

import { handleAppViewerAction } from "@/domains/chat/app-viewer-actions";
import type { Surface } from "@/domains/chat/types/types";
import { useDocumentTheme } from "@/hooks/use-document-theme";
import { useWidgetFontCss } from "@/hooks/use-widget-font-css";
import { useWidgetTokenStyle } from "@/hooks/use-widget-token-style";
import { openExternalUrl } from "@/runtime/browser";
import {
  injectWidgetBridge,
  isRelayableExternalHref,
} from "@/utils/sandbox-bridge";
import { useTranslation } from "@/i18n";

interface VisualSurfaceData {
  html?: string;
  height?: number;
}

/** Bounds on the widget-reported height, so a runaway report can't take over
 *  the transcript or collapse the frame to nothing. */
const MIN_HEIGHT = 80;
const MAX_HEIGHT = 1400;
const DEFAULT_HEIGHT = 300;

function clampHeight(height: number): number {
  return Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.round(height)));
}

/** Stable 32-bit hash of a string, used to remount the iframe when the document
 *  it renders changes. */
function hashString(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
  }
  return hash;
}

export function VisualSurface({ surface }: { surface: Surface }) {
  const { t } = useTranslation("chat");
  const navigate = useNavigate();
  // The relay replaces the entry the transcript is on, so what that entry
  // records (the app it was opened from) has to ride along with it.
  const { state: entryState } = useLocation();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const theme = useDocumentTheme();
  const fontCss = useWidgetFontCss();
  const tokenStyle = useWidgetTokenStyle(theme);

  const data = surface.data as VisualSurfaceData | undefined;
  const html = typeof data?.html === "string" ? data.html : "";
  const frameId = surface.surfaceId;

  const srcDoc = useMemo(
    () => injectWidgetBridge(html, frameId, tokenStyle + fontCss),
    [html, frameId, fontCss, tokenStyle],
  );

  const iframeKey = `visual-${frameId}-${hashString(srcDoc)}`;

  const initialHeight = clampHeight(
    typeof data?.height === "number" && Number.isFinite(data.height)
      ? data.height
      : DEFAULT_HEIGHT,
  );
  // Height belongs to the mounted document, so a remount restarts from the
  // surface's declared height instead of inheriting the previous widget's.
  const [heightState, setHeightState] = useState({
    key: iframeKey,
    height: initialHeight,
  });
  if (heightState.key !== iframeKey) {
    setHeightState({ key: iframeKey, height: initialHeight });
  }

  useEffect(() => {
    const handler = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || msg.frameId !== frameId) {
        return;
      }
      if (event.source !== iframeRef.current?.contentWindow) {
        return;
      }
      if (msg.type === "cadet_widget_height") {
        const reported = Number(msg.height);
        if (!Number.isFinite(reported)) {
          return;
        }
        const next = clampHeight(reported);
        setHeightState((prev) =>
          prev.height === next ? prev : { ...prev, height: next },
        );
        return;
      }
      if (msg.type === "cadet_widget_prompt") {
        // A sandboxed widget can read its own frameId and post without a
        // click, so the relay is gated on a transient user activation the
        // same way `cadet_open_link` is.
        if (!navigator.userActivation?.isActive) {
          return;
        }
        const prompt = typeof msg.prompt === "string" ? msg.prompt.trim() : "";
        if (!prompt) {
          return;
        }
        handleAppViewerAction(
          { navigate, isMobile: false, state: entryState },
          "relay_prompt",
          { prompt },
        );
        return;
      }
      if (msg.type === "cadet_open_link") {
        // Stops markup that phones home on load or in a loop, and nothing
        // more: an activation says the user clicked somewhere in the frame,
        // not that they clicked this link. See the accepted one-click egress
        // path in the component docstring before treating this as a boundary.
        if (!navigator.userActivation?.isActive) {
          return;
        }
        if (!isRelayableExternalHref(msg.href)) {
          return;
        }
        void openExternalUrl(msg.href.trim());
      }
    };

    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [frameId, navigate, entryState]);

  if (!html) {
    return null;
  }

  return (
    <div className="w-full overflow-hidden rounded-lg">
      <iframe
        ref={iframeRef}
        key={iframeKey}
        srcDoc={srcDoc}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        title={surface.title || t("visualSurface.visual")}
        style={{
          width: "100%",
          height: `${heightState.height}px`,
          border: "none",
          display: "block",
        }}
      />
    </div>
  );
}
