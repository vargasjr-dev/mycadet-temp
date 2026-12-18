import type { ConversationSurfaceSnapshot } from "../../../../../daemon/conversation-surface-snapshots.js";
export function taskProgressData(
  title: string,
  steps: Array<{ label: string; status: string }>,
): Record<string, unknown> {
  return {
    template: "task_progress",
    templateData: { title, steps },
  };
}

export function cardSnapshot(
  surfaceId: string,
  data: Record<string, unknown>,
  extras?: Partial<ConversationSurfaceSnapshot>,
): ConversationSurfaceSnapshot {
  return {
    surfaceId,
    surfaceType: "card",
    data,
    completed: false,
    ...extras,
  };
}
