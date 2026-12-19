export const EYE_STYLE_WIDTHS: Record<string, number> = {
  grumpy: 22,
  angry: 14,
  curious: 14,
  goofy: 12,
  surprised: 15,
  bashful: 15,
  gentle: 11,
  quirky: 12,
  dazed: 16,
};
export const DEFAULT_EYES_WIDTH = 14;

/** Base (unscaled) sprite width for an eye style. */
export function eyeStyleBaseWidth(styleId: string): number {
  return EYE_STYLE_WIDTHS[styleId] ?? DEFAULT_EYES_WIDTH;
}
