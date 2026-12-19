export const INTERACTIVE_TARGET_SELECTOR =
  'a, button, [role="button"], input, textarea, select';

/**
 * Whether `target` is, or is nested inside, an interactive element (see
 * {@link INTERACTIVE_TARGET_SELECTOR}).
 */
export function isInteractiveTarget(target: Element | null): boolean {
  return Boolean(target?.closest(INTERACTIVE_TARGET_SELECTOR));
}
