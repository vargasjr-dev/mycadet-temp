import {
  createNeutralizedSentinelRegex,
  createRedactedSentinelRegex,
  decodeRedactedSentinelMatch,
  REDACTED_SENTINEL_OPEN,
} from "@mycadet/service-contracts/redacted-credential";

export const REDACTED_CREDENTIAL_TAG = "redacted-credential";

type HastText = { type: "text"; value: string };
type HastElement = {
  type: "element";
  tagName: string;
  properties?: Record<string, unknown>;
  children: HastNode[];
};
type HastNode = (HastText | HastElement | { type: string }) & {
  children?: HastNode[];
};

const SKIPPED_TAGS = new Set(["pre", "code", "style", "script", "a"]);

function isElement(node: HastNode): node is HastElement {
  return node.type === "element";
}

/** A located sentinel span: genuine (chip) or neutralized (inert badge). */
interface SentinelHit {
  index: number;
  length: number;
  element: HastElement;
}

/** Split one text node's value into text runs and sentinel elements. */
function splitSentinels(value: string): HastNode[] | undefined {
  const hits: SentinelHit[] = [];
  const genuine = createRedactedSentinelRegex();
  let m: RegExpExecArray | null;
  while ((m = genuine.exec(value)) !== null) {
    // The regex capture groups carry percent-ENCODED segments; the shared
    // decoder yields the real vault coordinates (and degrades a malformed
    // escape to the plain non-revealable shape).
    const sentinel = decodeRedactedSentinelMatch(m);
    hits.push({
      index: m.index,
      length: m[0].length,
      element: {
        type: "element",
        tagName: REDACTED_CREDENTIAL_TAG,
        properties: {
          type: sentinel.type,
          ...(sentinel.service !== undefined && sentinel.field !== undefined
            ? { service: sentinel.service, field: sentinel.field }
            : {}),
        },
        children: [],
      },
    });
  }
  const neutralized = createNeutralizedSentinelRegex();
  while ((m = neutralized.exec(value)) !== null) {
    hits.push({
      index: m.index,
      length: m[0].length,
      element: {
        type: "element",
        tagName: REDACTED_CREDENTIAL_TAG,
        properties: { neutralized: true },
        children: [],
      },
    });
  }
  if (hits.length === 0) {
    return undefined;
  }
  hits.sort((a, b) => a.index - b.index);
  const parts: HastNode[] = [];
  let lastIndex = 0;
  for (const hit of hits) {
    if (hit.index > lastIndex) {
      parts.push({ type: "text", value: value.slice(lastIndex, hit.index) });
    }
    parts.push(hit.element);
    lastIndex = hit.index + hit.length;
  }
  if (lastIndex < value.length) {
    parts.push({ type: "text", value: value.slice(lastIndex) });
  }
  return parts;
}

function walk(node: HastNode): void {
  if (isElement(node) && SKIPPED_TAGS.has(node.tagName)) {
    return;
  }
  const children = node.children;
  if (!children) {
    return;
  }
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (child.type !== "text") {
      walk(child);
      continue;
    }
    const value = (child as HastText).value;
    if (!value.includes(REDACTED_SENTINEL_OPEN)) {
      continue;
    }
    const replacement = splitSentinels(value);
    if (replacement) {
      children.splice(i, 1, ...replacement);
    }
  }
}

/** Rehype plugin factory (no options). */
export function rehypeRedactedCredential() {
  return (tree: HastNode): void => {
    walk(tree);
  };
}
