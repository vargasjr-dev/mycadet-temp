import { ChevronDown, LoaderCircle } from "lucide-react";
import { Collapsible, SegmentControl } from "@mycadet/design-library";

import { useAutonomySelection } from "@/domains/chat/hooks/use-autonomy-selection";
import {
  AUTONOMY_COPY,
  AUTONOMY_LEVELS,
  type Autonomy,
} from "@/domains/chat/utils/composer-configuration";
import { useTranslation } from "@/i18n";
import { presetFromThreshold } from "@/utils/threshold-presets";

function AutonomyIcon({ value }: { value: Autonomy | null }) {
  const Icon = value ? presetFromThreshold(value).icon : LoaderCircle;
  return (
    <Icon
      aria-hidden
      className={`size-4 shrink-0${value ? "" : " animate-spin motion-reduce:animate-none"}`}
    />
  );
}

function AutonomyDescription({ value }: { value: Autonomy | null }) {
  const { t } = useTranslation("chat");
  return (
    <>
      {value
        ? t(AUTONOMY_COPY[value].hint)
        : t("composerConfiguration.loading")}
    </>
  );
}

/**
 * The autonomy segment control. Its own component so the selection flow's
 * hooks mount only when the autonomy group renders.
 */
function AutonomySelection({
  autonomy,
  autonomyReady,
  selectAutonomy,
  mobile,
}: {
  autonomy: Autonomy | null;
  autonomyReady: boolean;
  selectAutonomy: (value: Autonomy) => Promise<boolean>;
  mobile: boolean;
}) {
  const { t } = useTranslation("chat");
  return (
    <SegmentControl
      ariaLabel={t("composerConfiguration.autonomyTitle")}
      className={`composer-config-segments${mobile ? " composer-config-autonomy-mobile" : ""}`}
      items={AUTONOMY_LEVELS.map((level) => ({
        value: level,
        label: t(AUTONOMY_COPY[level].label),
        icon: mobile ? <AutonomyIcon value={level} /> : undefined,
        disabled: !autonomyReady,
      }))}
      value={autonomy}
      onChange={(value) => void selectAutonomy(value)}
    />
  );
}

/**
 * The composer configuration's autonomy group: the summary trigger and the
 * expanded dial. Owns the selection flow — the configuration context carries
 * no autonomy, so this is the only place `useAutonomySelection` mounts.
 */
export function ComposerAutonomyGroup({
  mobile,
  expanded,
}: {
  mobile: boolean;
  expanded: boolean;
}) {
  const { t } = useTranslation("chat");
  const { autonomy, autonomyReady, selectAutonomy } = useAutonomySelection();
  const autonomyLabel = autonomy
    ? t(AUTONOMY_COPY[autonomy].label)
    : t("composerConfiguration.loading");
  return (
    <Collapsible.Item value="autonomy" className="composer-config-group">
      <Collapsible.Trigger
        className="composer-config-summary"
        aria-label={t("composerConfiguration.autonomyTitle")}
      >
        <span className="composer-config-icon">
          <AutonomyIcon value={autonomy} />
        </span>
        <span className="composer-config-summary-text">
          <span className="composer-config-summary-title">
            {t("composerConfiguration.autonomyTitle")}
            <span className="composer-config-summary-suffix">
              {" "}
              · {autonomyLabel}
            </span>
          </span>
          {!expanded && (
            <span
              className="composer-config-summary-hint"
              data-tone={autonomy === "high" ? "danger" : undefined}
            >
              <AutonomyDescription value={autonomy} />
            </span>
          )}
        </span>
        <ChevronDown aria-hidden className="composer-config-chevron" />
      </Collapsible.Trigger>
      <Collapsible.Content>
        <div className="composer-config-expanded">
          <AutonomySelection
            autonomy={autonomy}
            autonomyReady={autonomyReady}
            selectAutonomy={selectAutonomy}
            mobile={mobile}
          />
          <p
            className="composer-config-hint"
            data-tone={autonomy === "high" ? "danger" : undefined}
            aria-live="polite"
          >
            <AutonomyDescription value={autonomy} />
          </p>
        </div>
      </Collapsible.Content>
    </Collapsible.Item>
  );
}
