import { ArrowDownToLine, Puzzle, Trash2 } from "lucide-react";
import type { KeyboardEvent } from "react";

import { PluginIcon } from "@/components/plugins/plugin-icon";
import { UpdateAvailableBadge } from "@/domains/intelligence/components/plugins/update-available-badge";
import type { PluginListItem } from "@/lib/plugins/types";
import { usePluginIconSrc } from "@/hooks/use-plugin-icon-src";
import type { PluginDrift } from "@/domains/intelligence/use-plugin-drift";
import { useTranslation } from "@/i18n";
import { Button, Card, Tag } from "@mycadet/design-library";

interface PluginListRowProps {
  assistantId: string;
  item: PluginListItem;
  /** Inspect result for the installed copy; owned by the tab, passed in so
   *  the row stays presentational. Gates the upgrade affordance. */
  drift?: PluginDrift;
  onSelect: () => void;
  onInstall?: () => void;
  onRemove?: () => void;
  onUpgrade?: () => void;
  isInstalling?: boolean;
  isRemoving?: boolean;
  isUpgrading?: boolean;
}

/**
 * Unified row for the Plugins tab, mirroring `SkillRow`. The whole row is a
 * `role="button"` that fires `onSelect`; every trailing control
 * `stopPropagation`s so it never also selects the row.
 */
export function PluginListRow({
  assistantId,
  item,
  drift,
  onSelect,
  onInstall,
  onRemove,
  onUpgrade,
  isInstalling = false,
  isRemoving = false,
  isUpgrading = false,
}: PluginListRowProps) {
  const { t } = useTranslation("intelligence");
  const available = item.status === "available";
  const updateAvailable = drift?.status === "update-available";
  // Read-only auto-include state. Rendered when the daemon reports it; changing
  // it happens on the detail page (the row is not interactive).
  const showEnablement = item.enabled !== undefined;
  const dimmed = item.enabled === false;

  const iconSrc = usePluginIconSrc(
    assistantId,
    item.name,
    item.hasIcon,
    item.iconVersion,
  );

  const handleRowKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) {
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelect();
    }
  };

  return (
    <Card.Root asChild>
      <div
        role="button"
        tabIndex={0}
        onClick={onSelect}
        onKeyDown={handleRowKeyDown}
        className="flex cursor-pointer items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-[var(--surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
      >
        <PluginIcon
          size="sm"
          external={item.external}
          icon={item.icon}
          iconUrl={item.iconUrl}
          iconSrc={iconSrc}
          className={dimmed ? "opacity-50" : undefined}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span
              className="truncate text-body-medium-default"
              style={{
                color: dimmed
                  ? "var(--content-tertiary)"
                  : "var(--content-emphasised)",
              }}
            >
              {item.name}
            </span>
            {item.version ? (
              <span
                className="shrink-0 text-body-small-default"
                style={{ color: "var(--content-tertiary)" }}
              >
                {t("pluginListRow.version", { version: item.version })}
              </span>
            ) : null}
            <Tag tone="neutral" leftIcon={<Puzzle aria-hidden />}>
              {t("pluginListRow.pluginTag")}
            </Tag>
            {/* The chip is the Upgrade control; it shows on any drift,
                regardless of the auto-include state. */}
            {updateAvailable ? (
              <UpdateAvailableBadge
                onClick={onUpgrade}
                isUpgrading={isUpgrading}
              />
            ) : null}
          </div>
          <p
            className="mt-1 truncate text-body-medium-lighter"
            style={{ color: "var(--content-tertiary)" }}
          >
            {item.description ?? t("pluginListRow.noDescription")}
          </p>
          {item.issues && item.issues.length > 0 ? (
            <p
              className="mt-1 truncate text-body-small-default"
              style={{
                color: "var(--content-warning, var(--content-tertiary))",
              }}
              title={item.issues.join("; ")}
            >
              {item.issues[0]}
              {item.issues.length > 1
                ? t("pluginListRow.moreIssues", {
                    count: item.issues.length - 1,
                  })
                : null}
            </p>
          ) : null}
        </div>

        {available ? (
          isInstalling ? (
            <Button
              type="button"
              loading
              iconOnly={<ArrowDownToLine aria-hidden />}
              disabled
              aria-label={t("pluginListRow.installingAriaLabel")}
              expandOnMobile={false}
            />
          ) : (
            <Button
              type="button"
              iconOnly={<ArrowDownToLine aria-hidden />}
              onClick={(e) => {
                e.stopPropagation();
                onInstall?.();
              }}
              disabled={!onInstall}
              aria-label={t("pluginListRow.installPluginAriaLabel")}
              expandOnMobile={false}
            />
          )
        ) : (
          <div className="flex shrink-0 items-center gap-2">
            {showEnablement ? (
              <Tag tone={item.enabled ? "positive" : "neutral"}>
                {item.enabled
                  ? t("pluginListRow.enabled")
                  : t("pluginListRow.disabled")}
              </Tag>
            ) : null}
            <Button
              type="button"
              variant="dangerOutline"
              loading={isRemoving}
              iconOnly={<Trash2 aria-hidden />}
              onClick={(e) => {
                e.stopPropagation();
                onRemove?.();
              }}
              disabled={isRemoving || isUpgrading || !onRemove}
              aria-label={t("pluginListRow.removePluginAriaLabel")}
              expandOnMobile={false}
            />
          </div>
        )}
      </div>
    </Card.Root>
  );
}
