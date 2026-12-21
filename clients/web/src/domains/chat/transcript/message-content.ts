// Pure, leaf helpers for projecting and rendering a `DisplayMessage`'s ordered
// content. NO React/DOM imports so this can be exercised with `bun test` and
// imported by both the pure activity projection (`turn-activity.ts`) and the
// React render path (`transcript-message-body.tsx`) WITHOUT a circular
// dependency. This module is the single source of truth for the grouping /
// anchor / suppression logic so the projection and the rendered DOM anchors
// cannot drift.

import type {
  ConversationContentBlock,
  ConversationMessageToolCall,
  ConversationSurfaceBlock,
  ConversationTextBlock,
  ConversationThinkingBlock,
} from "@mycadet/assistant-api";

import type { ChatMessageToolCall } from "@/domains/chat/api/event-types";
import type { Surface } from "@/domains/chat/types/types";
import type { ToolCallCardItem } from "@/domains/chat/utils/tool-call-card-utils";
import {
  isSilentToolCall,
  isUiSurfaceToolCall,
} from "@/domains/chat/utils/silent-tool-calls";
import { isArtifactPointerSurface } from "@/domains/chat/transcript/response-artifacts";
import {
  containsInlineThinkingTag,
  parseInlineThinkingTags,
} from "@/domains/chat/utils/parse-inline-thinking";

export type ContentBlockActivityItem =
  | ConversationThinkingBlock
  | { type: "tool_use"; toolCall: ChatMessageToolCall };

export type ContentBlockGroup =
  | ConversationTextBlock
  | Extract<ConversationContentBlock, { messageId: string }>
  | ConversationSurfaceBlock
  | { type: "activity"; items: ContentBlockActivityItem[] };

/**
 * Narrow a wire `ConversationMessageToolCall` to the client `ChatMessageToolCall`
 * by asserting its `id` is present. The daemon guarantees an id on every wire
 * tool call (>= v0.8.8) and the ingest boundary re-synthesizes one for older
 * daemons, so every tool_use block carries an id by the time it reaches render;
 * the guard is the cast-free way to surface that narrowing to the type system.
 */
function hasToolCallId(
  toolCall: ConversationMessageToolCall,
): toolCall is ChatMessageToolCall {
  return typeof toolCall.id === "string" && toolCall.id.length > 0;
}

export interface GroupContentBlocksOptions {
  splitInlineThinking?: boolean;
}

/**
 * The grouping options a message row implies. One place decides, so the
 * render body, the live activity group, and the thinking drawer project the
 * same row the same way.
 */
export function groupOptionsForMessage(message: {
  role?: string;
}): GroupContentBlocksOptions {
  return {
    splitInlineThinking: message.role !== "user",
  };
}

/**
 * Whether a row shows reasoning the user can open. The inline thinking link
 * owns the streaming loading state whenever it renders, so the standalone
 * thinking-dots row reads this to know when to defer to it; a row whose
 * reasoning the projection drops has no such link, and the dots keep the wait.
 */
export function hasRenderedThinking(message: {
  thinkingSegments?: string[];
  contentBlocks?: ConversationContentBlock[];
}): boolean {
  return (
    (message.thinkingSegments?.length ?? 0) > 0 ||
    !!message.contentBlocks?.some((block) => block.type === "thinking")
  );
}

/**
 * Whether a row already shows a step stack: at least one tool call the
 * projection renders as a step. Under `send-user-message` the step stack is
 * the turn's one progress label, so the standalone thinking row reads this to
 * stand down once a step exists. A bookkeeping call the projection drops does
 * not count, and the flag-off path never asks.
 */
export function hasRenderedStepStack(message: {
  toolCalls?: { name: string; pendingConfirmation?: unknown }[];
}): boolean {
  return !!message.toolCalls?.some((toolCall) => !isSilentToolCall(toolCall));
}

/**
 * Expand text blocks containing inline `<thinking>`/`<think>` tags into
 * interleaved thinking + text blocks. Returns the input array untouched when
 * no text block carries a tag (the common case).
 */
function splitInlineThinkingBlocks(
  blocks: ConversationContentBlock[],
): ConversationContentBlock[] {
  if (
    !blocks.some((b) => b.type === "text" && containsInlineThinkingTag(b.text))
  ) {
    return blocks;
  }
  return blocks.flatMap((block): ConversationContentBlock[] => {
    const segments =
      block.type === "text" ? parseInlineThinkingTags(block.text) : null;
    if (!segments) {
      return [block];
    }
    return segments.map((seg) =>
      seg.type === "thinking"
        ? { type: "thinking", thinking: seg.thinking }
        : { type: "text", text: seg.text },
    );
  });
}

export function groupContentBlocks(
  blocks: ConversationContentBlock[],
  options?: GroupContentBlocksOptions,
): ContentBlockGroup[] {
  const walked = options?.splitInlineThinking
    ? splitInlineThinkingBlocks(blocks)
    : blocks;

  const groups: ContentBlockGroup[] = [];
  let current: { type: "activity"; items: ContentBlockActivityItem[] } | null =
    null;

  const openActivity = () => {
    if (!current) {
      current = { type: "activity", items: [] };
      groups.push(current);
    }
    return current;
  };

  for (const block of walked) {
    if (block.type === "thinking") {
      const activity = openActivity();
      const lastItem = activity.items[activity.items.length - 1];
      if (lastItem?.type === "thinking") {
        lastItem.thinking = lastItem.thinking
          ? `${lastItem.thinking}\n${block.thinking}`
          : block.thinking;
        if (block.startedAt != null) {
          lastItem.startedAt =
            lastItem.startedAt == null
              ? block.startedAt
              : Math.min(lastItem.startedAt, block.startedAt);
        }
        if (block.completedAt != null) {
          lastItem.completedAt =
            lastItem.completedAt == null
              ? block.completedAt
              : Math.max(lastItem.completedAt, block.completedAt);
        }
      } else {
        // Synthesize a fresh thinking block so the merge above never mutates a
        // block held by `message.contentBlocks`.
        activity.items.push({
          type: "thinking",
          thinking: block.thinking,
          startedAt: block.startedAt,
          completedAt: block.completedAt,
        });
      }
    } else if (block.type === "tool_use") {
      if (!hasToolCallId(block.toolCall)) {
        continue;
      }
      openActivity().items.push({
        type: "tool_use",
        toolCall: block.toolCall,
      });
    } else if (block.type === "text") {
      if (block.text.trim().length === 0) {
        continue;
      }
      current = null;
      groups.push(block);
    } else if ("messageId" in block) {
      current = null;
      groups.push(block);
    } else if (block.type === "surface") {
      // A pointer surface, one that merely names an asset (see
      // `response-artifacts.ts`), is dropped rather than grouped: the
      // transcript draws a response's assets once each, as a card at the end of
      // the response, so drawing this one where its tool ran produced a second
      // card for the same asset. Dropping it here, rather than at the render
      // body, keeps every consumer indexing the same group list, since
      // `groupIndex` is what the activity drawer resolves a group by (see
      // `use-live-activity-group.ts`). It also leaves the open activity run
      // open, so the tool calls either side of a pointer merge into one run the
      // way they would have had it never been emitted.
      if (isArtifactPointerSurface(block.surface)) {
        continue;
      }
      current = null;
      groups.push(block);
    }
  }

  return groups;
}

/**
 * Where an assistant response's final answer begins: the index of the last
 * non-empty text group, extended left across every surface that group sits
 * after and the prose introducing those surfaces. Everything before the
 * returned index is the turn's intermediate work, which the render body
 * collapses into "Earlier activity".
 *
 * A surface is part of the answer, not the work behind it, so a turn that
 * replies with prose and an interactive surface keeps its prose in the answer
 * even when a scrap of text trails the surface. That is the shape the
 * onboarding greeting produces: greeting, `ui_show`, choice surface, then a
 * lone emoji.
 *
 * `drawsVisibleOutput` reports whether a group draws anything the user can
 * see: a timeline row, a dedicated inline card (subagent, workflow, ACP run,
 * background task, answered question), or other visible group output. A group
 * that draws nothing cannot separate two that do, so the walk passes straight
 * through it. The `ui_show` call that opened a surface draws no output of its
 * own, and neither does a thought whose reasoning never arrived. The first
 * activity group that does draw visible output is real intermediate work and
 * ends the answer.
 *
 * Returns -1 when the response carries no text at all, which leaves every group
 * outside the answer's range.
 */
export function finalResponseStartIndex(
  groups: readonly ContentBlockGroup[],
  drawsVisibleOutput: (group: ContentBlockGroup, index: number) => boolean,
): number {
  const lastTextIndex = groups.findLastIndex(
    (group) => group.type === "text" && group.text.trim().length > 0,
  );
  let start = lastTextIndex;
  let crossedSurface = false;
  for (let index = lastTextIndex - 1; index >= 0; index--) {
    const group = groups[index];
    if (!group || !drawsVisibleOutput(group, index)) {
      continue;
    }
    if (group.type === "surface") {
      crossedSurface = true;
      start = index;
      continue;
    }
    // Prose joins the answer only once the walk has crossed a surface it could
    // be introducing. Text that merely precedes more text is a lead-in to the
    // work between them, and stays collapsible.
    if (group.type === "text" && crossedSurface) {
      start = index;
      continue;
    }
    break;
  }
  return start;
}

/**
 * Project an activity group's ordered items into the card-rendering shape:
 * ordered `ToolCallCardItem`s (thinking text interleaved with tool calls)
 * plus the flat tool-call list. Empty thinking segments and suppressed UI
 * tools are dropped. Single source of truth for the transcript's
 * `MultiActivityGroup` props and the activity-steps side panel's live
 * re-derivation, so the two views cannot drift.
 */
export function activityItemsToCardData(items: ContentBlockActivityItem[]): {
  cardItems: ToolCallCardItem[];
  toolCalls: ChatMessageToolCall[];
} {
  const cardItems: ToolCallCardItem[] = [];
  const toolCalls: ChatMessageToolCall[] = [];
  for (const item of items) {
    if (item.type === "thinking") {
      if (item.thinking) {
        cardItems.push({
          kind: "thinking",
          text: item.thinking,
          startedAt: item.startedAt,
          completedAt: item.completedAt,
        });
      }
      continue;
    }
    const tc = item.toolCall;
    // UI surface tools are rendered by the inline surface widget (unless they
    // carry a pending confirmation, whose chip carries the inline card).
    if (isUiSurfaceToolCall(tc)) {
      continue;
    }
    toolCalls.push(tc);
    cardItems.push({ kind: "toolCall", toolCall: tc });
  }
  return { cardItems, toolCalls };
}

export function isSubagentSpawnCall(toolCall: ChatMessageToolCall): boolean {
  if (toolCall.name === "subagent_spawn") {
    return true;
  }
  if (toolCall.name !== "skill_execute") {
    return false;
  }
  const input = toolCall.input;
  if (input == null || typeof input !== "object") {
    return false;
  }
  return input.tool === "subagent_spawn";
}

export function isRunWorkflowCall(toolCall: ChatMessageToolCall): boolean {
  if (toolCall.name === "run_workflow") {
    return true;
  }
  if (toolCall.name !== "skill_execute") {
    return false;
  }
  const input = toolCall.input;
  if (input == null || typeof input !== "object") {
    return false;
  }
  return input.tool === "run_workflow";
}

export function isAcpSpawnCall(toolCall: ChatMessageToolCall): boolean {
  if (toolCall.name === "acp_spawn") {
    return true;
  }
  if (toolCall.name !== "skill_execute") {
    return false;
  }
  const input = toolCall.input;
  if (input == null || typeof input !== "object") {
    return false;
  }
  return input.tool === "acp_spawn";
}

export function isBackgroundBashCall(toolCall: ChatMessageToolCall): boolean {
  if (toolCall.name !== "bash" && toolCall.name !== "host_bash") {
    return false;
  }
  const input = toolCall.input;
  if (input == null || typeof input !== "object") {
    return false;
  }
  return input.background === true;
}

/**
 * Whether an activity group's tool calls produce a dedicated inline card
 * rather than a timeline row: a subagent spawn, or a call the render path
 * treats as card-backed (workflow, ACP run, background task, answered
 * question). Those cards are visible output and bound the final-response walk
 * the same way a drawn chip does.
 */
export function activityHasDedicatedCard(
  items: readonly ContentBlockActivityItem[],
  isCardBacked: (toolCall: ChatMessageToolCall) => boolean,
): boolean {
  for (const item of items) {
    if (item.type !== "tool_use") {
      continue;
    }
    if (isSubagentSpawnCall(item.toolCall) || isCardBacked(item.toolCall)) {
      return true;
    }
  }
  return false;
}

export function isTaskProgressSurface(surface: Surface): boolean {
  const data:
    | { template?: string; templateData?: { steps?: unknown } }
    | undefined = surface.data;
  return (
    data?.template === "task_progress" &&
    Array.isArray(data.templateData?.steps) &&
    data.templateData!.steps.length > 0
  );
}
