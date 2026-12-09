/**
 * Palette for the timeline inspector, mirrored 1:1 from the approved
 * mockups (`designer/scripts/generate-inspector-svg.py` — the generator is
 * the source of truth for these views). These accents (assistant violet,
 * thinking violet, mockup positive green) have no semantic tokens in the
 * design library, so the module pins the mockup values verbatim and gives
 * the timeline + detail panes a single place to swap to tokens later.
 *
 * The inspector is a dark-only surface by design; the values assume the
 * dark ground the mockups were approved on.
 */

export const inspectorColors = {
  chrome: "#121214",
  panel: "#1C2024",
  lift: "#24292E",
  active: "#2D3339",
  border: "#24292E",
  borderSubtle: "#2D3339",
  inset: "#17191C",

  text: "#F6F5F4",
  text2: "#A9B2BB",
  text3: "#8D99A5",

  positive: "#6ECF87",
  positiveWeak: "#2C3A31",
  negative: "#E86B40",
  negativeStrong: "#DA491A",
  negativeWeak: "#4F2D24",
  purple: "#A665C9",
  purpleWeak: "#3B2C4A",
  assistant: "#D6B8EE",
  assistantWeak: "#4A3A5E",
  thinking: "#9D8CDB",
  thinkingWeak: "#37325A",
  mid: "#F1B21E",
  midWeak: "#4B3D1E",
  orange: "#E9642F",
  attention: "#E5484D",
} as const;
