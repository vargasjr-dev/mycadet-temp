const RAMP_STEPS = [
  "100",
  "200",
  "300",
  "400",
  "500",
  "600",
  "700",
  "800",
  "900",
  "950",
] as const;

/** Neutral ramps carry an extra lightest step; the accents start at 100. */
const NEUTRAL_PALETTES = ["moss", "stone"] as const;
const ACCENT_PALETTES = ["forest", "emerald", "danger", "amber"] as const;

const NEUTRAL_RAMP_STEPS: readonly string[] = ["50", ...RAMP_STEPS];

const PALETTE_PROPERTIES: readonly string[] = [
  ...NEUTRAL_PALETTES.flatMap((palette) =>
    NEUTRAL_RAMP_STEPS.map((step) => `--color-${palette}-${step}`),
  ),
  ...ACCENT_PALETTES.flatMap((palette) =>
    RAMP_STEPS.map((step) => `--color-${palette}-${step}`),
  ),
];

export const WIDGET_RAMP_DARK_MIRROR: ReadonlyMap<string, string> = new Map(
  [
    ...NEUTRAL_PALETTES.map(
      (palette) => [palette, NEUTRAL_RAMP_STEPS] as const,
    ),
    ...ACCENT_PALETTES.map(
      (palette) => [palette, RAMP_STEPS as readonly string[]] as const,
    ),
  ].flatMap(([palette, steps]) =>
    steps.map((step, index) => [
      `--color-${palette}-${step}`,
      `--color-${palette}-${steps[steps.length - 1 - index]}`,
    ]),
  ),
);

export const WIDGET_TOKEN_PROPERTIES: readonly string[] = [
  // Surfaces
  "--surface-base",
  "--surface-lift",
  "--surface-overlay",
  "--surface-active",
  "--surface-hover",
  "--surface-sunken",
  // Content
  "--content-default",
  "--content-emphasised",
  "--content-secondary",
  "--content-tertiary",
  "--content-quiet",
  "--content-strong",
  "--content-faint",
  "--content-disabled",
  "--content-inset",
  // Borders
  "--border-base",
  "--border-subtle",
  "--border-element",
  "--border-hover",
  "--border-disabled",
  "--border-active",
  // System / status
  "--system-positive-strong",
  "--system-positive-weak",
  "--system-positive-on-weak",
  "--system-negative-strong",
  "--system-negative-weak",
  "--system-negative-on-weak",
  "--system-negative-hover",
  "--system-mid-strong",
  "--system-mid-weak",
  "--system-info-strong",
  "--system-info-weak",
  // Fonts
  "--font-sans",
  "--font-mono",
  "--font-serif",
  // Radius
  "--radius-xs",
  "--radius-sm",
  "--radius-md",
  "--radius-lg",
  "--radius-xl",
  "--radius-xxl",
  "--radius-pill",
  // Palettes
  ...PALETTE_PROPERTIES,
];

/**
 * Base document styles every widget inherits: a transparent page so the host
 * transcript's background shows through, zero margin so the auto-height
 * reporter measures content rather than chrome, and the app's own type
 * defaults.
 */
const WIDGET_BASE_STYLES =
  "html{margin:0}" +
  "body{margin:0;padding:6px 10px;background:transparent;color:var(--content-default);" +
  "font-family:var(--font-sans);font-size:16px;line-height:1.6}" +
  "*,*::before,*::after{box-sizing:border-box}";

function sanitizeTokenValue(value: string): string {
  return value.replace(/[<>{};\\]/g, "").trim();
}

export function readWidgetTokens(
  root?: Element | null,
  colorScheme: "light" | "dark" = "light",
): Record<string, string> {
  const element =
    root ?? (typeof document === "undefined" ? null : document.documentElement);
  if (!element) {
    return {};
  }
  const computed = getComputedStyle(element);
  const tokens: Record<string, string> = {};
  for (const property of WIDGET_TOKEN_PROPERTIES) {
    const source =
      colorScheme === "dark"
        ? (WIDGET_RAMP_DARK_MIRROR.get(property) ?? property)
        : property;
    const value = sanitizeTokenValue(computed.getPropertyValue(source));
    if (value) {
      tokens[property] = value;
    }
  }
  return tokens;
}

/**
 * The `color-scheme` a widget declares. Every theme but `light` is a dark
 * family (velvet included), and the declaration is what makes the iframe's
 * scrollbars, form controls and default canvas match the host.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/CSS/color-scheme
 */
export function colorSchemeForTheme(theme: string): "light" | "dark" {
  return theme === "light" ? "light" : "dark";
}

/** Serialize a token snapshot into the `<style>` block prepended to a widget. */
export function buildWidgetStyleTag(
  tokens: Record<string, string>,
  colorScheme: "light" | "dark",
): string {
  const declarations = Object.entries(tokens)
    .map(([property, value]) => `${property}:${value};`)
    .join("");
  return `<style>:root{color-scheme:${colorScheme};${declarations}}${WIDGET_BASE_STYLES}</style>`;
}

/** A token snapshot serialized for injection, plus whether it carries values. */
export interface WidgetStyleSnapshot {
  /** The `<style>` block to prepend to the widget document. */
  style: string;
  resolved: boolean;
}

/** Snapshot the host's tokens for `theme` and serialize them in one step. */
export function buildWidgetStyle(
  theme: string,
  root?: Element | null,
): WidgetStyleSnapshot {
  const colorScheme = colorSchemeForTheme(theme);
  const tokens = readWidgetTokens(root, colorScheme);
  return {
    style: buildWidgetStyleTag(tokens, colorScheme),
    resolved: Object.keys(tokens).length > 0,
  };
}
