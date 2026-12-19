import { encodeBase64Bytes } from "@/utils/base64";

/** Font families inlined into widgets. Anything else the host loads is ignored. */
const WIDGET_FONT_FAMILIES = new Set([
  "dm sans",
  "dm mono",
  "instrument serif",
]);

/** Per-file ceiling. A font larger than this is skipped rather than inlined. */
const MAX_FONT_BYTES = 400_000;

const FONT_FACE_RE = /^@font-face/i;
const URL_RE = /url\((['"]?)([^'")]+)\1\)/;

const MIME_BY_EXTENSION: Record<string, string> = {
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
};

let cachedCss = "";
let loadPromise: Promise<string> | null = null;
const listeners = new Set<() => void>();

export function getWidgetFontCss(): string {
  return cachedCss;
}

/** Subscribe to the one transition from "not loaded" to "loaded". */
export function subscribeWidgetFontCss(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function ensureWidgetFontCss(): Promise<string> {
  if (!loadPromise) {
    loadPromise = loadWidgetFontCss().then((css) => {
      cachedCss = css;
      for (const listener of listeners) {
        listener();
      }
      return css;
    });
  }
  return loadPromise;
}

/** Reset the module cache. Test-only seam. */
export function resetWidgetFontCssForTests(): void {
  cachedCss = "";
  loadPromise = null;
}

function familyOf(rule: CSSStyleRule): string {
  return rule.style
    .getPropertyValue("font-family")
    .replace(/["']/g, "")
    .trim()
    .toLowerCase();
}

/**
 * Collect the host's `@font-face` rules for the brand families. Stylesheets
 * whose rules are unreachable (cross-origin) are skipped.
 */
function collectFontFaceRules(): CSSStyleRule[] {
  if (typeof document === "undefined") {
    return [];
  }
  const rules: CSSStyleRule[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let sheetRules: CSSRuleList;
    try {
      sheetRules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of Array.from(sheetRules)) {
      if (!FONT_FACE_RE.test(rule.cssText)) {
        continue;
      }
      const styleRule = rule as CSSStyleRule;
      if (WIDGET_FONT_FAMILIES.has(familyOf(styleRule))) {
        rules.push(styleRule);
      }
    }
  }
  return rules;
}

function mimeForUrl(url: string): string {
  const extension = url.split("?")[0]?.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXTENSION[extension] ?? "application/octet-stream";
}

/** Rewrite one `@font-face` rule's `src` URL to an inlined `data:` URI. */
async function inlineFontFace(rule: CSSStyleRule): Promise<string | null> {
  const src = rule.style.getPropertyValue("src");
  const match = URL_RE.exec(src);
  const url = match?.[2];
  if (!url) {
    return null;
  }
  if (url.startsWith("data:")) {
    return rule.cssText;
  }
  const response = await fetch(url);
  if (!response.ok) {
    return null;
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_FONT_BYTES) {
    return null;
  }
  const dataUri = `data:${mimeForUrl(url)};base64,${encodeBase64Bytes(new Uint8Array(buffer))}`;
  return rule.cssText.replace(match[0], `url("${dataUri}")`);
}

async function loadWidgetFontCss(): Promise<string> {
  try {
    const rules = collectFontFaceRules();
    if (rules.length === 0) {
      return "";
    }
    const inlined = await Promise.all(
      rules.map((rule) => inlineFontFace(rule).catch(() => null)),
    );
    const usable = inlined.filter((css): css is string => css !== null);
    if (usable.length === 0) {
      return "";
    }
    return `<style>${usable.join("")}</style>`;
  } catch {
    return "";
  }
}
