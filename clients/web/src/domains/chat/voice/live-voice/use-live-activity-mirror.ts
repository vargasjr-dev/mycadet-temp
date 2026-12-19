import { useEffect, useRef } from "react";

import {
  isLiveVoiceSessionActive,
  isOnToolStep,
  liveVoiceSurfaceLabelKey,
  subscribeSettledLiveVoiceState,
  useLiveVoiceStore,
  type LiveVoiceState,
} from "@/domains/chat/voice/live-voice/live-voice-store";
import { currentLocale, useTranslation, type TFunction } from "@/i18n";
import { getPublishedAvatarAccentHex } from "@/hooks/use-avatar-accent-var";
import { getIslandAvatarSource } from "@/hooks/use-island-avatar-source";
import {
  registerLiveActivityPushToken,
  unregisterLiveActivityPushToken,
} from "@/domains/chat/voice/live-voice/live-activity-push-registration";
import {
  endVoiceLiveActivity,
  startVoiceLiveActivity,
  subscribeVoiceLiveActivityPushToken,
  updateVoiceLiveActivity,
  type VoiceLiveActivityContent,
  type VoiceLiveActivityStart,
} from "@/runtime/native-live-activity";
import {
  endVoiceActivity,
  startVoiceActivity,
  updateVoiceActivity,
} from "@/runtime/desktop-voice-activity";
import type { VoiceActivityWork } from "@mycadet/ipc-contract";
import {
  buildCallWork,
  createCallWorkTracker,
  sameCallWork,
} from "@/domains/chat/voice/live-voice/call-work";
import { useSubagentStore } from "@/domains/chat/subagent-store";
import { memoizedAvatarEncode } from "@/utils/avatar-island-encode";
import { useAssistantIdentityStore } from "@/stores/assistant-identity-store";
import { assistantDisplayName } from "@/utils/assistant-display-name";

/**
 * The activity content for a session snapshot, or `null` when there should be
 * no activity at all.
 *
 * `idle` is the absence of a session; `failed` ends the activity rather than
 * rendering as a phase, because the failure is surfaced *in the app* (the
 * composer's error notice, the title-bar failure chip) where it can be
 * dismissed, and an island the user cannot act on is worse than none.
 */
function toActivityContent(
  session: LiveVoiceState,
  t: TFunction<"chat">,
): VoiceLiveActivityContent | null {
  if (!isLiveVoiceSessionActive(session.state)) {
    return null;
  }
  const phase =
    session.responsePhase === "escalated" &&
    session.state === "speaking" &&
    !session.assistantAudioActive
      ? "thinking"
      : session.state;
  const labelKey = liveVoiceSurfaceLabelKey(
    phase,
    session.reconnecting,
    session.assistantAudioActive,
    session.muted,
    null,
    isOnToolStep(session),
  );
  return {
    phase,
    // The room's label: the same `liveVoiceSurfaceLabelKey` call the room
    // makes, resolved through the same catalog, including its "Reconnecting…"
    // relabel, its silent-`speaking` to "Thinking…" remap, and its
    // muted-`listening` to "Muted" remap. The island and the desktop panel
    // therefore have no wording of their own to drift from, and they read in
    // whatever language the app is in.
    label: labelKey ? t(labelKey) : "",
    accentHex: getPublishedAvatarAccentHex() ?? "",
    muted: session.muted,
    outputMuted: session.outputMuted,
    // Escalation frames carry an empty activity label. Tool and approval
    // frames can temporarily overlay that response phase, so preserve their
    // server-owned detail until the matching empty frame clears it.
    detail: session.activityLabel,
    // Arrives on the same frame as the line above and is the other half of the
    // same fact: `detail` says the turn is waiting, this says which decision
    // it is waiting on, and only the second one makes the island's buttons
    // answerable. `""` for a turn that is not waiting, which is the state a
    // session spends nearly all of its time in.
    approvalRequestId: session.pendingApprovalRequestId ?? "",
  };
}

/**
 * The island avatar for the current assistant, encoding it on first use.
 *
 * The memo is shared with the Home Screen widget snapshot, which rasterizes the
 * same source through the same ladder at a budget of its own. Sharing it buys
 * one owner of the caching rules and the failure semantics rather than one
 * draw for both surfaces: the two run separate encodes, since each resolves its
 * own render and reads at its own budget. What reaches the island is unchanged:
 * the memo is keyed on the source's identity, exactly as this module's own
 * cache was, and holds a separate slot per budget so an island can never be
 * handed the widgets' larger encode and fail to start on it.
 */
async function islandAvatarBase64(): Promise<string | undefined> {
  const source = getIslandAvatarSource();
  if (source === null) {
    return undefined;
  }
  const encode = memoizedAvatarEncode(source);
  const base64 = encode.pending === null ? encode.base64 : await encode.pending;
  return base64 ?? undefined;
}

/**
 * Start the activity once the avatar is encoded.
 *
 * The encode is a canvas draw, so `start` is no longer synchronous with the
 * store transition that triggered it, and the session can move underneath it.
 * `currentStart` is therefore resolved *after* the await rather than captured
 * before it, and answers both questions the delay creates:
 *
 * - **The session ended.** It returns `null`, so `end` is not overtaken by a
 *   late `start` that would strand an island nothing is driving. That is the
 *   one failure the plugin's single-activity handle cannot clean up until the
 *   next launch.
 * - **The phase moved on.** It returns the *latest* content, not the phase that
 *   opened the window. Any `update` pushed while this was pending was dropped
 *   natively, because there was no activity to update yet, so starting from the
 *   captured payload would leave the island showing "Connecting…" until the
 *   next phase change happened to repaint it.
 */
async function startWithAvatar(
  currentStart: () => VoiceLiveActivityStart | null,
): Promise<void> {
  const avatarBase64 = await islandAvatarBase64();
  const start = currentStart();
  if (start === null) {
    return;
  }
  const payload = {
    ...start,
    ...(avatarBase64 ? { avatarBase64 } : {}),
  };
  await startVoiceLiveActivity(payload);
}

/** Whether two payloads would render the same island. */
function sameContent(
  a: VoiceLiveActivityContent,
  b: VoiceLiveActivityContent,
): boolean {
  return (
    a.phase === b.phase &&
    a.label === b.label &&
    a.accentHex === b.accentHex &&
    a.muted === b.muted &&
    a.outputMuted === b.outputMuted &&
    a.detail === b.detail &&
    // Compared as well as pushed: a wait can be entered and left without the
    // rest of the content moving at all, and an island whose buttons outlive
    // the decision behind them is worse than one that never had any.
    a.approvalRequestId === b.approvalRequestId
  );
}

export function useLiveActivityMirror(): void {
  const { t } = useTranslation("chat");
  /**
   * The translator the effect below resolves the phase label with.
   *
   * Held in a ref rather than closed over, because the effect runs once for the
   * mirror's whole lifetime: making it depend on `t` would tear the mirror down
   * on a language switch, and its cleanup ends the activity.
   */
  const translate = useRef(t);
  /**
   * Re-runs the mirror against the session as it stands, or `null` before the
   * effect has mounted and after it has torn down.
   */
  const resync = useRef<(() => void) | null>(null);

  useEffect(() => {
    let pushed: VoiceLiveActivityContent | null = null;
    /**
     * The work list last handed to the desktop surface. Desktop only: the
     * island's content has no room for it, so it is compared and pushed apart
     * from {@link pushed}.
     */
    let pushedWork: VoiceActivityWork[] = [];
    let workTracker = createCallWorkTracker();
    /** Wakes the mirror when a finished item is due off the list. */
    let workTimer: ReturnType<typeof setTimeout> | null = null;
    /**
     * The last settled session, for a resync driven by something other than
     * the session (a sub-agent moving, a finished item lingering out). Reading
     * the store's raw state there would catch a transition half-applied.
     */
    let lastSession: LiveVoiceState | null = null;
    const clearWorkTimer = (): void => {
      if (workTimer !== null) {
        clearTimeout(workTimer);
        workTimer = null;
      }
    };
    const currentWork = (session: LiveVoiceState): VoiceActivityWork[] => {
      const now = Date.now();
      const { work, nextChangeAt } = buildCallWork(
        {
          activityLabel: isOnToolStep(session) ? session.activityLabel : "",
          assistantName: assistantDisplayName(
            useAssistantIdentityStore.getState().name,
          ),
          conversationId: session.conversationId,
          subagents: Object.values(useSubagentStore.getState().byId),
          now,
        },
        workTracker,
      );
      clearWorkTimer();
      if (nextChangeAt !== null) {
        workTimer = setTimeout(
          () => {
            workTimer = null;
            if (lastSession !== null) {
              sync(lastSession);
            }
          },
          Math.max(0, nextChangeAt - now),
        );
      }
      return work;
    };
    /**
     * Bumped on every start and every end, so an in-flight `startWithAvatar`
     * can tell whether the session it was starting is still the current one.
     */
    let generation = 0;
    /**
     * The newest ActivityKit push token, or `null` before one arrives.
     *
     * It shows up some time *after* `start` resolves and can be reissued
     * mid-activity, so it is state rather than something `start` could return.
     */
    let pushToken: string | null = null;
    /**
     * What was last registered with the cloud, as `token:assistant:
     * conversation:accent:muted:locale`.
     *
     * Every part matters and none is stable: the token rotates; a session
     * started from a draft has no conversation id until the server's `ready`
     * assigns one; registering against `null` and never revisiting it would
     * leave the activity addressable by nothing; and the accent and mute state
     * are content the cloud composes its pushes from, so a stale
     * registration would push the island back to whatever they were at start.
     * The locale is in the key for that last reason too: the registration
     * carries a phase to label table, so a language switch (which moves nothing
     * in the session) has to re-upsert one built in the new language, or every
     * background push after it reads in the language the user just left.
     * Comparing the whole tuple re-registers when any part moves and stays
     * quiet when none does.
     */
    let registeredKey: string | null = null;

    const syncPushRegistration = (
      session: LiveVoiceState,
      content: VoiceLiveActivityContent,
    ): void => {
      const { assistantId, conversationId } = session;
      if (
        pushToken === null ||
        assistantId === null ||
        conversationId === null
      ) {
        return;
      }
      const { accentHex, muted } = content;
      // Read here rather than closed over: the resync a language switch fires
      // runs through this same path, and reading fresh is what lets it see the
      // locale that switch landed on.
      const key = `${pushToken}:${assistantId}:${conversationId}:${accentHex}:${String(muted)}:${currentLocale()}`;
      if (key === registeredKey) {
        return;
      }
      registeredKey = key;
      void registerLiveActivityPushToken({
        token: pushToken,
        assistantId,
        conversationId,
        accentHex,
        muted,
      });
    };

    function sync(session: LiveVoiceState): void {
      lastSession = session;
      const content = toActivityContent(session, translate.current);

      if (content === null) {
        if (pushed === null) {
          return;
        }
        pushed = null;
        pushedWork = [];
        workTracker = createCallWorkTracker();
        clearWorkTimer();
        generation += 1;
        // Dropped before the token is retired: the registration outlives the
        // activity otherwise, and the cloud would push a phase at an island
        // that no longer exists.
        pushToken = null;
        registeredKey = null;
        void unregisterLiveActivityPushToken();
        void endVoiceLiveActivity();
        endVoiceActivity();
        return;
      }

      syncPushRegistration(session, content);
      const work = currentWork(session);

      if (pushed === null) {
        pushed = content;
        pushedWork = work;
        generation += 1;
        const started = generation;
        const assistantName = assistantDisplayName(
          useAssistantIdentityStore.getState().name,
        );
        // Microphone controls must not wait for the island's avatar encode.
        startVoiceActivity({ ...content, assistantName, work });
        void startWithAvatar(() =>
          // Read at start time, not capture time. `pushed` tracks the newest
          // content, so a phase that landed during the avatar encode is what
          // the island opens on; its own `update` was dropped natively for
          // want of an activity to update.
          generation === started && pushed !== null
            ? {
                ...pushed,
                // An `ActivityAttributes` field, not `ContentState`: fixed for
                // the activity's lifetime, so it is read once here and never
                // pushed again. The avatar is added by `startWithAvatar` for
                // the same reason.
                assistantName,
              }
            : null,
        );
        return;
      }

      const contentChanged = !sameContent(pushed, content);
      const workChanged = !sameCallWork(pushedWork, work);
      if (!contentChanged && !workChanged) {
        return;
      }
      pushed = content;
      pushedWork = work;
      if (contentChanged) {
        void updateVoiceLiveActivity(content);
      }
      updateVoiceActivity({ ...content, work });
    }

    sync(useLiveVoiceStore.getState());
    resync.current = () => sync(useLiveVoiceStore.getState());
    const unsubscribe = subscribeSettledLiveVoiceState(sync);
    // Sub-agents move on their own clock, and only the desktop's list reads
    // them. Resynced against the last settled session, which a sub-agent's
    // event does not change.
    const unsubscribeSubagents = useSubagentStore.subscribe((next, prev) => {
      if (next.byId !== prev.byId && lastSession !== null) {
        sync(lastSession);
      }
    });
    // Subscribed for the mirror's whole lifetime rather than per activity: the
    // token can arrive before the next settled state does, and a listener
    // attached per `start` would miss it.
    const unsubscribeToken = subscribeVoiceLiveActivityPushToken(
      ({ token }) => {
        pushToken = token;
        const session = useLiveVoiceStore.getState();
        const content = toActivityContent(session, translate.current);
        // A token for a session that has already ended registers nothing: the
        // activity it addresses is on its way out, and the `end` path has
        // already dropped the registration.
        if (content !== null) {
          syncPushRegistration(session, content);
        }
      },
    );

    return () => {
      resync.current = null;
      unsubscribe();
      unsubscribeSubagents();
      clearWorkTimer();
      unsubscribeToken();
      // A surface that outlives its mirror sits on the Lock Screen, or floats
      // over the desktop, showing a phase nothing is driving.
      if (pushed !== null) {
        pushed = null;
        pushToken = null;
        registeredKey = null;
        void unregisterLiveActivityPushToken();
        void endVoiceLiveActivity();
        endVoiceActivity();
      }
    };
  }, []);

  // The phase label is catalog copy, so switching language mid-call changes
  // what both surfaces should read while nothing in the session moves. Nothing
  // would push it otherwise, and the island a user is looking at would stay in
  // the language they just left. The same resync re-upserts the push
  // registration, which carries the table every server-composed push is worded
  // from.
  useEffect(() => {
    translate.current = t;
    resync.current?.();
  }, [t]);
}
