import {
  toWorkspaceRelativePath,
  WORKSPACE_PATH_TAG,
} from "@/utils/workspace-path-links";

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

const SKIPPED_TAGS = new Set(["pre", "a", "style", "script"]);

function isElement(node: HastNode): node is HastElement {
  return node.type === "element";
}

/**
 * The text of an inline code span, or `undefined` when it isn't a single plain
 * text run (syntax-highlighted or otherwise structured content is left alone).
 */
function singleTextChild(node: HastElement): string | undefined {
  if (node.children.length !== 1) {
    return undefined;
  }
  const only = node.children[0];
  return only.type === "text" ? (only as HastText).value : undefined;
}

function walk(node: HastNode): void {
  const children = node.children;
  if (!children) {
    return;
  }
  for (const child of children) {
    if (!isElement(child)) {
      continue;
    }
    if (SKIPPED_TAGS.has(child.tagName)) {
      continue;
    }
    if (child.tagName === "code") {
      const text = singleTextChild(child);
      const path = text === undefined ? null : toWorkspaceRelativePath(text);
      if (path !== null && text !== undefined) {
        child.tagName = WORKSPACE_PATH_TAG;
        child.properties = { ...child.properties, path, raw: text };
        child.children = [];
      }
      continue;
    }
    walk(child);
  }
}

/** Rehype plugin factory (no options). */
export function rehypeWorkspacePath() {
  return (tree: HastNode): void => {
    walk(tree);
  };
}
