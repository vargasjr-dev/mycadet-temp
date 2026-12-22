import { useEffect, useState } from "react";

import { useBusSubscription } from "@/hooks/use-bus-subscription";
import { getElectronNotificationHost } from "@/runtime/electron-notification-host";
import { useTranslation } from "@/i18n";
import {
  refreshNotificationPermission,
  requestBrowserNotificationPermission,
  requestDesktopNotificationPermission,
} from "@/runtime/notifications";
import { Button } from "@mycadet/design-library/components/button";
import { Card } from "@mycadet/design-library/components/card";

type PermissionState = Awaited<
  ReturnType<typeof refreshNotificationPermission>
>;

export function BrowserNotificationSettingsCard({
  desktop = false,
}: { desktop?: boolean } = {}) {
  const { t } = useTranslation("settings");
  const [permission, setPermission] = useState<PermissionState | null>(null);
  const [requesting, setRequesting] = useState(false);
  const refresh = () => {
    void refreshNotificationPermission().then(setPermission);
  };

  useEffect(refresh, []);
  useBusSubscription("app.resume", refresh);
  useBusSubscription("app.attention", ({ attended }) => {
    if (attended) {
      refresh();
    }
  });

  const enable = () => {
    setRequesting(true);
    const request = desktop
      ? requestDesktopNotificationPermission
      : requestBrowserNotificationPermission;
    void request().then((result) => {
      setPermission(result);
      setRequesting(false);
    });
  };

  const descriptionKeys = {
    granted: desktop
      ? "androidNotificationSettingsCard.grantedDescription"
      : "browserNotificationSettingsCard.grantedDescription",
    denied: desktop
      ? "desktopNotificationSettingsCard.deniedDescription"
      : "browserNotificationSettingsCard.deniedDescription",
    unsupported: desktop
      ? "androidNotificationSettingsCard.unsupportedDescription"
      : "browserNotificationSettingsCard.unsupportedDescription",
    prompt: "browserNotificationSettingsCard.promptDescription",
    checking: "browserNotificationSettingsCard.checkingDescription",
  } as const;

  return (
    <Card padding="lg">
      <div className="space-y-3">
        <h2 className="text-title-small text-[var(--content-default)]">
          {desktop
            ? t("desktopNotificationSettingsCard.title")
            : t("browserNotificationSettingsCard.title")}
        </h2>
        <p className="text-body-medium-lighter text-[var(--content-secondary)]">
          {t(descriptionKeys[permission ?? "checking"])}
        </p>
        {!desktop && (
          <p className="text-body-medium-lighter text-[var(--content-secondary)]">
            {t("browserNotificationSettingsCard.openTabDescription")}
          </p>
        )}
        {desktop && permission === "denied" && (
          <Button
            variant="outlined"
            onClick={() => {
              void getElectronNotificationHost()
                ?.permissions?.openSettings("notifications")
                .catch(refresh);
            }}
          >
            {t("androidNotificationSettingsCard.openSettings")}
          </Button>
        )}
        {permission === "prompt" && (
          <Button variant="outlined" disabled={requesting} onClick={enable}>
            {t("browserNotificationSettingsCard.enable")}
          </Button>
        )}
      </div>
    </Card>
  );
}
