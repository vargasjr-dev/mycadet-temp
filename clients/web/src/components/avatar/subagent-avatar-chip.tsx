import { AvatarRenderer } from "@/components/avatar-renderer";
import { useTranslation } from "@/i18n";
import { useBundledAvatarComponents } from "@/utils/use-bundled-avatar-components";
import { subagentTraits } from "@/utils/avatar-subagent";

export interface SubagentAvatarChipProps {
  subagentId: string;
  /** Pixel size for the rendered avatar. Defaults to 16 (inline size). */
  size?: number;
  className?: string;
}

export function SubagentAvatarChip({
  subagentId,
  size = 16,
  className,
}: SubagentAvatarChipProps) {
  const { t } = useTranslation();
  const traits = subagentTraits(subagentId);
  const components = useBundledAvatarComponents();

  return (
    <div
      aria-label={t("subagentAvatarChip.ariaLabel", { subagentId })}
      className={`inline-flex ${className ?? ""}`.trim()}
    >
      {components ? (
        <AvatarRenderer
          components={components}
          bodyShapeId={traits.bodyShape}
          eyeStyleId={traits.eyeStyle}
          colorId={traits.color}
          size={size}
        />
      ) : (
        <div style={{ width: size, height: size, flexShrink: 0 }} aria-hidden />
      )}
    </div>
  );
}
