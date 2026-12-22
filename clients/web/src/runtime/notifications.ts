import {
  LocalNotifications,
  type LocalNotificationSchema,
} from "@capacitor/local-notifications";
import type { PushNotificationSchema } from "@capacitor/push-notifications";
import type {
  NotificationDeliveryResult,
  NotificationIdentity,
  ShowNotificationPayload,
  SystemPermissionStatus,
} from "@mycadet/ipc-contract";

import { notificationintentresultPost } from "@/generated/daemon/sdk.gen";
import type { NotificationintentresultPostData } from "@/generated/daemon/types.gen";
import { t } from "@/i18n";
import {
  ANDROID_ALERTS_CHANNEL_ID,
  ensureAndroidAlertsChannel,
} from "@/runtime/android-notification-channels";
import {
  allowsLegacyAndroidNotificationFallback,
  postAndroidSenderNotification,
} from "@/runtime/android-sender-notification";
import {
  browserNotificationConversationKey,
  browserNotificationDelivery,
} from "@/runtime/browser-notification-delivery";
import { getElectronNotificationHost } from "@/runtime/electron-notification-host";
import { isElectron } from "@/runtime/is-electron";
import { isNativePlatform } from "@/runtime/native-platform";
import { getNotificationIdentitySnapshot } from "@/runtime/notification-avatar";
import {
  resolveNotificationSender,
  type OwnedNotificationName,
  type NotificationSenderResolution,
} from "@/runtime/notification-sender";
import {
  __resetNotificationTapsForTests,
  dispatchNotificationTap,
  registerNotificationTapHandler,
  type NotificationTapHandler,
  type NotificationTapPayload,
} from "@/runtime/notification-taps";
import { isNativeAndroid, isNativeIOS } from "@/runtime/platform-detection";
import {
  extractPushConversationId,
  extractScopedPushTapPayload,
  hasSessionConfirmedRemotePushRegistration,
} from "@/runtime/push-registration";
import {
  allowsLegacyNotificationFallback,
  postSenderNotification,
} from "@/runtime/sender-notification";
import { isClientAttended } from "@/runtime/window-attention";
import { useConversationStore } from "@/stores/conversation-store";
import { isConversationChatPath } from "@/utils/routes";

/**
 * Capacitor / APNs category for the "Go to Conversation" action. Must stay
 * aligned with `NotificationCategories.intentIdentifier` in the iOS shell and
 * `APNS_CONVERSATION_CATEGORY` on the cloud APNs sender.
 */
export const NOTIFICATION_INTENT_ACTION_TYPE_ID = "notificationIntent";

/** Action id inside {@link NOTIFICATION_INTENT_ACTION_TYPE_ID}. */
export const NOTIFICATION_INTENT_VIEW_ACTION_ID = "view";

/** Current notification permission status, cached after first resolution. */
type PermissionState = "granted" | "denied" | "prompt" | "unsupported";

let cachedPermission: PermissionState | null = null;
let pendingPermissionRequest: Promise<PermissionState> | null = null;
let browserPermissionRequest: Promise<PermissionState> | null = null;
let tapListenersRegistered = false;
let conversationActionTypeRegistered = false;
let conversationActionTypePromise: Promise<void> | null = null;
const recentNativeDeliveryIds = new Set<string>();
const nativeDeliveryPromises = new Map<string, Promise<void>>();
const MAX_RECENT_DELIVERY_IDS = 128;
const NOTIFICATION_DELIVERY_KEY_MAX_CHARACTERS = 512;
const focusedNotificationDeliveryKeys = new Set<string>();
const MAX_FOCUSED_NOTIFICATION_DELIVERY_KEYS = 128;
const INVALID_NOTIFICATION_IDENTITY_SENTINEL = Object.freeze({});

type NotificationIdentifier =
  | { status: "absent" }
  | { status: "invalid"; value: string }
  | { status: "valid"; value: string };

function notificationIdentifier(
  value: string | undefined,
): NotificationIdentifier {
  const trimmed = value?.trim();
  if (!trimmed) {
    return { status: "absent" };
  }
  return trimmed.length <= NOTIFICATION_DELIVERY_KEY_MAX_CHARACTERS
    ? { status: "valid", value: trimmed }
    : { status: "invalid", value: trimmed };
}

function notificationDeliveryKey(
  correlationId: string | undefined,
  deliveryId: string | undefined,
  requestKey?: string,
): NotificationIdentifier {
  for (const candidate of [correlationId, deliveryId, requestKey]) {
    const identifier = notificationIdentifier(candidate);
    if (identifier.status !== "absent") {
      return identifier;
    }
  }
  return { status: "absent" };
}

function retainFocusedNotificationDeliveryKey(key: string): void {
  focusedNotificationDeliveryKeys.delete(key);
  focusedNotificationDeliveryKeys.add(key);
  if (
    focusedNotificationDeliveryKeys.size >
    MAX_FOCUSED_NOTIFICATION_DELIVERY_KEYS
  ) {
    const oldest = focusedNotificationDeliveryKeys.values().next().value;
    if (oldest) {
      focusedNotificationDeliveryKeys.delete(oldest);
    }
  }
}

/** Share focused-chat suppression across the foreground FCM and SSE routes. */
export function shouldSuppressFocusedNotificationDelivery(
  correlationId: string | undefined,
  deliveryId: string | undefined,
  focused: boolean,
): boolean {
  const key = notificationDeliveryKey(correlationId, deliveryId);
  if (key.status !== "valid") {
    return focused;
  }
  if (focusedNotificationDeliveryKeys.has(key.value)) {
    retainFocusedNotificationDeliveryKey(key.value);
    return true;
  }
  if (!focused) {
    return false;
  }
  retainFocusedNotificationDeliveryKey(key.value);
  return true;
}

/**
 * True when the current host supports system notifications at all (Electron
 * main-process Notification, Capacitor LocalNotifications, or the browser
 * Notification API).
 */
export function isNotificationsSupported(): boolean {
  const desktop = getElectronNotificationHost();
  if (desktop || isElectron()) {
    return !!desktop?.notifications;
  }
  if (isNativePlatform()) {
    return true;
  }
  return "Notification" in window;
}

async function checkNativePermission(): Promise<PermissionState> {
  try {
    const { display } = await LocalNotifications.checkPermissions();
    if (display === "granted") {
      return "granted";
    }
    if (display === "denied") {
      return "denied";
    }
    return "prompt";
  } catch {
    return "unsupported";
  }
}

function checkBrowserPermission(): PermissionState {
  if (typeof Notification === "undefined") {
    return "unsupported";
  }
  switch (Notification.permission) {
    case "granted":
      return "granted";
    case "denied":
      return "denied";
    default:
      return "prompt";
  }
}

async function requestNativePermission(): Promise<PermissionState> {
  try {
    const { display } = await LocalNotifications.requestPermissions();
    if (display === "granted") {
      return "granted";
    }
    if (display === "denied") {
      return "denied";
    }
    return "prompt";
  } catch {
    return "unsupported";
  }
}

async function requestBrowserPermission(): Promise<PermissionState> {
  if (typeof Notification === "undefined") {
    return "unsupported";
  }
  const result = await Notification.requestPermission();
  if (result === "granted") {
    return "granted";
  }
  if (result === "denied") {
    return "denied";
  }
  return "prompt";
}

/**
 * Resolve the current permission state without prompting the user.
 */
export async function getNotificationPermission(): Promise<PermissionState> {
  const desktop = getElectronNotificationHost();
  if (desktop) {
    try {
      const state = await desktop.permissions?.getState();
      return desktopPermission(state?.notifications.status);
    } catch {
      return "unsupported";
    }
  }
  if (cachedPermission) {
    return cachedPermission;
  }
  const state = isNativePlatform()
    ? await checkNativePermission()
    : checkBrowserPermission();
  cachedPermission = state;
  return state;
}

export async function refreshNotificationPermission(): Promise<PermissionState> {
  cachedPermission = null;
  return getNotificationPermission();
}

export async function ensureNotificationPermission(): Promise<PermissionState> {
  const current = await getNotificationPermission();
  if (current !== "prompt") {
    return current;
  }
  pendingPermissionRequest ??= requestPermissionOnce();
  return pendingPermissionRequest;
}

/**
 * Issue the permission request and cache its outcome. Kept memoized for the
 * life of the session (never cleared): a resolved grant or denial is served
 * from `cachedPermission` on the next call, and an unanswered or throwing
 * prompt resolves to `"prompt"` without re-prompting.
 */
async function requestPermissionOnce(): Promise<PermissionState> {
  try {
    const result = isNativePlatform()
      ? await requestNativePermission()
      : await requestBrowserPermission();
    cachedPermission = result;
    return result;
  } catch {
    // `Notification.requestPermission()` throws on older browsers and when
    // the page lacks the activation some engines require. Treat it as
    // unanswered rather than denied.
    return "prompt";
  }
}

/** Browser settings action. An unanswered prompt can be retried by a gesture. */
export function requestBrowserNotificationPermission(): Promise<PermissionState> {
  if (isNativePlatform() || isElectron() || getElectronNotificationHost()) {
    return getNotificationPermission();
  }
  if (browserPermissionRequest) {
    return browserPermissionRequest;
  }
  // Read and invoke synchronously so engines retain the initiating gesture.
  const current = checkBrowserPermission();
  if (current !== "prompt") {
    cachedPermission = current;
    return Promise.resolve(current);
  }
  browserPermissionRequest = requestPermissionOnce().finally(() => {
    browserPermissionRequest = null;
  });
  return browserPermissionRequest;
}

function desktopPermission(status?: SystemPermissionStatus): PermissionState {
  switch (status) {
    case "granted":
      return "granted";
    case "denied":
    case "restricted":
      return "denied";
    case "unknown":
    case "not-determined":
      return "prompt";
    default:
      return "unsupported";
  }
}

export async function requestDesktopNotificationPermission(): Promise<PermissionState> {
  try {
    const state =
      await getElectronNotificationHost()?.permissions?.request(
        "notifications",
      );
    return desktopPermission(state?.status);
  } catch {
    return "unsupported";
  }
}

/** Browser settings remain reachable when this browser lacks the API. */
export function isBrowserNotificationHost(): boolean {
  return !isElectron() && !getElectronNotificationHost() && !isNativePlatform();
}

/**
 * Register the conversation action category with the OS. Capacitor's
 * `registerActionTypes` replaces the process-wide category set, so this
 * must include every action type we rely on. The iOS shell also registers
 * the same identifier at launch so remote pushes can show the action
 * before JS loads.
 */
async function ensureConversationActionType(): Promise<void> {
  if (conversationActionTypeRegistered) {
    return;
  }
  if (conversationActionTypePromise) {
    await conversationActionTypePromise;
    return;
  }
  conversationActionTypePromise = (async () => {
    try {
      await LocalNotifications.registerActionTypes({
        types: [
          {
            id: NOTIFICATION_INTENT_ACTION_TYPE_ID,
            actions: [
              {
                id: NOTIFICATION_INTENT_VIEW_ACTION_ID,
                title: t("localNotification.goToConversation"),
                foreground: true,
              },
            ],
          },
        ],
      });
      conversationActionTypeRegistered = true;
    } catch {
      // Best-effort: banners still fire without the action button.
    } finally {
      conversationActionTypePromise = null;
    }
  })();
  await conversationActionTypePromise;
}

async function registerTapListeners(): Promise<void> {
  if (tapListenersRegistered) {
    return;
  }
  tapListenersRegistered = true;

  // Electron path: subscribe to main-process notification action events.
  // Converts the richer `NotificationActionEvent` into the common
  // `NotificationTapPayload` so the same `tapHandler` is invoked
  // regardless of platform. The listener is permanent (app lifetime).
  const desktopNotifications = getElectronNotificationHost()?.notifications;
  if (desktopNotifications) {
    try {
      await desktopNotifications.onAction((event) => {
        dispatchNotificationTap({
          conversationId: event.conversationId,
          sourceEventName: `electron:${event.category}:${event.kind}`,
          deliveryId: event.deliveryId,
          identity: event.identity,
        });
      });
    } catch {
      tapListenersRegistered = false;
    }
    return;
  }

  if (!isNativePlatform()) {
    return;
  }
  try {
    await ensureConversationActionType();
    await LocalNotifications.addListener(
      "localNotificationActionPerformed",
      (action) => {
        const extra = action.notification.extra as
          | NotificationTapPayload
          | undefined;
        if (extra) {
          dispatchNotificationTap(extra);
        }
      },
    );
  } catch {
    tapListenersRegistered = false;
  }
}

export function setNotificationTapHandler(
  handler: NotificationTapHandler,
): void {
  registerNotificationTapHandler(handler);
  void registerTapListeners();
}

/**
 * Notifications API requires a 32-bit signed integer ID. Hash the daemon's
 * string deliveryId (or title+body if absent) into that range so repeat
 * deliveries of the same notification replace rather than stack.
 */
function toNotificationId(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 0x7fffffff;
}

async function scheduleNativeDelivery(
  deliveryId: string,
  notification: LocalNotificationSchema,
): Promise<void> {
  if (recentNativeDeliveryIds.has(deliveryId)) {
    return;
  }
  let pending = nativeDeliveryPromises.get(deliveryId);
  if (!pending) {
    pending = (async () => {
      try {
        try {
          await ensureAndroidAlertsChannel();
          await LocalNotifications.schedule({ notifications: [notification] });
        } catch {
          await ensureAndroidAlertsChannel();
          await LocalNotifications.schedule({ notifications: [notification] });
        }
        recentNativeDeliveryIds.add(deliveryId);
        if (recentNativeDeliveryIds.size > MAX_RECENT_DELIVERY_IDS) {
          const oldest = recentNativeDeliveryIds.values().next().value;
          if (oldest) {
            recentNativeDeliveryIds.delete(oldest);
          }
        }
      } finally {
        nativeDeliveryPromises.delete(deliveryId);
      }
    })();
    nativeDeliveryPromises.set(deliveryId, pending);
  }
  await pending;
}

async function scheduleLegacyNativeNotification(
  correlationId: string | undefined,
  notification: LocalNotificationSchema,
): Promise<void> {
  if (correlationId && isNativeAndroid()) {
    await scheduleNativeDelivery(correlationId, notification);
    return;
  }
  await ensureAndroidAlertsChannel();
  await LocalNotifications.schedule({ notifications: [notification] });
}

function nativeDeliveryFailure(
  result: Exclude<
    NotificationDeliveryResult,
    { status: "posted" } | { status: "duplicate" }
  >,
): string {
  if (result.status === "blocked" || result.status === "unavailable") {
    return result.reason ?? `Native notification ${result.status}`;
  }
  return result.errorMessage ?? `Native notification ${result.status}`;
}

/**
 * Resolve the conversation this notification should deep-link to.
 *
 * Daemon-side notification emitters set `deepLinkMetadata.conversationId`
 * explicitly in `broadcaster.ts` (the only production construction site
 * for cadet-channel deep links). The web client receives notifications
 * only on the cadet channel, so `conversationId` is always present in
 * `deepLinkMetadata` for any notification that reaches this code path.
 */
export function extractConversationId(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  if (!metadata) {
    return undefined;
  }
  const { conversationId } = metadata;
  if (typeof conversationId === "string" && conversationId.length > 0) {
    return conversationId;
  }
  return undefined;
}

export function isFocusedNotificationConversation(
  conversationId: string,
  pathname: string,
): boolean {
  return (
    conversationId === useConversationStore.getState().activeConversationId &&
    isConversationChatPath(pathname) &&
    isClientAttended()
  );
}

export interface PostLocalNotificationArgs {
  title: string;
  body: string;
  /** Recheck captured session ownership before an asynchronous browser post. */
  canDeliver?: () => boolean;
  sourceEventName: string;
  /** Verified assistant name carried by this notification event. */
  assistantName?: string;
  deliveryId?: string;
  correlationId?: string;
  deepLinkMetadata?: Record<string, unknown>;
  /** Routing identity captured by the event subscriber before any await. */
  identity?: NotificationIdentity;
  /** Identity-store name captured for the same scoped routing identity. */
  identityStoreName?: OwnedNotificationName | null;
  /** Preserve a present untrusted push identity so tap routing fails closed. */
  requiresScopedIdentity?: boolean;
  rawIdentity?: unknown;
  /**
   * When set alongside `deliveryId`, `postLocalNotification` sends a
   * `notification_intent_result` ack to the daemon after scheduling the
   * banner (or on failure) so delivery audit trails stay consistent with
   * the macOS client. Callers for skip paths (guardian-scoped,
   * focused-conversation, etc.) should invoke {@link sendNotificationIntentAck}
   * directly with `success=true`.
   */
  assistantId?: string;
  /**
   * True when the daemon confirmed the cloud (APNs) channel accepted a
   * remote push for this delivery. A native app that is hidden at intent
   * arrival with a session-confirmed push registration skips the local
   * banner so the remote push is the only one.
   */
  remotePushDispatched?: boolean;
  /** Native platforms that accepted this delivery for remote push. */
  remotePushPlatforms?: ("ios" | "android")[];
}

export type NotificationSoundDisposition =
  | "web-sound"
  | "native-owned"
  | "silent";

async function acknowledgeSuppressedNotification(
  args: PostLocalNotificationArgs,
): Promise<"silent"> {
  if (args.assistantId && args.deliveryId) {
    await sendNotificationIntentAck(args.assistantId, args.deliveryId, true);
  }
  return "silent";
}

function browserNotificationDeliveryKey(args: PostLocalNotificationArgs): {
  tag: string;
  receiptKey: string | null;
} {
  const key = notificationDeliveryKey(args.correlationId, args.deliveryId);
  const tag = JSON.stringify([
    args.identity?.scopeId ?? null,
    args.identity?.assistantId ?? args.assistantId ?? null,
    key.status === "valid"
      ? key.value
      : `${args.sourceEventName}:${args.title}:${args.body}`,
  ]);
  return {
    tag,
    receiptKey: args.identity && key.status === "valid" ? tag : null,
  };
}

async function notificationFailureSound(
  args: PostLocalNotificationArgs,
  errorMessage: string,
): Promise<NotificationSoundDisposition> {
  if (isBrowserNotificationHost()) {
    const result = await browserNotificationDelivery.claimSound(
      browserNotificationDeliveryKey(args).receiptKey,
      args.canDeliver,
      browserNotificationConversationKey(
        args.identity,
        extractConversationId(args.deepLinkMetadata),
      ),
    );
    if (result === "suppressed") {
      return acknowledgeSuppressedNotification(args);
    }
    if (result !== "claimed" || (args.canDeliver && !args.canDeliver())) {
      return "silent";
    }
  }
  if (args.assistantId && args.deliveryId) {
    await sendNotificationIntentAck(
      args.assistantId,
      args.deliveryId,
      false,
      errorMessage,
    );
  }
  if (isBrowserNotificationHost() && args.canDeliver && !args.canDeliver()) {
    return "silent";
  }
  return "web-sound";
}

/**
 * POST `notification_intent_result` to the daemon via the cloud platform's
 * runtime proxy. Mirrors the macOS client's
 * `NotificationClient.sendIntentResult` (which POSTs to the gateway) so the
 * daemon's `notificationDeliveries` table records client-side outcomes for
 * every delivery, regardless of the cloud that handled it. Best-effort:
 * network errors are swallowed because the banner UX has already happened
 * and retrying the ack would not change user-visible behavior.
 */
export async function sendNotificationIntentAck(
  assistantId: string,
  deliveryId: string,
  success: boolean,
  errorMessage?: string,
): Promise<void> {
  try {
    const body: NotificationintentresultPostData["body"] = {
      deliveryId,
      success,
    };
    if (errorMessage) {
      body.errorMessage = errorMessage;
    }
    await notificationintentresultPost({
      path: { assistant_id: assistantId },
      body,
      throwOnError: false,
    });
  } catch {}
}

type SenderPayload = Pick<
  ShowNotificationPayload,
  | "presentation"
  | "identity"
  | "nameProvenance"
  | "suppressGroupTitle"
  | "sender"
>;

function resolveSenderAtIntent(
  args: PostLocalNotificationArgs,
): NotificationSenderResolution | null {
  if (
    !args.identity ||
    (args.assistantId !== undefined &&
      args.identity.assistantId !== args.assistantId)
  ) {
    return null;
  }
  return resolveNotificationSender({
    presentation: "assistant",
    identity: args.identity,
    assistantName: args.assistantName,
    identityStoreName: args.identityStoreName,
    verifiedSnapshot: getNotificationIdentitySnapshot(args.identity),
    title: args.title,
  });
}

function senderPayload(
  resolution: NotificationSenderResolution | null,
): SenderPayload {
  if (!resolution) {
    return {};
  }
  if (resolution.presentation === "app") {
    return {
      presentation: "app",
      identity: resolution.identity,
    };
  }
  return {
    presentation: "assistant",
    identity: resolution.identity,
    nameProvenance: resolution.nameProvenance,
    ...(resolution.suppressGroupTitle
      ? { suppressGroupTitle: resolution.suppressGroupTitle }
      : {}),
    ...(resolution.sender ? { sender: resolution.sender } : {}),
  };
}

function browserNotificationIcon(
  resolution: NotificationSenderResolution | null,
): string | undefined {
  return resolution?.presentation === "assistant" && resolution.sender
    ? `data:image/png;base64,${resolution.sender.avatarBase64}`
    : undefined;
}

export async function postLocalNotification(
  args: PostLocalNotificationArgs,
): Promise<NotificationSoundDisposition> {
  const desktop = getElectronNotificationHost();
  const electronHost = !!desktop || isElectron();
  const senderResolution = resolveSenderAtIntent(args);
  const presentationPayload = senderPayload(senderResolution);
  const { sender: _sender, ...tapPresentationPayload } = presentationPayload;
  const browserHost = !electronHost && !isNativePlatform();
  const browserConversationKey = browserHost
    ? browserNotificationConversationKey(
        args.identity,
        extractConversationId(args.deepLinkMetadata),
      )
    : null;

  if (browserHost && args.canDeliver && !args.canDeliver()) {
    return "silent";
  }
  // Suppress the fallback chime too when permission is absent or unsupported.
  if (
    browserNotificationDelivery.isConversationAttended(browserConversationKey)
  ) {
    return acknowledgeSuppressedNotification(args);
  }

  if (!isNotificationsSupported()) {
    return notificationFailureSound(
      args,
      "Notifications not supported on this client",
    );
  }

  if (desktop?.notifications) {
    let success = true;
    let errorMessage: string | undefined;
    try {
      const result = await desktop.notifications.show({
        category: "notificationIntent",
        title: args.title,
        body: args.body,
        deliveryId: args.deliveryId,
        conversationId: extractConversationId(args.deepLinkMetadata),
        deepLinkMetadata: args.deepLinkMetadata,
        ...presentationPayload,
      });
      success = result.success;
      errorMessage = result.errorMessage;
    } catch (err) {
      success = false;
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    if (args.assistantId && args.deliveryId) {
      await sendNotificationIntentAck(
        args.assistantId,
        args.deliveryId,
        success,
        errorMessage,
      );
    }
    return "web-sound";
  }

  // Snapshot before the awaits below: the remote-push dedup skip must see
  // visibility at intent arrival, not after an async native-bridge gap.
  const visibilityAtIntent = document.visibilityState;

  const permission = isNativePlatform()
    ? await ensureNotificationPermission()
    : await (browserPermissionRequest ?? refreshNotificationPermission());
  if (args.canDeliver && !args.canDeliver()) {
    return "silent";
  }
  if (
    browserNotificationDelivery.isConversationAttended(browserConversationKey)
  ) {
    return acknowledgeSuppressedNotification(args);
  }
  if (permission !== "granted") {
    return notificationFailureSound(
      args,
      `Notification authorization ${permission}`,
    );
  }

  const conversationId = extractConversationId(args.deepLinkMetadata);
  const tapPayload = {
    conversationId,
    sourceEventName: args.sourceEventName,
    deliveryId: args.deliveryId,
    ...tapPresentationPayload,
    ...(args.requiresScopedIdentity
      ? { identity: args.rawIdentity as NotificationIdentity }
      : {}),
  } satisfies NotificationTapPayload;

  let success = true;
  let errorMessage: string | undefined;
  let nativeSoundOwned = false;
  let webSoundOwned = true;

  if (isNativePlatform()) {
    // Foreground native pushes use a local banner. Hidden pushes use the OS
    // banner when this platform accepted the remote delivery, so the SSE path
    // skips its local copy in that case. The legacy APNs-only flag remains the
    // iOS fallback when an older assistant omits the cloud list.
    //
    // Residual limitation: platform acceptance is an account-level outcome,
    // so on a multi-device account a token pruned mid-session can suppress
    // this banner while only another device received the push.
    const remotePushAccepted = args.remotePushPlatforms
      ? args.remotePushPlatforms.includes(isNativeAndroid() ? "android" : "ios")
      : !isNativeAndroid() && args.remotePushDispatched === true;
    if (
      remotePushAccepted &&
      args.assistantId !== undefined &&
      hasSessionConfirmedRemotePushRegistration(args.assistantId) &&
      visibilityAtIntent === "hidden"
    ) {
      if (args.deliveryId) {
        await sendNotificationIntentAck(
          args.assistantId,
          args.deliveryId,
          true,
        );
      }
      return isNativeAndroid() ? "native-owned" : "web-sound";
    }

    const fallbackRequestKey = `${args.sourceEventName}:${args.title}:${args.body}`;
    const key = notificationDeliveryKey(
      args.correlationId,
      args.deliveryId,
      fallbackRequestKey,
    );
    if (key.status !== "valid") {
      if (args.assistantId && args.deliveryId) {
        await sendNotificationIntentAck(
          args.assistantId,
          args.deliveryId,
          false,
          "Invalid notification delivery key",
        );
      }
      return "silent";
    }
    const correlation = notificationIdentifier(args.correlationId);
    const delivery = notificationIdentifier(args.deliveryId);
    const correlationId =
      correlation.status === "valid" ? correlation.value : undefined;
    const normalizedDeliveryId =
      delivery.status === "valid" ? delivery.value : undefined;
    const seed = key.value;
    const requestKey = key.value;
    const notification: LocalNotificationSchema = {
      id: toNotificationId(seed),
      title: args.title,
      body: args.body,
      extra: tapPayload,
      ...(conversationId
        ? { actionTypeId: NOTIFICATION_INTENT_ACTION_TYPE_ID }
        : {}),
      ...(isNativeAndroid() ? { channelId: ANDROID_ALERTS_CHANNEL_ID } : {}),
    };
    try {
      const legacyCorrelationId = correlationId ?? normalizedDeliveryId;
      const useIOSNativeOwner = isNativeIOS();
      if (isNativeAndroid()) {
        const nativeResult = await postAndroidSenderNotification({
          correlationId,
          deliveryId: normalizedDeliveryId,
          requestKey,
          id: notification.id,
          title: notification.title,
          body: notification.body,
          extra: tapPayload,
          ...(notification.actionTypeId
            ? { actionTypeId: notification.actionTypeId }
            : {}),
          channelId: notification.channelId,
          ...(notification.actionTypeId
            ? { category: notification.actionTypeId }
            : {}),
          conversationId,
          deepLinkMetadata: args.deepLinkMetadata,
          presentation: senderResolution?.presentation ?? "app",
          ...(senderResolution ? { identity: senderResolution.identity } : {}),
          ...(senderResolution?.presentation === "assistant"
            ? {
                name: senderResolution.name,
                nameProvenance: senderResolution.nameProvenance,
                ...(senderResolution.suppressGroupTitle
                  ? { suppressGroupTitle: true }
                  : {}),
                ...(senderResolution.sender
                  ? { sender: senderResolution.sender }
                  : {}),
              }
            : {}),
        });
        if (allowsLegacyAndroidNotificationFallback(nativeResult)) {
          await ensureConversationActionType();
          await scheduleLegacyNativeNotification(
            legacyCorrelationId,
            notification,
          );
          nativeSoundOwned = true;
        } else {
          if (
            nativeResult.status !== "posted" &&
            nativeResult.status !== "duplicate"
          ) {
            success = false;
            errorMessage = nativeDeliveryFailure(nativeResult);
          }
          if (args.assistantId && args.deliveryId) {
            await sendNotificationIntentAck(
              args.assistantId,
              args.deliveryId,
              success,
              errorMessage,
            );
          }
          return "native-owned";
        }
      } else {
        await ensureConversationActionType();
      }
      if (useIOSNativeOwner) {
        const nativeResult = await postSenderNotification({
          correlationId,
          deliveryId: normalizedDeliveryId,
          requestKey,
          id: notification.id,
          title: notification.title,
          body: notification.body,
          extra: tapPayload,
          ...(notification.actionTypeId
            ? { actionTypeId: notification.actionTypeId }
            : {}),
          presentation: senderResolution?.presentation ?? "app",
          ...(senderResolution ? { identity: senderResolution.identity } : {}),
          ...(senderResolution?.presentation === "assistant"
            ? {
                name: senderResolution.name,
                nameProvenance: senderResolution.nameProvenance,
                ...(senderResolution.suppressGroupTitle
                  ? { suppressGroupTitle: true }
                  : {}),
                ...(senderResolution.sender
                  ? { sender: senderResolution.sender }
                  : {}),
              }
            : {}),
        });
        if (allowsLegacyNotificationFallback(nativeResult)) {
          await scheduleLegacyNativeNotification(
            legacyCorrelationId,
            notification,
          );
        } else if (
          nativeResult.status !== "posted" &&
          nativeResult.status !== "duplicate"
        ) {
          success = false;
          errorMessage = nativeDeliveryFailure(nativeResult);
        }
      } else if (!isNativeAndroid()) {
        await scheduleLegacyNativeNotification(
          legacyCorrelationId,
          notification,
        );
      }
    } catch (err) {
      // Never block the SSE loop on notification failures, but record the
      // outcome so the daemon's delivery audit trail reflects reality.
      success = false;
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  } else {
    const { tag, receiptKey } = browserNotificationDeliveryKey(args);
    const options: NotificationOptions = {
      body: args.body,
      tag,
      data: tapPayload,
    };
    const icon = browserNotificationIcon(senderResolution);
    try {
      const result = await browserNotificationDelivery.post(
        receiptKey,
        () => {
          let n: Notification;
          if (icon) {
            try {
              n = new Notification(args.title, { ...options, icon });
            } catch {
              n = new Notification(args.title, options);
            }
          } else {
            n = new Notification(args.title, options);
          }
          n.onclick = () => {
            window.focus();
            dispatchNotificationTap(tapPayload);
            n.close();
          };
        },
        args.canDeliver,
        browserConversationKey,
      );
      if (result !== "posted") {
        if (result === "suppressed") {
          return acknowledgeSuppressedNotification(args);
        }
        // Only the posting tab owns the receipt and sound. A cancelled
        // session must not send an acknowledgement using another account.
        return "silent";
      }
    } catch (err) {
      return notificationFailureSound(
        args,
        err instanceof Error ? err.message : String(err),
      );
    }
    const sound = await browserNotificationDelivery.claimSound(
      receiptKey,
      args.canDeliver,
      browserConversationKey,
    );
    if (sound === "cancelled" || (args.canDeliver && !args.canDeliver())) {
      return "silent";
    }
    webSoundOwned = sound === "claimed";
  }

  if (args.assistantId && args.deliveryId) {
    await sendNotificationIntentAck(
      args.assistantId,
      args.deliveryId,
      success,
      errorMessage,
    );
  }
  if (browserHost && args.canDeliver && !args.canDeliver()) {
    return "silent";
  }
  if (nativeSoundOwned) {
    return "native-owned";
  }
  return webSoundOwned ? "web-sound" : "silent";
}

export interface ForegroundRemotePushContext {
  shouldSuppressConversation?: (conversationId: string) => boolean;
}

export function postForegroundRemotePush(
  notification: PushNotificationSchema,
  context: ForegroundRemotePushContext = {},
): void {
  if (!isNativeAndroid()) {
    return;
  }
  const data =
    typeof notification.data === "object" && notification.data !== null
      ? (notification.data as Record<string, unknown>)
      : {};
  // Trimmed, and blank read as absent, because the Android shell trims every
  // field it hashes into a notification id (PushDataMessage.trimmed): padded
  // copy that seeded two different ids would show the same delivery twice.
  const text = (value: unknown): string | undefined => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    return trimmed === "" ? undefined : trimmed;
  };
  const dataDeliveryId =
    typeof data.delivery_id === "string" ? data.delivery_id : undefined;
  const dataDeliveryIdentifier = notificationIdentifier(dataDeliveryId);
  const messageIdentifier = notificationIdentifier(
    typeof notification.id === "string" ? notification.id : undefined,
  );
  const messageDeliveryKey =
    messageIdentifier.status === "absent"
      ? undefined
      : `fcm-message:${messageIdentifier.value}`;
  const deliveryId =
    dataDeliveryIdentifier.status === "absent"
      ? messageDeliveryKey
      : dataDeliveryIdentifier.value;
  const sourceEventName = text(data.source_event_name) ?? "remote_push";
  const conversationId = extractPushConversationId(data);
  if (
    shouldSuppressFocusedNotificationDelivery(
      deliveryId,
      undefined,
      conversationId !== undefined &&
        context.shouldSuppressConversation?.(conversationId) === true,
    )
  ) {
    return;
  }
  const scopedTap = extractScopedPushTapPayload(data);
  const requiresScopedIdentity =
    Object.prototype.hasOwnProperty.call(data, "identity") &&
    scopedTap === null;
  const deepLinkValue = data.deep_link;
  let deepLinkMetadata: Record<string, unknown> | undefined;
  if (typeof deepLinkValue === "object" && deepLinkValue !== null) {
    deepLinkMetadata = deepLinkValue as Record<string, unknown>;
  } else if (typeof deepLinkValue === "string") {
    try {
      const parsed = JSON.parse(deepLinkValue) as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        deepLinkMetadata = parsed as Record<string, unknown>;
      }
    } catch {
      deepLinkMetadata = undefined;
    }
  }

  const resolvedDeepLinkMetadata = deepLinkMetadata
    ? conversationId &&
      extractConversationId(deepLinkMetadata) !== conversationId
      ? { ...deepLinkMetadata, conversationId }
      : deepLinkMetadata
    : conversationId
      ? { conversationId }
      : undefined;

  void postLocalNotification({
    // A data-only push carries no notification block, so the copy the OS
    // would have rendered lives in `data`.
    title: text(notification.title) ?? text(data.title) ?? "Cadet",
    body: text(notification.body) ?? text(data.body) ?? "",
    sourceEventName,
    assistantName: text(data.sender_name),
    deliveryId,
    correlationId: deliveryId,
    deepLinkMetadata: resolvedDeepLinkMetadata,
    identity: scopedTap?.identity,
    requiresScopedIdentity,
    rawIdentity: requiresScopedIdentity
      ? INVALID_NOTIFICATION_IDENTITY_SENTINEL
      : undefined,
  });
}

export function __resetNotificationsStateForTests(): void {
  browserNotificationDelivery.resetForTests();
  cachedPermission = null;
  pendingPermissionRequest = null;
  browserPermissionRequest = null;
  tapListenersRegistered = false;
  conversationActionTypeRegistered = false;
  conversationActionTypePromise = null;
  __resetNotificationTapsForTests();
  recentNativeDeliveryIds.clear();
  nativeDeliveryPromises.clear();
  focusedNotificationDeliveryKeys.clear();
}
