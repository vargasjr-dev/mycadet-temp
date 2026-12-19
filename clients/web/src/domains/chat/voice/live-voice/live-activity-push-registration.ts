import {
  deleteLiveActivityToken,
  upsertLiveActivityToken,
} from "@/lib/push-api";
import {
  isLiveVoiceSessionActive,
  LIVE_VOICE_STATE_KEYS,
  liveVoiceSurfaceLabelKey,
  type LiveVoiceSessionState,
} from "@/domains/chat/voice/live-voice/live-voice-store";
import { fixedT } from "@/i18n";
import { captureError } from "@/lib/error-reporting/capture-error";
import { resolveSignedApnsEnvironment } from "@/runtime/apns-environment";
import { createStorageAccessor } from "@/utils/typed-storage";

/**
 * Every phase an activity can be pushed into, paired with its wording in the
 * app's current language.
 *
 * Derived from the key table rather than restated, so a phase added to the
 * session cannot quietly ship without server-side copy. `idle` and `failed` are
 * filtered out for the same reason they have no `ContentState.Phase` case:
 * neither has an activity to address.
 *
 * The non-reactive `t`, because this is plain module code on the registration
 * path rather than a render. The map is a snapshot of the language the
 * registration was made in, and the caller re-registers whenever anything the
 * platform composes from moves, the active locale included: a language switch
 * moves nothing in the session, so the caller keys on it directly.
 *
 * `muted` is baked into the table rather than left at its steady state. The
 * platform composes pushes by looking a phase up in this map, so a table built
 * as if the mic were live would push "Listening…" over the local "Muted" on the
 * first phase change after iOS suspends the web view, which is the only state
 * the island is ever seen in. Mute is a registered field for exactly this
 * reason and the caller re-registers when it moves, so every rebuild of this
 * map already carries the current value. `reconnecting` and silent-`speaking`
 * stay at their steady state: neither is registered, so the server genuinely
 * cannot observe them.
 */
function phaseLabels(muted: boolean): Record<string, string> {
  const t = fixedT("chat");
  const labels: Record<string, string> = {};
  const phases = (
    Object.keys(LIVE_VOICE_STATE_KEYS) as LiveVoiceSessionState[]
  ).filter(isLiveVoiceSessionActive);
  for (const phase of phases) {
    // Keyed through the same helper the room and the mirror use rather than the
    // raw table, so a server-pushed label is the string the user would have
    // seen locally, including the relabel rules.
    const key = liveVoiceSurfaceLabelKey(phase, false, true, muted);
    labels[phase] = key ? t(key) : "";
  }
  return labels;
}

interface ActivityRegistration {
  token: string;
  assistantId: string;
}

function parseRegistration(raw: string): ActivityRegistration | null {
  const value = JSON.parse(raw) as Partial<ActivityRegistration>;
  if (
    typeof value.token === "string" &&
    typeof value.assistantId === "string"
  ) {
    return { token: value.token, assistantId: value.assistantId };
  }
  return null;
}

const persistedRegistration =
  createStorageAccessor<ActivityRegistration | null>({
    key: "cadet:live_activity_registration",
    scope: "user",
    parse: parseRegistration,
    serialize: JSON.stringify,
    fallback: null,
  });

let registered: ActivityRegistration | null = null;

const pendingUpserts = new Set<Promise<void>>();

function trackUpsert(upsert: Promise<void>): void {
  pendingUpserts.add(upsert);
  void upsert.finally(() => {
    pendingUpserts.delete(upsert);
  });
}

/**
 * Tail of the upsert chain, so registrations reach the cloud in the order
 * they were made.
 *
 * The row is now content the cloud composes its pushes from, which makes
 * ordering load-bearing: two registrations in flight at once (a mute toggled
 * twice, or a mute landing while an avatar that loaded late re-registers the
 * accent) can arrive in either order, and the loser is what every subsequent
 * background push renders. Serializing costs nothing here, because a
 * registration is never on a latency path, and it makes "last call wins" true.
 */
let upsertChain: Promise<void> = Promise.resolve();

/** Everything the cloud needs to push at one running activity. */
export interface LiveActivityRegistration {
  token: string;
  assistantId: string;
  conversationId: string;
  /**
   * The island's accent and mute state, as {@link VoiceLiveActivityContent}
   * carries them.
   *
   * **They register rather than dispatch because the daemon cannot see
   * them.** The accent is the avatar color this layer renders and mute is a
   * local control the session never hears about, yet both are `ContentState`
   * fields, and a server push replaces that state wholesale, so a dispatch
   * composed without them would gray out the island and drop its mute glyph on
   * the first phase change after the app is backgrounded, which is the only
   * state the island is ever seen in. The cloud stores them on the token row
   * and composes every push from there; the caller re-registers when either
   * moves.
   */
  accentHex: string;
  muted: boolean;
}

/**
 * Register (or re-register) the activity's push token for a conversation.
 *
 * Safe to call repeatedly: iOS rotates tokens mid-activity and each value
 * invalidates the last, so every event re-registers. The cloud keys on
 * `(user, token)`, so a rotation replaces the row rather than accumulating one.
 */
export async function registerLiveActivityPushToken(
  registration: LiveActivityRegistration,
): Promise<void> {
  const upsert = upsertChain.then(() => upsertToken(registration));
  // The chain must not inherit a rejection, or one failed upsert would poison
  // every later registration for the session. `upsertToken` already swallows
  // its own failures; this covers the boundary.
  upsertChain = upsert.catch(() => undefined);
  trackUpsert(upsert);
  await upsert;
}

async function upsertToken({
  token,
  assistantId,
  conversationId,
  accentHex,
  muted,
}: LiveActivityRegistration): Promise<void> {
  try {
    const { App } = await import("@capacitor/app");
    const { id: bundleId } = await App.getInfo();
    // See `runtime/apns-environment.ts` for the shared-resolver rationale.
    const apnsEnvironment = await resolveSignedApnsEnvironment(bundleId);

    const result = await upsertLiveActivityToken(assistantId, {
      token,
      bundle_id: bundleId,
      apns_environment: apnsEnvironment,
      conversation_id: conversationId,
      labels: phaseLabels(muted),
      accent_hex: accentHex,
      muted,
    });

    if (result.error) {
      captureError(result.error, {
        context: "live_activity_push_registration",
        level: "warning",
        bestEffort: true,
      });
      return;
    }

    registered = { token, assistantId };
    persistedRegistration.save(registered);
  } catch (err) {
    captureError(err, {
      context: "live_activity_push_registration",
      level: "warning",
      bestEffort: true,
    });
  }
}

export async function unregisterLiveActivityPushToken(): Promise<void> {
  // Let any in-flight upsert finish first, or its registration lands *after*
  // this decides there is nothing to delete and outlives the session.
  if (pendingUpserts.size > 0) {
    await Promise.allSettled([...pendingUpserts]);
  }
  // Falls back to storage: a reload between registering and ending leaves the
  // module state empty while the registration is still very much live.
  const current = registered ?? persistedRegistration.load();
  if (current === null) {
    return;
  }
  registered = null;
  persistedRegistration.remove();
  try {
    await deleteLiveActivityToken(current.assistantId, current.token);
  } catch (err) {
    captureError(err, {
      context: "live_activity_push_unregistration",
      level: "warning",
      bestEffort: true,
    });
  }
}
