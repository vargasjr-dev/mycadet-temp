import type { WebSearchResultItem } from "@mycadet/assistant-api";

const URL_PATTERN = /^https?:\/\/\S+/;
const URL_PREFIX_BRAVE_TAVILY = /^URL:\s*(https?:\/\/\S+)/i;
const URL_PREFIX_PERPLEXITY = /^\[\d+\]\s*(https?:\/\/\S+)/;

export function extractDomain(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/**
 * Strip provider-specific prefixes off a candidate URL line. The Brave /
 * Tavily formatters indent and prefix with `URL:` (e.g. `   URL: https://x`).
 * Perplexity's `Sources:` block prefixes citations with `[1] https://x`.
 */
function stripUrlPrefix(line: string): string {
  const trimmed = line.trim();
  return (
    URL_PREFIX_BRAVE_TAVILY.exec(trimmed)?.[1] ??
    URL_PREFIX_PERPLEXITY.exec(trimmed)?.[1] ??
    trimmed
  );
}

/**
 * Trim Brave-style numbered prefixes ("1. ", "2. ") off a candidate title
 * line so the displayed chip reads as a natural page title.
 */
function stripTitlePrefix(line: string): string {
  return line.trim().replace(/^\d+\.\s+/, "");
}

interface ParsedPair {
  title: string;
  url: string;
}

function collectPairs(text: string): ParsedPair[] {
  const lines = text.split(/\r?\n/);
  const pairs: ParsedPair[] = [];
  const seenUrls = new Set<string>();
  let pendingTitle = "";

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      // Blank line clears the pending title so titles don't bleed across
      // result chunks in Anthropic-native output.
      pendingTitle = "";
      continue;
    }

    const candidateUrl = stripUrlPrefix(line);
    if (URL_PATTERN.test(candidateUrl)) {
      if (!seenUrls.has(candidateUrl)) {
        seenUrls.add(candidateUrl);
        pairs.push({ title: pendingTitle, url: candidateUrl });
      }
      pendingTitle = "";
      continue;
    }

    if (/^Web search results for /i.test(line)) {
      continue;
    }
    if (/^Sources:?$/i.test(line)) {
      continue;
    }

    pendingTitle = stripTitlePrefix(line);
  }

  return pairs;
}

export function parseWebSearchResultText(
  text: string | undefined,
): WebSearchResultItem[] {
  if (!text || !text.trim()) {
    return [];
  }

  return collectPairs(text).map((pair, idx) => {
    const domain = extractDomain(pair.url);
    return {
      rank: idx + 1,
      title: pair.title,
      url: pair.url,
      domain,
    };
  });
}
