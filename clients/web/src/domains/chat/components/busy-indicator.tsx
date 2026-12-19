export function BusyIndicator({ size = 8 }: { size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="busy-indicator inline-block shrink-0 rounded-full"
      style={{
        width: size,
        height: size,
        backgroundColor: "var(--primary-base)",
      }}
    />
  );
}
