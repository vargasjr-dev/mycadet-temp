import type { SubagentTimelineEvent } from "@/domains/chat/subagent-store";

export type EventsDiff =
  | { kind: "identity" }
  | { kind: "first" }
  | { kind: "append"; from: number }
  | { kind: "mutate-last" }
  | { kind: "fallback" };

export function classifyEventsDiff(
  prevEvents: SubagentTimelineEvent[] | null,
  events: SubagentTimelineEvent[],
): EventsDiff {
  if (events === prevEvents) {
    return { kind: "identity" };
  }

  // First call / empty cache.
  if (prevEvents == null) {
    return { kind: "first" };
  }

  const prevLen = prevEvents.length;
  const len = events.length;

  // Append: same prefix, one-or-more new events at the tail. The O(1)
  // boundary checks (first + last-of-prev still share their references)
  // distinguish a genuine append from a full-replace whose new array happens
  // to be longer.
  if (
    len > prevLen &&
    (prevLen === 0 ||
      (events[0] === prevEvents[0] &&
        events[prevLen - 1] === prevEvents[prevLen - 1]))
  ) {
    return { kind: "append", from: prevLen };
  }

  if (
    len === prevLen &&
    len >= 1 &&
    events[len - 1] !== prevEvents[len - 1] &&
    events[len - 1]!.id === prevEvents[len - 1]!.id &&
    prevEvents[len - 1]!.type === "text" &&
    events[len - 1]!.type === "text" &&
    events[len - 1]!.content.length >= prevEvents[len - 1]!.content.length &&
    events[len - 1]!.content.startsWith(prevEvents[len - 1]!.content) &&
    (len === 1 || events[len - 2] === prevEvents[len - 2])
  ) {
    return { kind: "mutate-last" };
  }

  return { kind: "fallback" };
}
