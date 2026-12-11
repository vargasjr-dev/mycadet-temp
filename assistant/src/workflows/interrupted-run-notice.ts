/**
 * Tells the guardian which workflow runs an assistant restart cut short.
 *
 * Startup marks those runs `interrupted` and deliberately does not resume
 * them, since a resumed run can repeat a step with side effects. Without a
 * notice nobody learns there is something to resume.
 */

import { getLogger } from "../util/logger.js";
import { truncate } from "../util/truncate.js";
import type { WorkflowRun } from "./journal-store.js";

const log = getLogger("interrupted-run-notice");

/** Names listed in one notice before the rest are only counted. */
const MAX_LISTED_RUNS = 5;

const MAX_NAME_CHARS = 80;

export type InterruptedRun = Pick<
  WorkflowRun,
  "id" | "name" | "conversationId"
>;

function runName({ name }: InterruptedRun): string {
  return name ? `"${truncate(name, MAX_NAME_CHARS)}"` : "an unnamed workflow";
}

function noticeCopy(runs: readonly InterruptedRun[]): {
  title: string;
  message: string;
} {
  const [first] = runs;
  if (runs.length === 1 && first) {
    return {
      title: "A workflow was interrupted",
      message: `The assistant restarted while ${runName(first)} was running. Its finished steps are saved. To continue it, open the workflow and choose Resume, or ask me to resume it.`,
    };
  }
  const listed = runs.slice(0, MAX_LISTED_RUNS).map(runName);
  if (runs.length > listed.length) {
    listed.push(`${runs.length - listed.length} more`);
  }
  return {
    title: `${runs.length} workflows were interrupted`,
    message: `The assistant restarted while these workflows were running: ${listed.join(", ")}. Their finished steps are saved. To continue one, open it and choose Resume, or ask me to resume it.`,
  };
}

/** One notice for the whole restart. Never throws: startup must go on. */
export async function notifyInterruptedRuns(
  runs: readonly InterruptedRun[],
): Promise<void> {
  const [first] = runs;
  if (!first) {
    return;
  }
  try {
    const { title, message } = noticeCopy(runs);
    // Loaded on use: the notification pipeline reaches back into the daemon
    // modules that start workflows.
    const { emitNotificationSignal } =
      await import("../notifications/emit-signal.js");
    await emitNotificationSignal({
      sourceEventName: "workflow.interrupted",
      // The copy is already written, so it is delivered verbatim. Startup must
      // not call a model.
      sourceChannel: "assistant_tool",
      // A single run links to the conversation that holds its card.
      sourceContextId:
        (runs.length === 1 ? first.conversationId : null) ??
        "workflow-restart-notice",
      attentionHints: {
        requiresAction: false,
        urgency: "medium",
        isAsyncBackground: true,
        visibleInSourceNow: false,
      },
      contextPayload: { requestedTitle: title, requestedMessage: message },
    });
  } catch (err) {
    log.warn({ err }, "Failed to send the interrupted-workflow notice");
  }
}
