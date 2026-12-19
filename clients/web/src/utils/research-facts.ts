import { hostMatchesDomain } from "@/utils/domains";

export type ResearchConfidence = "confident" | "maybe" | "guessing";
export type ResearchFact = {
  claim: string;
  confidence: ResearchConfidence;
  /** Source URLs the assistant cited as evidence (rendered as proof favicons). */
  sources: string[];
};

export type ResearchSuggestion = {
  suggestion: string;
  /**
   * The message actually sent when the user clicks, written from the USER's
   * perspective ("Build me a training plan for my climbing trip"). Keeps the
   * opened conversation reading as the user's own request, not the assistant
   * talking to itself.
   */
  prompt: string;
};

/** Bare registrable domain from a URL (www stripped), or null if unparseable. */
export function domainFromUrl(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

function normalizeConfidence(raw: unknown): ResearchConfidence {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (v.startsWith("conf")) {
    return "confident";
  }
  if (v.startsWith("guess")) {
    return "guessing";
  }
  return "maybe";
}

function normalizeSources(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0,
  );
}

const AGGREGATOR_SOURCE_DENYLIST = [
  "beenverified.com",
  "checkpeople.com",
  "clustrmaps.com",
  "cyberbackgroundchecks.com",
  "fastpeoplesearch.com",
  "instantcheckmate.com",
  "intelius.com",
  "mylife.com",
  "nuwber.com",
  "peekyou.com",
  "peoplefinders.com",
  "peoplelooker.com",
  "radaris.com",
  "spokeo.com",
  "thatsthem.com",
  "truepeoplesearch.com",
  "truthfinder.com",
  "usphonebook.com",
  "ussearch.com",
  "whitepages.com",
];

/** True when the URL's host is (or is a subdomain of) a denylisted aggregator. */
function isAggregatorSource(url: string): boolean {
  const host = domainFromUrl(url);
  if (!host) {
    return false;
  }
  return AGGREGATOR_SOURCE_DENYLIST.some((domain) =>
    hostMatchesDomain(host, domain),
  );
}

/** Strip a (possibly unterminated) ```json fence so the body is raw JSON-ish. */
function stripFence(text: string): string {
  const fenceStart = text.search(/```(?:json)?/i);
  if (fenceStart === -1) {
    return text;
  }
  const afterFence = text.slice(fenceStart).replace(/^```(?:json)?/i, "");
  const closeIdx = afterFence.indexOf("```");
  return closeIdx === -1 ? afterFence : afterFence.slice(0, closeIdx);
}

/**
 * Extract every complete top-level `{...}` object from a JSON-array body,
 * tolerating a missing closing `]` and a half-written trailing object. Brace
 * counting is string-aware so braces inside quoted values don't confuse depth.
 */
function extractCompleteObjects(body: string): unknown[] {
  const objects: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (c === "\\") {
        escaped = true;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
    } else if (c === "{") {
      if (depth === 0) {
        start = i;
      }
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        try {
          objects.push(JSON.parse(body.slice(start, i + 1)));
        } catch {
          // Shouldn't happen for a balanced slice, but stay defensive.
        }
        start = -1;
      }
    }
  }
  return objects;
}

type ClassifiedClaim =
  | { kind: "fact"; fact: ResearchFact }
  | { kind: "dropped"; claim: string }
  | null;

/**
 * Classify one raw claim entry: a card-worthy `fact`, an aggregator-only
 * `dropped` claim (every source is a people-search directory), or `null` when
 * there's no usable claim text. A drop keeps the claim text so callers can
 * scrub the hidden wrong-person fact from memory, not just from the card.
 */
function classifyClaim(entry: unknown): ClassifiedClaim {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const claim = (entry as { claim?: unknown }).claim;
  if (typeof claim !== "string" || !claim.trim()) {
    return null;
  }
  const trimmedClaim = claim.trim();
  const rawSources = normalizeSources((entry as { sources?: unknown }).sources);
  const sources = rawSources.filter((s) => !isAggregatorSource(s));
  if (rawSources.length > 0 && sources.length === 0) {
    return { kind: "dropped", claim: trimmedClaim };
  }
  const confidence = normalizeConfidence(
    (entry as { confidence?: unknown }).confidence,
  );
  return {
    kind: "fact",
    fact: {
      claim: trimmedClaim,
      confidence:
        confidence === "confident" && sources.length === 0
          ? "maybe"
          : confidence,
      sources,
    },
  };
}

function collectClaims(raw: unknown): {
  claims: ResearchFact[];
  droppedClaims: string[];
} {
  const claims: ResearchFact[] = [];
  const dropped: string[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const classified = classifyClaim(entry);
      if (!classified) {
        continue;
      }
      if (classified.kind === "fact") {
        claims.push(classified.fact);
      } else {
        dropped.push(classified.claim);
      }
    }
  }
  // Keep only drops whose exact text never surfaced as a shown claim: an
  // aggregator-only twin of a kept claim must not be scrubbed from memory.
  const shownClaims = new Set(claims.map((c) => c.claim));
  const droppedClaims = dropped.filter((claim) => !shownClaims.has(claim));
  return { claims, droppedClaims };
}

function toSuggestion(entry: unknown): ResearchSuggestion | null {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const suggestion = (entry as { suggestion?: unknown }).suggestion;
  if (typeof suggestion !== "string" || !suggestion.trim()) {
    return null;
  }
  const rawPrompt = (entry as { prompt?: unknown }).prompt;
  const prompt =
    typeof rawPrompt === "string" && rawPrompt.trim()
      ? rawPrompt.trim()
      : suggestion.trim();
  return { suggestion: suggestion.trim(), prompt };
}

/**
 * Normalize the top-level `plugins` install list: keep non-blank string names,
 * trimmed and de-duplicated, order-stable. Anything that isn't a clean string
 * array yields `[]`. The runner gates these against the fetched catalog before
 * installing, so a hallucinated name here never reaches the install route.
 */
function normalizePlugins(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const names: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      continue;
    }
    const name = entry.trim();
    if (!name || seen.has(name)) {
      continue;
    }
    seen.add(name);
    names.push(name);
  }
  return names;
}

function parseClosedPluginsArray(body: string): string[] | null {
  const scope = arrayScopeFor(body, "plugins");
  if (scope === null) {
    return null;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < scope.length; i++) {
    const c = scope[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (c === "\\") {
        escaped = true;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
    } else if (c === "[") {
      depth++;
    } else if (c === "]") {
      if (depth > 0) {
        depth--;
        continue;
      }
      try {
        return normalizePlugins(JSON.parse(`[${scope.slice(0, i + 1)}`));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Body after a `"key": [` opening, or null if that array isn't present yet. */
function arrayScopeFor(body: string, key: string): string | null {
  const k = body.indexOf(`"${key}"`);
  if (k === -1) {
    return null;
  }
  const open = body.indexOf("[", k);
  return open === -1 ? null : body.slice(open + 1);
}

export interface ResearchResult {
  claims: ResearchFact[];
  droppedClaims: string[];
  /**
   * Concrete actions the assistant proposes it could do for the user. Each is
   * a `{ suggestion, prompt }` pair: the assistant-voiced offer shown on the
   * card and the user-voiced message sent when it's clicked.
   */
  suggestions: ResearchSuggestion[];
  plugins: string[];
  pluginsResolved: boolean;
  complete: boolean;
}

/** Map a raw array of entries through `mapper`, dropping the ones that don't validate. */
function mapEntries<T>(
  raw: unknown,
  mapper: (entry: unknown) => T | null,
): T[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map(mapper).filter((v): v is T => v !== null);
}

function parseWholePayload(body: string): Record<string, unknown> | null {
  for (const obj of extractCompleteObjects(body)) {
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      const o = obj as Record<string, unknown>;
      if (Array.isArray(o.claims) || Array.isArray(o.suggestions)) {
        return o;
      }
    }
  }
  return null;
}

export function parseResearchResultStreaming(text: string): ResearchResult {
  if (!text) {
    return {
      claims: [],
      droppedClaims: [],
      suggestions: [],
      plugins: [],
      pluginsResolved: false,
      complete: false,
    };
  }
  const body = stripFence(text);

  const whole = parseWholePayload(body);
  if (whole) {
    const { claims, droppedClaims } = collectClaims(whole.claims);
    return {
      claims,
      droppedClaims,
      suggestions: mapEntries(whole.suggestions, toSuggestion),
      plugins: normalizePlugins(whole.plugins),
      pluginsResolved: true,
      complete: true,
    };
  }

  // Streaming fallback: pull every *complete* element out of each array so
  // claims/suggestions surface as they land, tolerating the unterminated tail.
  const claimsScope = arrayScopeFor(body, "claims");
  const claimsBody =
    claimsScope ??
    (() => {
      const open = body.indexOf("[");
      return open === -1 ? null : body.slice(open + 1);
    })();
  const { claims, droppedClaims } = collectClaims(
    claimsBody === null ? [] : extractCompleteObjects(claimsBody),
  );

  const suggestionsScope = arrayScopeFor(body, "suggestions");
  const suggestions =
    suggestionsScope === null
      ? []
      : extractCompleteObjects(suggestionsScope)
          .map(toSuggestion)
          .filter((s): s is ResearchSuggestion => s !== null);

  const closedPlugins = parseClosedPluginsArray(body);
  return {
    claims,
    droppedClaims,
    suggestions,
    plugins: closedPlugins ?? [],
    pluginsResolved: closedPlugins !== null,
    complete: false,
  };
}

export function pluginDisplayName(plugin: string): string {
  return plugin
    .split(/[-_\s]+/)
    .filter((w) => w.length > 0)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}
