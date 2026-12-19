import { postChatMessage } from "@/domains/chat/api/messages";
import { resolveSupportsChannelSetupCloseNotify } from "@/lib/backwards-compat/channel-setup-close-notify";
import { captureError } from "@/lib/error-reporting/capture-error";
import type { ChannelSetupPayload } from "@/stores/viewer-store";

export function buildChannelSetupClosedMessage(channel: string): string {
  return `[User action on channel_setup surface: closed the ${channel} setup wizard]`;
}

/**
 * LLM-visible marker for a wizard handed off to the Contacts page (phone
 * clients and narrow windows render channel setup there instead of a side
 * drawer). The Contacts flow runs standalone and cannot auto-notify on
 * completion, so this marker tells the assistant to fall back to asking the
 * user to report when they're done.
 */
export function buildChannelSetupHandedOffMessage(channel: string): string {
  return `[User action on channel_setup surface: moved the ${channel} setup to the Contacts page]`;
}

/**
 * LLM-visible marker for a wizard the user finished with an explicit request
 * to verify their identity on the channel, carried by the payload's
 * `verify_requested` outcome. Richer than the plain close: the assistant can
 * proceed straight to identity verification instead of asking whether setup
 * completed.
 */
export function buildChannelSetupVerifyRequestedMessage(
  channel: string,
): string {
  return `[User action on channel_setup surface: completed the ${channel} setup wizard and asked to verify their identity]`;
}

export async function notifyChannelSetupClosed(
  payload: ChannelSetupPayload,
): Promise<void> {
  await sendChannelSetupSignal(
    payload,
    payload.outcome === "verify_requested"
      ? buildChannelSetupVerifyRequestedMessage(payload.channel)
      : buildChannelSetupClosedMessage(payload.channel),
  );
}

/**
 * Signal that the channel-setup wizard was handed off to the Contacts page
 * (the phone / narrow-viewport flow) instead of running in the side drawer.
 * Same delivery contract as {@link notifyChannelSetupClosed}.
 */
export async function notifyChannelSetupHandedOff(
  payload: ChannelSetupPayload,
): Promise<void> {
  await sendChannelSetupSignal(
    payload,
    buildChannelSetupHandedOffMessage(payload.channel),
  );
}

async function sendChannelSetupSignal(
  payload: ChannelSetupPayload,
  content: string,
): Promise<void> {
  const conversationId = payload.conversationId;
  if (!conversationId) {
    return;
  }

  try {
    if (!(await resolveSupportsChannelSetupCloseNotify())) {
      return;
    }
    // `scripted: true` is required: this text is machine-authored (the
    // `[User action on ...]` synthetic convention), and the daemon defaults
    // unmarked sends to `scripted: false` ("the user typed this"), which
    // counts the turn toward activation and trips the
    // `assert_scripted_signals_agree` dbt test against the text classifier.
    const result = await postChatMessage(
      payload.assistantId,
      conversationId,
      content,
      { hidden: true, scripted: true },
    );
    if (!result.ok) {
      captureError(
        new Error(`channel_setup close notify rejected: HTTP ${result.status}`),
        { context: "channel_setup_close_notify" },
      );
    }
    // Deliberately no local turn-store transition. Activity for the turn
    // this wakes renders through the daemon-driven paths that cover every
    // daemon-initiated turn: `assistant_turn_start` patches the
    // conversation's `isProcessing` (stop affordance + sidebar badge) and
    // the rolling-snapshot reducer renders running tool cards from the
    // first `tool_use_start`. An optimistic local "thinking" here would
    // have no per-send recovery (no poll fallback, no reconciliation kick)
    // and could strand the UI if the stream drops in the send window.
  } catch (err) {
    captureError(err, { context: "channel_setup_close_notify" });
  }
}
