const DOT_COUNT = 3;
const DEFAULT_DOT_SIZE = 8;
const DEFAULT_GAP = 3;
const STAGGER_MS = 150;

export function ThreeDotIndicator({
  className,
  dotSize = DEFAULT_DOT_SIZE,
  gap = DEFAULT_GAP,
  "data-testid": dataTestId,
}: {
  className?: string;
  dotSize?: number;
  gap?: number;
  "data-testid"?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-testid={dataTestId}
      className={`inline-flex items-center${className ? ` ${className}` : ""}`}
      style={{ gap }}
    >
      {Array.from({ length: DOT_COUNT }, (_, i) => (
        <span
          key={i}
          className="busy-indicator shrink-0 rounded-full bg-[var(--primary-base)]"
          style={{
            width: dotSize,
            height: dotSize,
            animationDelay: `${i * STAGGER_MS}ms`,
          }}
        />
      ))}
    </span>
  );
}
