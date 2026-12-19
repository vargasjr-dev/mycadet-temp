import type { AssistantEventEnvelope } from "@mycadet/assistant-api";
import { captureError } from "@/lib/error-reporting/capture-error";
import type { CommandUrlProvenance } from "@/runtime/native-deep-link";

/**
 * Source of a synthetic `"app.resume"` event.
 *
 * `"visibility"`: `document.visibilitychange` fired with
 * `visibilityState === "visible"` on a web client.
 * `"app_state"`: Capacitor `App.appStateChange` fired with `isActive`
 * in the iOS native shell. Both describe the same physical edge on iOS,
 * where they fire milliseconds apart, so
 * `runtime/event-sources/lifecycle-edge.ts` publishes the pair once and
 * consumers see either label depending on which source arrived first.
 * `"online"`: `window.online` fired after `navigator.onLine` flipped
 * back to true; surfaced as a resume so consumers that just want
 * "we're probably stale, refresh" can subscribe to a single channel.
 * `"window_attention"`: the Electron main process reported the window this
 * renderer runs in leaving or returning to the screen. It is the desktop
 * renderer's only source for this edge, because Cadet windows disable
 * background throttling and that disables the Page Visibility API with it,
 * so `"visibility"` never fires there.
 *
 * The label is load-bearing on the hidden edge. A desktop window off screen
 * is not the same fact as a mobile app frozen by the OS or a browser tab
 * backgrounded: the desktop has no push fallback, so `assistant/sse-service.ts`
 * keeps the stream through a `"window_attention"` hide and tears down on the
 * other signals. Every other consumer treats the labels alike, which is what
 * gives the camera back and drops capture consent on a minimize.
 */
export type AppResumeSignal =
  | "visibility"
  | "app_state"
  | "online"
  | "window_attention";

/** Source of a synthetic `"app.hidden"` event. */
export type AppHiddenSignal = "visibility" | "app_state" | "window_attention";

/**
 * Map of bus event name → payload type. New event names are added
 * here so subscribers get exact handler types via the `keyof` lookup.
 */
export interface BusEventMap {
  /**
   * Re-broadcast of an SSE event received on the bus-owned
   * assistant-scoped `/v1/events` connection. The envelope carries
   * transport metadata (`seq`, `conversationId`, `emittedAt`);
   * subscribers read the semantic event from `envelope.message`.
   */
  "sse.event": AssistantEventEnvelope;
  "sse.opened": {
    assistantId: string;
    cause: "fresh" | "error" | "watchdog" | "resume" | "debug" | "anchor";
  };
  /**
   * The bus-owned SSE connection closed for a non-cancel reason
   * (network error, etc). Carries a short reason tag for diagnostics.
   * The bus will attempt to reopen on its own; consumers use this to
   * recover conversation-scoped turn state (e.g. settle processing
   * state, kick reachability probes).
   */
  "sse.closed": { reason: string };
  /**
   * Published by `cold-anchor.ts` once `/messages` has resolved with a
   * snapshot watermark `S` on a cold session. Tells the bus to bounce
   * its SSE connection so the reopen carries `lastSeenSeq = S` and the
   * daemon ring-replays the snapshot→attach gap. The cursor is already
   * seeded at `S` before this fires; if no connection is attached yet
   * the bounce is a no-op and the upcoming cold connect carries the
   * cursor directly.
   */
  "sse.anchor-requested": Record<string, never>;
  /** Page visible / app foregrounded / network came back online. */
  "app.resume": { signal: AppResumeSignal };
  /** Page hidden / app backgrounded. */
  "app.hidden": { signal: AppHiddenSignal };
  /**
   * Window attention changes from the Electron host or browser focus/blur.
   * Separate from visibility lifecycle events: losing focus reports presence
   * as away without stopping foreground hardware work in an on-screen window.
   */
  "app.attention": { attended: boolean };
  /** Browser reported the network came back. Fires alongside `app.resume`. */
  "app.online": Record<string, never>;
  /** Browser reported the network went away. */
  "app.offline": Record<string, never>;
  "power.suspend": Record<string, never>;
  "power.resume": Record<string, never>;
  "power.lock": Record<string, never>;
  "power.unlock": Record<string, never>;
  "power.active": Record<string, never>;
  /**
   * A `saveFile` download was handed to the browser's own download UI
   * (plain-browser host only). The browser owns everything after the
   * handoff, so this is the one signal that host can give: Electron
   * reports real outcomes via `download.done` instead, and Capacitor's
   * share sheet is its own feedback, so neither publishes this.
   * `use-download-feedback` is the consumer and owns the toast.
   */
  "download.started": { filename: string };
  /**
   * Terminal report for an Electron-host download: pushed by the main
   * process once it saved (or failed to save) a download this window
   * started, and published by `saveFile` itself when a URL source fails to
   * fetch before any download could start (the shell denies the anchor
   * fallback, so that failure has no other signal). The Capacitor save path
   * publishes the failure case too, when the source cannot be fetched or
   * staged before the share sheet presents; a presented sheet remains its
   * own feedback. `id` accompanies `state: "completed"` and keys the
   * file-manager reveal (`revealDownload`). The plain-browser host
   * publishes `download.started` at handoff instead.
   */
  "download.done": {
    id?: string;
    filename: string;
    state: "completed" | "interrupted";
  };
  "deeplink.send": { message: string };
  "deeplink.openThread": { threadId: string };
  /**
   * Open a conversation with a message staged in its composer:
   * `<scheme>://thread/<id>?message=…`, produced by the iOS
   * `SendMessageToChatIntent` (the "Send Message to Chat" Shortcuts
   * action). Split from `deeplink.openThread` because the consumer does
   * more than navigate. With `provenance: "intent"` it parks a
   * send-on-arrival request that the chat domain fulfils once the target
   * thread is confirmed to exist; otherwise it parks `message` as a
   * composer pre-fill and requests focus, so the user lands one tap from
   * sent (a custom-scheme link with no proven origin carries no caller
   * identity; see `useGlobalDeepLinkConsumer`). `message` is
   * bounded and sanitized by `parseOpenThreadDeepLink`; a thread link
   * whose message fails sanitization publishes plain `deeplink.openThread`
   * instead.
   */
  "deeplink.sendToThread": {
    threadId: string;
    message: string;
    /** As on `deeplink.startVoice`: proven intent origin, or `null`. */
    provenance: CommandUrlProvenance;
  };
  "deeplink.startVoice": {
    mode: "new" | "resume";
    prompt: string | null;
    /**
     * `"intent"` when the iOS shell proved an App Intent produced the URL
     * (`CommandURLProvenance.swift`); `null` for any other origin. A
     * proven prompt may be sent on the user's behalf; an unproven one is
     * only staged. See `CommandUrlProvenance` in `native-deep-link.ts`.
     */
    provenance: CommandUrlProvenance;
  };
  /**
   * A Home Screen widget's camera button was tapped: `<scheme>://camera`.
   * `useGlobalDeepLinkConsumer` navigates to the assistant and parks the
   * request, which the composer's attachment layer drains when it mounts
   * (the composer does not exist yet on a cold launch, and never exists on
   * settings / logs / account routes).
   */
  "deeplink.openCamera": {
    /** As on `deeplink.startVoice`; no consumer gates on it today. */
    provenance: CommandUrlProvenance;
  };
  /**
   * A Home Screen widget's New Chat button was tapped:
   * `<scheme>://new-chat`. `useGlobalDeepLinkConsumer` navigates to a fresh
   * draft conversation through `navigateToNewConversation`.
   */
  "deeplink.newChat": {
    /** As on `deeplink.startVoice`; no consumer gates on it today. */
    provenance: CommandUrlProvenance;
  };
  /**
   * A Home Screen widget's unread affordance was tapped:
   * `<scheme>://conversations`. `useGlobalDeepLinkConsumer` parks the request
   * in `usePendingDeepLinkStore` and lands on the chat; `ChatLayout` drains it
   * and brings up the conversation list, which on mobile is the drawer and on
   * a wider window is the sidebar.
   */
  "deeplink.openConversations": {
    /** As on `deeplink.startVoice`; no consumer gates on it today. */
    provenance: CommandUrlProvenance;
  };
  /**
   * Drain one share-inbox item written by the iOS Share Sheet extension:
   * `<scheme>://share/<id>`, or a Darwin / resume fallback with no id.
   * `inboxId` names the item when the command URL arrived; `null` means
   * take the newest unexpired item (the URL never opened the host). The
   * payload itself is not on the URL: `useGlobalDeepLinkConsumer` consumes
   * the App Group inbox and parks a send (`useShareInboxSend`). Inbox
   * existence is the send-authorization. A forged id finds nothing.
   */
  "deeplink.share": { inboxId: string | null };
  "deeplink.unknown": { url: string };
  /**
   * Connectivity state change from the Electron host. Main fuses
   * device-level online/offline with backend health-probe results into
   * three states: `"online"`, `"device-offline"`, `"backend-unreachable"`.
   *
   * Off Electron this never fires.
   */
  "connectivity.state": {
    state: "online" | "device-offline" | "backend-unreachable";
  };
}

export type BusEventName = keyof BusEventMap;
export type BusEventPayload<K extends BusEventName> = BusEventMap[K];
export type BusHandler<K extends BusEventName> = (
  payload: BusEventPayload<K>,
) => void;

type AnyHandler = (payload: never) => void;
let handlers: Map<BusEventName, Set<AnyHandler>> = new Map();

/**
 * Subscribe a handler to a bus event. Returns an unsubscribe
 * function; safe to call multiple times. Handlers are invoked
 * synchronously in registration order; a thrown handler is logged
 * and does not block downstream handlers.
 */
export function subscribe<K extends BusEventName>(
  event: K,
  handler: BusHandler<K>,
): () => void {
  let set = handlers.get(event);
  if (!set) {
    set = new Set();
    handlers.set(event, set);
  }
  set.add(handler);
  return () => {
    const current = handlers.get(event);
    if (!current) {
      return;
    }
    current.delete(handler);
    if (current.size === 0) {
      handlers.delete(event);
    }
  };
}

/** Publish a payload to every handler subscribed to `event`. */
export function publish<K extends BusEventName>(
  event: K,
  payload: BusEventPayload<K>,
): void {
  const set = handlers.get(event);
  if (!set || set.size === 0) {
    return;
  }
  // Snapshot before iterating so handlers that unsubscribe (or
  // resubscribe) during dispatch don't mutate the in-flight set.
  for (const handler of Array.from(set)) {
    try {
      (handler as (p: typeof payload) => void)(payload);
    } catch (err) {
      // One bad subscriber must not block downstream subscribers, and its
      // error must not stop here either: a handler that throws has skipped
      // the rest of its work for this event, and most subscribers have no
      // catch of their own. `captureError` reports to the console, tagged
      // with the event so one failing handler groups apart from another's.
      captureError(err, {
        context: "event_bus.handler",
        tags: { bus_event: event },
      });
    }
  }
}

/**
 * Reset the handler registry. Tests use this between cases to ensure
 * isolation; not intended for production callers.
 */
export function __resetForTesting(): void {
  handlers = new Map();
}
