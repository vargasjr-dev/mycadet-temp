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

const SKIPPED_TAGS = new Set(["pre", "code", "style", "script"]);

/** Width of the fading edge, in words. Kept short so the effect stays a
 *  subtle shimmer at the reveal edge rather than a pronounced wipe. */
const TAIL_WORDS = 5;

const FADE_FLOOR = 0.4;

const FADE_CLASS = "stream-word-fade";

function isElement(node: HastNode): node is HastElement {
  return node.type === "element";
}

function wrapWords(node: HastNode): void {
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
      wrapWords(child);
      continue;
    }
    const value = (child as HastText).value;
    // Split into alternating word / whitespace runs; whitespace stays a bare
    // text node so wrapped words never change inter-word spacing.
    const runs = value.match(/\S+|\s+/g);
    if (!runs || (runs.length === 1 && /^\s+$/.test(runs[0]))) {
      continue;
    }
    const replacement: HastNode[] = runs.map((run) =>
      /^\s+$/.test(run)
        ? ({ type: "text", value: run } satisfies HastText)
        : ({
            type: "element",
            tagName: "span",
            properties: { className: [FADE_CLASS] },
            children: [{ type: "text", value: run } satisfies HastText],
          } satisfies HastElement),
    );
    children.splice(i, 1, ...replacement);
  }
}

/** Collects the fade spans in document order (wrapWords creates them out of
 *  order because it iterates children in reverse). */
function collectSpans(node: HastNode, out: HastElement[]): void {
  if (isElement(node)) {
    const className = node.properties?.className;
    if (Array.isArray(className) && className.includes(FADE_CLASS)) {
      out.push(node);
      return;
    }
  }
  if (node.children) {
    for (const child of node.children) {
      collectSpans(child, out);
    }
  }
}

export interface RehypeStreamWordFadeOptions {
  /**
   * True once the revealed text has fully caught up to the streamed target.
   * Skips the tail grading so every word sits at full opacity (reached via
   * the CSS transition, since the spans persist across commits).
   */
  caughtUp?: boolean;
}

export function rehypeStreamWordFade(options?: RehypeStreamWordFadeOptions) {
  const caughtUp = options?.caughtUp ?? false;
  return (tree: HastNode) => {
    wrapWords(tree);
    if (caughtUp) {
      return;
    }
    const spans: HastElement[] = [];
    collectSpans(tree, spans);
    const tail = Math.min(TAIL_WORDS, spans.length);
    for (let d = 0; d < tail; d++) {
      const span = spans[spans.length - 1 - d];
      const opacity = (
        FADE_FLOOR +
        (1 - FADE_FLOOR) * ((d + 1) / (TAIL_WORDS + 1))
      ).toFixed(3);
      span.properties = { ...span.properties, style: `opacity:${opacity}` };
    }
  };
}
