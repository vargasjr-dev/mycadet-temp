import { MessageSquareText, Settings as SettingsIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";

import {
  Button,
  PanelItem,
  SideMenu,
  useSideMenuCollapsed,
} from "@mycadet/design-library";

import { requestShareFeedback } from "@/lib/auth/request-share-feedback";
import { prefetchRoute } from "@/lib/prefetch-route";
import { routes } from "@/utils/routes";

import { SIDEBAR_PILL_GAP_CLASSES } from "@/components/sidebar-nav-geometry";
import { useTranslation } from "@/i18n";

export interface SidebarFooterActionsProps {
  /**
   * `rail` is the desktop sidebar's footer row; `overlay` is the mobile
   * drawer's floating pill row, whose controls sit beside New Chat rather
   * than inside a rail. The rail's collapsed state is read from context.
   */
  presentation?: "rail" | "overlay";
}

/** True when this page is framed in the app shell, which owns the dialog. */
function isFramedInAppShell(): boolean {
  return typeof window !== "undefined" && window.parent !== window;
}

export function SidebarFooterActions({
  presentation = "rail",
}: SidebarFooterActionsProps) {
  const { t } = useTranslation("chat");
  const navigate = useNavigate();
  /* Only consulted on the rail; the overlay renders the same pair at full
     size regardless of a rail it is not in. */
  const collapsed = useSideMenuCollapsed();
  /* Read once per render: whether the page is framed does not change under a
     mounted footer, and the test suite fakes the frame by definition. */
  const framed = isFramedInAppShell();

  const hasPrefetchedTargets = useRef(false);
  useEffect(() => {
    if (hasPrefetchedTargets.current) {
      return;
    }
    hasPrefetchedTargets.current = true;
    prefetchRoute(routes.settings.root);
  }, []);

  const goSettings = () => navigate(routes.settings.root);

  const feedbackControl = (surface: "tile" | "icon") =>
    surface === "tile" ? (
      <SideMenu.Item
        icon={MessageSquareText}
        label={t("sidebarFooterActions.shareFeedback")}
        showCollapsedTooltip
        shape="tile"
        onSelect={requestShareFeedback}
        aria-current={undefined}
        data-tour-id="share-feedback"
      />
    ) : (
      <Button
        shape="pill"
        variant="ghost"
        aria-label={t("sidebarFooterActions.shareFeedback")}
        title={t("sidebarFooterActions.shareFeedback")}
        className="size-[var(--side-menu-tile-size,36px)] shrink-0 p-0 max-md:size-10"
        onClick={requestShareFeedback}
        data-tour-id="share-feedback"
      >
        <MessageSquareText aria-hidden className="size-3.5 max-md:size-4" />
      </Button>
    );

  const settingsControl = (surface: "tile" | "pill") =>
    surface === "tile" ? (
      <SideMenu.Item
        icon={SettingsIcon}
        label={t("sidebarFooterActions.settings")}
        showCollapsedTooltip
        shape="tile"
        onSelect={goSettings}
        aria-current={undefined}
        data-tour-id="settings"
      />
    ) : (
      <PanelItem
        shape="pill"
        icon={SettingsIcon}
        label={t("sidebarFooterActions.settings")}
        onSelect={goSettings}
        className={`${SIDEBAR_PILL_GAP_CLASSES} min-w-0 flex-1`}
        data-tour-id="settings"
      />
    );

  return (
    <>
      {presentation === "overlay" ? (
        /* The overlay's pill row: Settings shrinks with its label, feedback
           holds a fixed square, and New Chat (the column's other child) takes
           the rest. Same surfaces as the pills it floats beside. */
        <div className="flex w-full items-center gap-2">
          <Button
            shape="pill"
            variant="ghost"
            className="min-h-[var(--side-menu-tile-size,36px)] min-w-0 flex-1 gap-2 border border-[var(--border-base)] bg-[var(--surface-lift)] px-3 max-md:text-body-large-default"
            onClick={goSettings}
            data-tour-id="settings"
          >
            <SettingsIcon
              aria-hidden
              className="size-3.5 shrink-0 max-md:size-4"
            />
            <span className="min-w-0 truncate">
              {t("sidebarFooterActions.settings")}
            </span>
          </Button>
          {framed ? feedbackControl("icon") : null}
        </div>
      ) : collapsed ? (
        /* The collapsed rail fits one tile per row: two tiles, stacked. */
        <div className="flex w-full flex-col gap-1">
          {settingsControl("tile")}
          {framed ? feedbackControl("tile") : null}
        </div>
      ) : (
        /* The expanded rail: a labeled Settings pill and the small feedback
           icon beside it, hugging content like the rail's other pills. */
        <div className="flex w-fit items-center gap-2">
          {settingsControl("pill")}
          {framed ? feedbackControl("icon") : null}
        </div>
      )}
    </>
  );
}
