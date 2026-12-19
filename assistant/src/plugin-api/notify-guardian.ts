/**
 * Plugin-facing way to tell the guardian something.
 *
 * Sends the plugin's own message through the same path as
 * `assistant notifications send`: an `assistant.share` signal on the
 * `assistant_tool` channel carrying a `requestedMessage`. The decision engine
 * passes that message through verbatim, so sending costs no classifier call,
 * and the notification lands in the guardian's inbox and notification inbox.
 *
 * The calling plugin is taken from the execution context, so a hook, tool, or
 * route handler can call this but module scope cannot. Dedupe keys are
 * namespaced by plugin, so two plugins never suppress each other's messages.
 *
 * The notification pipeline is loaded on first use, not imported statically:
 * it reaches the persistence graph, and a static edge from plugin-api into
 * that graph breaks plugin suites that partial-mock a module in it (see
 * `index.test.ts`).
 */

import type { Urgency } from "../notifications/urgency.js";
import { getCurrentPluginName } from "../plugins/plugin-execution-context.js";

/** A message for the guardian. */
export interface GuardianNotification {
  /** The text the guardian sees, delivered as written. */
  message: string;
  /** Optional short title for channels that show one. */
  title?: string;
  /**
   * Send this message at most once per key. A later call with the same key
   * from the same plugin is dropped, even from another process (the
   * notification store enforces it). Name what makes the message unique,
   * e.g. `daily-spend:2026-12-07`.
   */
  dedupeKey?: string;
  /** How prominently to deliver it. Defaults to `"low"`. */
  urgency?: Urgency;
}

/** What became of a {@link notifyGuardian} call. */
export interface GuardianNotificationResult {
  /** The message was delivered to at least one channel. */
  dispatched: boolean;
  /** An earlier message with the same dedupe key already went out. */
  deduplicated: boolean;
}

/** Thrown when {@link notifyGuardian} cannot send the message. */
export class GuardianNotificationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GuardianNotificationError";
  }
}

/**
 * Send the guardian a notification from the calling plugin. Throws
 * {@link GuardianNotificationError} when no plugin is in context, the message
 * is empty, or the notification pipeline fails.
 */
export async function notifyGuardian(
  notification: GuardianNotification,
): Promise<GuardianNotificationResult> {
  const pluginName = getCurrentPluginName();
  if (pluginName === undefined) {
    throw new GuardianNotificationError(
      "notifyGuardian requires an active plugin execution context (no calling plugin found). " +
        "Call it from a hook, tool, or route handler rather than at module scope.",
    );
  }
  const message = notification.message.trim();
  if (message.length === 0) {
    throw new GuardianNotificationError(
      "notifyGuardian: message must not be empty",
    );
  }
  const title = notification.title?.trim();
  const source = `plugin:${pluginName}`;

  try {
    const { emitNotificationSignal } =
      await import("../notifications/emit-signal.js");
    const result = await emitNotificationSignal({
      sourceEventName: "assistant.share",
      sourceChannel: "assistant_tool",
      sourceContextId: source,
      attentionHints: {
        requiresAction: false,
        urgency: notification.urgency ?? "low",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      contextPayload: {
        requestedMessage: message,
        requestedBySource: source,
        ...(title ? { requestedTitle: title } : {}),
      },
      ...(notification.dedupeKey
        ? { dedupeKey: `${source}:${notification.dedupeKey}` }
        : {}),
      throwOnError: true,
    });
    return {
      dispatched: result.dispatched,
      deduplicated: result.deduplicated,
    };
  } catch (err) {
    throw new GuardianNotificationError(
      `notifyGuardian: the notification could not be sent: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err },
    );
  }
}
