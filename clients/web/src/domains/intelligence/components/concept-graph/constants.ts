import { t } from "@/i18n";

import type { ConceptNodeKind } from "./types";

export const NODE_KIND_COLORS: Record<ConceptNodeKind, string> = {
  concept: "#467CC8",
  skill: "#DB4B77",
  capability: "#0E9B8B",
  pending: "#F1B21E",
  other: "#8D99A5",
};

// TODO(design): Confirm the Cadet brand colors in .private/plans/memory-viz-v2-spec.md.
export const CLUSTER_PALETTE: string[] = [
  "#467CC8",
  "#E86B40",
  "#7A5AF5",
  "#22B8CF",
  "#3DB85E",
  "#E9C91A",
  "#E83F5B",
  "#6ECF87",
  "#F39B74",
  "#F5C94E",
];

const NODE_KIND_LABEL_KEY: Record<
  ConceptNodeKind,
  `conceptGraphConstants.nodeKind.${ConceptNodeKind}`
> = {
  concept: "conceptGraphConstants.nodeKind.concept",
  skill: "conceptGraphConstants.nodeKind.skill",
  capability: "conceptGraphConstants.nodeKind.capability",
  pending: "conceptGraphConstants.nodeKind.pending",
  other: "conceptGraphConstants.nodeKind.other",
};

export function nodeKindLabel(kind: ConceptNodeKind): string {
  return t(NODE_KIND_LABEL_KEY[kind], { ns: "intelligence" });
}

/** Authored/structural links use a neutral theme token; learned associations
 * use Cadet's warm accent (`--system-mid-strong` / amber-600) + dashes so the
 * two edge kinds read apart at a glance. The learned color is drawn on the
 * canvas, so it's the resolved hex rather than a `var()`. */
export const EDGE_LINK_COLOR = "var(--content-tertiary)";
export const EDGE_LEARNED_COLOR = "#F1B21E";
