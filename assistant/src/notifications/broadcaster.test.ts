import { afterEach } from "bun:test";
afterEach(() => {
  getSqlite().exec("DROP TRIGGER IF EXISTS temp.reject_post");
});
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { useGuardianDeliveryRequests } from "../__tests__/helpers/guardian-delivery-requests.js";
import { saveRawConfig } from "../config/loader.js";
import type { ConversationCreatedInfo } from "./broadcaster.js";
import type { PairingOptions, PairingResult } from "./conversation-pairing.js";
import type { NotificationDeliveryRow } from "./deliveries-store.js";
import type { NotificationSignal } from "./signal.js";
import type {
  ChannelAdapter,
  ChannelDeliveryObserver,
  ChannelDeliveryPayload,
  ChannelDestination,
  DeliveryResult,
  DestinationBindingContext,
  NotificationChannel,
  NotificationDecision,
} from "./types.js";

/**
 * Verifies the NotificationBroadcaster's fail-closed copy-resolution
 * invariant: when neither `decision.renderedCopy[channel]` nor
 * `composeFallbackCopy(...)[channel]` produces usable copy, the channel
 * must be dropped rather than delivered with a synthesized body.
 */

// ── Module mocks ────────────────────────────────────────────────────────
//
// `mock.module` is hoisted, so these intercepts apply before the module
// under test resolves its imports. State is reset in `beforeEach`.

const { composeFallbackCopy } = await import("./copy-composer.js");
let composeFallbackReturn: Record<string, unknown> | null = {};

mock.module("./copy-composer.js", () => ({
  composeFallbackCopy: (
    signal: NotificationSignal,
    channels: NotificationChannel[],
  ) => composeFallbackReturn ?? composeFallbackCopy(signal, channels),
}));

let onGuardianRead: () => Promise<void> = async () => {};

useGuardianDeliveryRequests(async () => {
  await onGuardianRead();
  return null;
});

let createPairing = false;
let nextPairingResult: PairingResult | null = null;

function defaultPairing(): PairingResult {
  return {
    conversationId: null,
    messageId: null,
    strategy: "start_new_conversation",
    createdNewConversation: false,
    conversationFallbackUsed: false,
  };
}

let pairingByChannel: Record<string, PairingResult> = {};
let pairingErrorByChannel: Record<string, Error> = {};
let pairedChannels: string[] = [];
let pairingInputs: Array<{
  channel: string;
  signal: NotificationSignal;
  options?: PairingOptions;
}> = [];
let onPairing: (channel: string) => Promise<void> = async () => {};

mock.module("./conversation-pairing.js", () => ({
  pairDeliveryWithConversation: async (
    signal: NotificationSignal,
    channel: string,
    _copy: unknown,
    options?: PairingOptions,
  ) => {
    pairingInputs.push({ channel, signal, options });
    pairedChannels.push(channel);
    await onPairing(channel);
    const error = pairingErrorByChannel[channel];
    if (error) {
      throw error;
    }
    if (pairingByChannel[channel]) {
      return pairingByChannel[channel];
    }
    if (nextPairingResult) {
      const result = nextPairingResult;
      nextPairingResult = null;
      return result;
    }
    if (createPairing) {
      return {
        ...defaultPairing(),
        conversationId: "mock-conv-" + pairedChannels.length,
        messageId: "mock-msg-" + pairedChannels.length,
        createdNewConversation: true,
      };
    }
    return defaultPairing();
  },
}));

// Status writes are inert by default; tests that need a failing store swap
// the implementation in, and tests that need the patch read it.
let updateDeliveryStatusImpl: (
  status: string,
  patch?: { messageId?: string; canonicalMessageId?: string },
) => void = () => {};
let deliveryStatuses: string[] = [];
let existingDeliveries: Partial<
  Record<NotificationChannel, Partial<NotificationDeliveryRow>>
> = {};

mock.module("./deliveries-store.js", () => ({
  createDelivery: () => {},
  updateDeliveryStatus: (
    _deliveryId: string,
    status: string,
    _error?: unknown,
    patch?: { messageId?: string; canonicalMessageId?: string },
  ) => {
    deliveryStatuses.push(status);
    updateDeliveryStatusImpl(status, patch);
  },
  findDeliveryByDecisionAndChannel: (
    _id: string,
    channel: NotificationChannel,
  ) => existingDeliveries[channel],
}));

import { eq } from "drizzle-orm";

import { seedHistory } from "../__tests__/helpers/conversation-history.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import { getDb, getSqlite } from "../persistence/db-connection.js";
import {
  channelOutboundPosts,
  messages,
} from "../persistence/schema/conversations.js";
useWorkspaceDatabase();
function posts() {
  return getDb().select().from(channelOutboundPosts).all();
}
// Mock conversation-crud so deep-link fallback tests can control which
// conversation ids resolve to real rows.
let knownConversations: Set<string> = new Set();
let persistedThreads = new Map<
  string,
  {
    source: string;
    conversationType: string;
    archivedAt: number | null;
  }
>();
let threadPlacement: { isPinned: boolean; groupId: string | null } = {
  isPinned: false,
  groupId: null,
};
const realConversationCrud =
  await import("../persistence/conversation-crud.js");
mock.module("../persistence/conversation-crud.js", () => ({
  ...realConversationCrud,
  getConversation: (id: string) =>
    persistedThreads.get(id) ??
    (knownConversations.has(id) ? { id } : undefined),
  getDisplayMetaForConversations: (ids: string[]) =>
    new Map(ids.map((id) => [id, threadPlacement])),
}));

// Mock destination-resolver so platform channel tests get a destination
// without needing guardian-delivery data. A channel listed in
// `destinationBindingContexts` gets that binding context, as a resolved
// external chat would.
let destinationBindingContexts: Record<string, DestinationBindingContext> = {};
let destinationGuardianPrincipalId: string | undefined;
mock.module("./destination-resolver.js", () => ({
  resolveDestinations: (channels: readonly string[], _guardians: unknown) => {
    const map = new Map();
    for (const ch of channels) {
      const bindingContext = destinationBindingContexts[ch];
      map.set(ch, {
        channel: ch,
        endpoint: bindingContext?.externalChatId ?? ch,
        metadata: { guardianPrincipalId: destinationGuardianPrincipalId },
        ...(bindingContext ? { bindingContext } : {}),
      });
    }
    return map;
  },
}));

const { NotificationBroadcaster } = await import("./broadcaster.js");

// ── Test fixtures ───────────────────────────────────────────────────────

function makeSignal(
  overrides: Partial<NotificationSignal> = {},
): NotificationSignal {
  return {
    signalId: "sig-test-1",
    createdAt: 1700000000000,
    sourceChannel: "scheduler",
    sourceContextId: "ctx-1",
    sourceEventName: "assistant.share",
    contextPayload: {},
    attentionHints: {
      requiresAction: false,
      urgency: "medium",
      isAsyncBackground: false,
      visibleInSourceNow: false,
    },
    ...overrides,
  };
}

function makeDecision(
  overrides: Partial<NotificationDecision> = {},
): NotificationDecision {
  return {
    shouldNotify: true,
    selectedChannels: ["cadet"],
    reasoningSummary: "test",
    renderedCopy: {},
    dedupeKey: "dk-1",
    confidence: 1,
    fallbackUsed: false,
    persistedDecisionId: "dec-1",
    ...overrides,
  };
}

interface CapturedSend {
  payload: ChannelDeliveryPayload;
  destination: ChannelDestination;
}

function makeCapturingAdapter(
  channel: NotificationChannel,
  result: DeliveryResult = { success: true },
): {
  adapter: ChannelAdapter;
  sends: CapturedSend[];
} {
  const sends: CapturedSend[] = [];
  const adapter: ChannelAdapter = {
    channel,
    async send(
      payload: ChannelDeliveryPayload,
      destination: ChannelDestination,
    ): Promise<DeliveryResult> {
      sends.push({ payload, destination });
      return result;
    },
  };
  return { adapter, sends };
}

beforeEach(() => {
  saveRawConfig({});
  composeFallbackReturn = {};
  knownConversations = new Set();
  pairingByChannel = {};
  pairingErrorByChannel = {};
  pairedChannels = [];
  createPairing = false;
  nextPairingResult = null;
  pairingInputs = [];
  persistedThreads = new Map();
  threadPlacement = { isPinned: false, groupId: null };
  existingDeliveries = {};
  onPairing = async () => {};
  onGuardianRead = async () => {};
  deliveryStatuses = [];
  updateDeliveryStatusImpl = () => {};
  destinationBindingContexts = {};
  destinationGuardianPrincipalId = undefined;
  getDb().delete(channelOutboundPosts).run();
  seedHistory("conv-home", []);
});

// ── Tests ───────────────────────────────────────────────────────────────

describe("NotificationBroadcaster chat reply preference", () => {
  const copy = { title: "Answer ready", body: "The result is ready." };
  const reply = () => makeSignal({ sourceEventName: "chat.assistant_reply" });
  const decision = () =>
    makeDecision({
      selectedChannels: ["cadet", "platform"],
      renderedCopy: { cadet: copy, platform: copy, slack: copy },
    });

  beforeEach(() => {
    destinationGuardianPrincipalId = "principal-1";
    pairingByChannel.cadet = {
      ...defaultPairing(),
      conversationId: "conv-1",
      messageId: "msg-1",
      createdNewConversation: true,
    };
  });

  test("keeps pairing and external delivery while suppressing local and native alerts", async () => {
    saveRawConfig({ notifications: { newMessageEnabled: false } });
    const local = makeCapturingAdapter("cadet");
    const mobile = makeCapturingAdapter("platform", {
      success: true,
      remotePushAccepted: true,
    });
    const slack = makeCapturingAdapter("slack");
    const broadcaster = new NotificationBroadcaster([
      local.adapter,
      mobile.adapter,
      slack.adapter,
    ]);
    const paired = mock(() => {});
    broadcaster.setOnConversationCreated(paired);
    const results = await broadcaster.broadcastDecision(reply(), {
      ...decision(),
      selectedChannels: ["cadet", "platform", "slack"],
    });

    expect(local.sends[0]?.payload).toMatchObject({
      silent: true,
      remotePushDispatched: false,
      deepLinkTarget: { conversationId: "conv-1", messageId: "msg-1" },
    });
    expect(paired).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "conv-1", silent: true }),
    );
    expect(mobile.sends).toHaveLength(0);
    expect(slack.sends).toHaveLength(1);
    expect(results).toEqual([
      expect.objectContaining({ channel: "platform", status: "skipped" }),
      expect.objectContaining({
        channel: "cadet",
        status: "sent",
        messageId: "msg-1",
      }),
      expect.objectContaining({ channel: "slack", status: "sent" }),
    ]);
    expect(deliveryStatuses).toEqual(["skipped", "sent", "sent"]);
  });

  test.each([
    "schedule.result",
    "schedule.notify",
    "activity.complete",
    "guardian.question",
    "ingress.access_request",
    "chat.assistant_reply.extra",
  ])("does not suppress %s", async (sourceEventName) => {
    saveRawConfig({ notifications: { newMessageEnabled: false } });
    const local = makeCapturingAdapter("cadet");
    const mobile = makeCapturingAdapter("platform");
    await new NotificationBroadcaster([
      local.adapter,
      mobile.adapter,
    ]).broadcastDecision(
      makeSignal({
        sourceEventName,
        attentionHints: { ...reply().attentionHints, urgency: "critical" },
        contextPayload: {
          completion: {
            workId: "task-1",
            conversationId: "conv-1",
            recipientPrincipalId: "principal-1",
            owner: "parent_continuation",
          },
        },
      }),
      decision(),
    );
    expect(local.sends[0]?.payload.silent).toBe(false);
    expect(mobile.sends).toHaveLength(1);
  });

  test("rechecks the preference after pairing and an awaited creation callback", async () => {
    const local = makeCapturingAdapter("cadet");
    const mobile = makeCapturingAdapter("platform");
    const broadcaster = new NotificationBroadcaster([
      local.adapter,
      mobile.adapter,
    ]);
    const created = mock(() => {});
    broadcaster.setOnConversationCreated(created);
    await broadcaster.broadcastDecision(reply(), decision(), {
      onConversationCreated: async () => {
        saveRawConfig({ notifications: { newMessageEnabled: false } });
      },
    });

    expect(created).toHaveBeenCalledWith(
      expect.objectContaining({ silent: true }),
    );
    expect(local.sends[0]?.payload.silent).toBe(true);
    expect(mobile.sends).toHaveLength(0);
  });

  test.each(["guardians", "cadet", "platform"])(
    "delivers a reply re-enabled during %s preparation",
    async (stage) => {
      saveRawConfig({ notifications: { newMessageEnabled: false } });
      const enable = async () => {
        await Promise.resolve();
        saveRawConfig({ notifications: { newMessageEnabled: true } });
      };
      onGuardianRead = async () => {
        if (stage === "guardians") {
          await enable();
        }
      };
      onPairing = async (channel) => {
        if (channel === stage) {
          await enable();
        }
      };
      const local = makeCapturingAdapter("cadet");
      const mobile = makeCapturingAdapter("platform", {
        success: true,
        remotePushAccepted: true,
        remotePushPlatforms: ["ios"],
      });
      const results = await new NotificationBroadcaster([
        local.adapter,
        mobile.adapter,
      ]).broadcastDecision(reply(), decision());

      expect(mobile.sends).toHaveLength(1);
      expect(local.sends[0]?.payload).toMatchObject({
        silent: false,
        remotePushDispatched: true,
        remotePushPlatforms: ["ios"],
      });
      expect(results[0]).toMatchObject({
        channel: "platform",
        status: "sent",
      });
      expect(deliveryStatuses).toEqual(["sent", "sent"]);
    },
  );

  test("rechecks after platform pairing and silently flushes the deferred local intent", async () => {
    onPairing = async (channel) => {
      if (channel === "platform") {
        saveRawConfig({ notifications: { newMessageEnabled: false } });
      }
    };
    const local = makeCapturingAdapter("cadet");
    const mobile = makeCapturingAdapter("platform");
    const results = await new NotificationBroadcaster([
      local.adapter,
      mobile.adapter,
    ]).broadcastDecision(reply(), decision());

    expect(mobile.sends).toHaveLength(0);
    expect(local.sends[0]?.payload).toMatchObject({
      silent: true,
      remotePushDispatched: false,
    });
    expect(results[0]).toMatchObject({
      channel: "platform",
      status: "skipped",
    });
  });

  test("keeps an accepted push truthful while silencing a deferred local intent", async () => {
    const local = makeCapturingAdapter("cadet");
    const mobile: ChannelAdapter = {
      channel: "platform",
      async send() {
        saveRawConfig({ notifications: { newMessageEnabled: false } });
        return {
          success: true,
          remotePushAccepted: true,
          remotePushPlatforms: ["ios"],
        };
      },
    };
    await new NotificationBroadcaster([
      local.adapter,
      mobile,
    ]).broadcastDecision(reply(), decision());
    expect(local.sends[0]?.payload).toMatchObject({
      silent: true,
      remotePushDispatched: true,
      remotePushPlatforms: ["ios"],
    });
  });

  test("records an adapter suppression as skipped without claiming a push", async () => {
    const local = makeCapturingAdapter("cadet");
    const mobile = makeCapturingAdapter("platform", {
      success: false,
      skipped: true,
      error: "Chat reply notifications are disabled",
      remotePushAccepted: false,
    });
    const results = await new NotificationBroadcaster([
      local.adapter,
      mobile.adapter,
    ]).broadcastDecision(reply(), decision());
    expect(results[0]).toMatchObject({
      channel: "platform",
      status: "skipped",
    });
    expect(deliveryStatuses).toEqual(["skipped", "sent"]);
    expect(local.sends[0]?.payload.remotePushDispatched).toBe(false);
  });

  test("reads re-enabled settings for a delayed decision", async () => {
    saveRawConfig({ notifications: { newMessageEnabled: false } });
    const selected = decision();
    saveRawConfig({ notifications: { newMessageEnabled: true } });
    const local = makeCapturingAdapter("cadet");
    const mobile = makeCapturingAdapter("platform");
    await new NotificationBroadcaster([
      local.adapter,
      mobile.adapter,
    ]).broadcastDecision(reply(), selected);
    expect(local.sends[0]?.payload.silent).toBe(false);
    expect(mobile.sends).toHaveLength(1);
  });
});

describe("NotificationBroadcaster completion delivery", () => {
  test.each([
    undefined,
    null,
    {},
    { recipientPrincipalId: "principal-1" },
    {
      workId: "task-1",
      conversationId: "conv-private",
      recipientPrincipalId: "principal-1",
      owner: "unknown",
    },
  ])(
    "rejects malformed ownership %j before any pairing or transport send",
    async (completion) => {
      destinationGuardianPrincipalId = "principal-1";
      const channels = [
        "cadet",
        "platform",
        "slack",
        "telegram",
        "discord",
      ] as const;
      const transports = channels.map((channel) =>
        makeCapturingAdapter(channel),
      );
      const broadcaster = new NotificationBroadcaster(
        transports.map(({ adapter }) => adapter),
      );
      const renderedCopy = Object.fromEntries(
        channels.map((channel) => [
          channel,
          { title: "Private result", body: "Sensitive result preview." },
        ]),
      );
      const result = await broadcaster.broadcastDecision(
        makeSignal({
          sourceEventName: "activity.complete",
          sourceContextId: "conv-private",
          requiresConversation: true,
          contextPayload: { completion, body: "Sensitive result preview." },
          attentionHints: {
            requiresAction: false,
            urgency: "high",
            isAsyncBackground: true,
            visibleInSourceNow: false,
          },
        }),
        makeDecision({ selectedChannels: [...channels], renderedCopy }),
      );

      expect(result).toEqual(
        channels.map((channel) =>
          expect.objectContaining({
            channel,
            status: "failed",
            errorMessage: "completion recipient unavailable",
          }),
        ),
      );
      expect(pairedChannels).toEqual([]);
      expect(posts()).toEqual([]);
      for (const { sends } of transports) {
        expect(sends).toEqual([]);
      }
    },
  );

  test.each(["cadet", "platform"] as const)(
    "%s links a typed completion to its persisted result conversation",
    async (channel) => {
      destinationGuardianPrincipalId = "principal-1";
      knownConversations.add("conv-result");
      knownConversations.add("conv-source");
      const { adapter, sends } = makeCapturingAdapter(channel);
      const broadcaster = new NotificationBroadcaster([adapter]);
      const result = await broadcaster.broadcastDecision(
        makeSignal({
          sourceContextId: "conv-source",
          sourceEventName: "activity.complete",
          contextPayload: {
            completion: {
              workId: "task-1",
              conversationId: "conv-result",
              recipientPrincipalId: "principal-1",
              owner: "parent_continuation",
            },
          },
        }),
        makeDecision({
          selectedChannels: [channel],
          renderedCopy: {
            [channel]: { title: "Result ready", body: "The report is ready." },
          },
        }),
      );

      expect(result[0]?.status).toBe("sent");
      expect(sends[0]?.payload.deepLinkTarget?.conversationId).toBe(
        "conv-result",
      );
    },
  );

  test.each([undefined, "other-principal", "principal-1"])(
    "owned completion cannot reach an external destination with principal %s",
    async (guardianPrincipalId) => {
      destinationGuardianPrincipalId = guardianPrincipalId;
      const channels = ["slack", "telegram", "discord"] as const;
      const transports = channels.map((channel) =>
        makeCapturingAdapter(channel),
      );
      const broadcaster = new NotificationBroadcaster(
        transports.map(({ adapter }) => adapter),
      );
      const result = await broadcaster.broadcastDecision(
        makeSignal({
          sourceEventName: "activity.complete",
          contextPayload: {
            completion: {
              workId: "task-1",
              conversationId: "conv-private",
              recipientPrincipalId: "principal-1",
              owner: "parent_continuation",
            },
            channelAllowlist: [...channels],
          },
        }),
        makeDecision({
          selectedChannels: [...channels],
          renderedCopy: Object.fromEntries(
            channels.map((channel) => [
              channel,
              { title: "Private result", body: "Sensitive result preview." },
            ]),
          ),
        }),
      );

      expect(result).toEqual(
        channels.map((channel) =>
          expect.objectContaining({
            channel,
            status: "failed",
            errorMessage: "completion recipient unavailable",
          }),
        ),
      );
      expect(pairedChannels).toEqual([]);
      expect(posts()).toEqual([]);
      for (const { sends } of transports) {
        expect(sends).toEqual([]);
      }
    },
  );

  test.each([undefined, "other-principal"])(
    "rejects a typed completion before either channel is paired or sent with recipient %s",
    async (guardianPrincipalId) => {
      destinationGuardianPrincipalId = guardianPrincipalId;
      pairingErrorByChannel.cadet = new Error("must not pair locally");
      pairingErrorByChannel.platform = new Error("must not pair for push");
      const local = makeCapturingAdapter("cadet");
      const mobile = makeCapturingAdapter("platform");
      const broadcaster = new NotificationBroadcaster([
        local.adapter,
        mobile.adapter,
      ]);
      const result = await broadcaster.broadcastDecision(
        makeSignal({
          sourceEventName: "activity.complete",
          contextPayload: {
            completion: {
              workId: "task-1",
              conversationId: "conv-1",
              recipientPrincipalId: "principal-1",
              owner: "parent_continuation",
            },
          },
        }),
        makeDecision({
          selectedChannels: ["cadet", "platform"],
          renderedCopy: {
            cadet: { title: "Answer ready", body: "The result is ready." },
            platform: { title: "Answer ready", body: "The result is ready." },
          },
        }),
      );

      expect(result).toEqual([
        expect.objectContaining({
          channel: "cadet",
          status: "failed",
          errorMessage: "completion recipient unavailable",
        }),
        expect.objectContaining({
          channel: "platform",
          status: "failed",
          errorMessage: "completion recipient unavailable",
        }),
      ]);
      expect(local.sends).toEqual([]);
      expect(mobile.sends).toEqual([]);
    },
  );

  test.each(["chat.assistant_reply", "schedule.result"])(
    "%s preserves mobile delivery when local recipient resolution fails",
    async (sourceEventName) => {
      const local = makeCapturingAdapter("cadet");
      const mobile = makeCapturingAdapter("platform");
      const broadcaster = new NotificationBroadcaster([
        local.adapter,
        mobile.adapter,
      ]);
      const result = await broadcaster.broadcastDecision(
        makeSignal({ sourceEventName }),
        makeDecision({
          selectedChannels: ["cadet", "platform"],
          renderedCopy: {
            cadet: { title: "Answer ready", body: "The result is ready." },
            platform: { title: "Answer ready", body: "The result is ready." },
          },
        }),
      );

      expect(result).toEqual([
        expect.objectContaining({ channel: "cadet", status: "failed" }),
        expect.objectContaining({ channel: "platform", status: "sent" }),
      ]);
      expect(local.sends).toEqual([]);
      expect(mobile.sends).toHaveLength(1);
    },
  );

  test("requires a recipient before pairing or sending a completion locally", async () => {
    pairingErrorByChannel.cadet = new Error("must not pair");
    const { adapter, sends } = makeCapturingAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([adapter]);
    const result = await broadcaster.broadcastDecision(
      makeSignal({ sourceEventName: "chat.assistant_reply" }),
      makeDecision({
        renderedCopy: {
          cadet: { title: "Answer ready", body: "The result is ready." },
        },
      }),
    );

    expect(result[0]).toMatchObject({
      status: "failed",
      errorMessage: "completion recipient unavailable",
    });
    expect(sends).toEqual([]);
  });

  test("resolves one completion presentation for both the intent and conversation event", async () => {
    destinationGuardianPrincipalId = "principal-1";
    pairingByChannel.cadet = { ...defaultPairing(), conversationId: "conv-1" };
    const { adapter, sends } = makeCapturingAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([adapter]);
    const paired = mock(() => {});
    const result = await broadcaster.broadcastDecision(
      makeSignal({ sourceEventName: "chat.assistant_reply" }),
      makeDecision({
        renderedCopy: {
          cadet: { title: "Answer ready", body: "The result is ready." },
        },
      }),
      { onConversationCreated: paired },
    );

    expect(result[0]?.status).toBe("sent");
    expect(sends[0]?.payload).toMatchObject({
      urgency: "medium",
      silent: false,
      deepLinkTarget: { conversationId: "conv-1" },
    });
    expect(paired).toHaveBeenCalledWith(
      expect.objectContaining({
        silent: false,
        targetGuardianPrincipalId: "principal-1",
      }),
    );
  });
});

describe("NotificationBroadcaster last-resort copy resolution", () => {
  test(
    "skips channel and does not leak raw event name when both decision " +
      "copy and fallback composer return no usable copy",
    async () => {
      // Fallback composer returns nothing for the channel — the formerly
      // leaky `??` branch in broadcaster.ts would synthesize
      // `{ title: "Notification", body: signal.sourceEventName }`.
      composeFallbackReturn = {};

      const { adapter, sends } = makeCapturingAdapter("cadet");
      const broadcaster = new NotificationBroadcaster([adapter]);

      const signal = makeSignal();
      const decision = makeDecision({ renderedCopy: {} });

      const results = await broadcaster.broadcastDecision(signal, decision);

      // Adapter must NOT receive a payload at all — the channel is skipped
      // before the adapter is invoked, so the leak path cannot fire.
      expect(sends.length).toBe(0);

      expect(results.length).toBe(1);
      expect(results[0]?.status).toBe("skipped");
      expect(results[0]?.errorMessage).toContain("rendered copy");
    },
  );

  test("skips channel when fallback composer returns an entry with an empty body", async () => {
    // `composeFallbackCopy` can produce empty bodies via `buildGenericCopy`
    // when no template matches the source event. The broadcaster must
    // refuse to deliver empty-body copy rather than passing it through.
    composeFallbackReturn = {
      cadet: { title: "Notification", body: "" },
    };

    const { adapter, sends } = makeCapturingAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([adapter]);

    const signal = makeSignal();
    const decision = makeDecision({ renderedCopy: {} });

    const results = await broadcaster.broadcastDecision(signal, decision);

    expect(sends.length).toBe(0);
    expect(results.length).toBe(1);
    expect(results[0]?.status).toBe("skipped");
  });

  test("delivers normally when fallback composer returns a usable body", async () => {
    composeFallbackReturn = {
      cadet: { title: "Reminder", body: "Time to drink water" },
    };

    const { adapter, sends } = makeCapturingAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([adapter]);

    const signal = makeSignal();
    const decision = makeDecision({ renderedCopy: {} });

    const results = await broadcaster.broadcastDecision(signal, decision);

    expect(sends.length).toBe(1);
    expect(sends[0]?.payload.copy.body).toBe("Time to drink water");
    expect(results.length).toBe(1);
    expect(results[0]?.status).toBe("sent");
  });
});

describe("NotificationBroadcaster delivery status recording", () => {
  test("a successful send is recorded as sent even when its status write throws", async () => {
    // The results array is what `emitNotificationSignal` reads to decide
    // whether a retry would re-deliver. Reporting a real send as failed
    // releases the signal's dedupe claim, so the retry sends this message a
    // second time. The lost status write only costs the delivery row.
    composeFallbackReturn = {
      cadet: { title: "Reminder", body: "Time to drink water" },
    };
    updateDeliveryStatusImpl = (status: string) => {
      if (status === "sent") {
        throw new Error("deliveries store is locked");
      }
    };

    const { adapter, sends } = makeCapturingAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([adapter]);

    const results = await broadcaster.broadcastDecision(
      makeSignal(),
      makeDecision({ renderedCopy: {} }),
    );

    expect(sends.length).toBe(1);
    expect(results.length).toBe(1);
    expect(results[0]?.status).toBe("sent");
    expect(results[0]?.errorMessage).toBeUndefined();
  });
});

describe("NotificationBroadcaster records a channel delivery after acknowledgement", () => {
  const slackHome: PairingResult = {
    conversationId: "conv-home",
    messageId: null,
    strategy: "continue_existing_conversation",
    createdNewConversation: false,
    conversationFallbackUsed: false,
  };

  test("a successful Slack send is recorded with the channel's message id, and the audit names the row", async () => {
    composeFallbackReturn = {
      slack: { title: "Check-in", body: "Two items need your eyes today." },
    };
    pairingByChannel = { slack: slackHome };
    destinationBindingContexts = {
      slack: { sourceChannel: "slack", externalChatId: "D0123456789" },
    };
    const patches: Array<{
      status: string;
      patch?: { messageId?: string; canonicalMessageId?: string };
    }> = [];
    updateDeliveryStatusImpl = (status, patch) => {
      patches.push({ status, patch });
    };

    const { adapter, sends } = makeCapturingAdapter("slack", {
      success: true,
      messageId: "1756800000.000100",
    });
    const broadcaster = new NotificationBroadcaster([adapter]);

    const results = await broadcaster.broadcastDecision(
      makeSignal(),
      makeDecision({ selectedChannels: ["slack"], renderedCopy: {} }),
    );

    expect(sends.length).toBe(1);
    expect(results[0]?.status).toBe("sent");
    expect(posts()).toHaveLength(1);
    const post = posts()[0];
    expect(post).toMatchObject({
      conversationId: "conv-home",
      sourceChannel: "slack",
      externalChatId: "D0123456789",
      providerMessageId: "1756800000.000100",
    });
    expect(
      getDb()
        .select()
        .from(messages)
        .where(eq(messages.id, post.messageId))
        .get()?.content,
    ).toContain("Two items need your eyes today.");
    const sent = patches.find((p) => p.status === "sent");
    expect(sent?.patch).toEqual({
      messageId: "1756800000.000100",
      canonicalMessageId: post.messageId,
    });
  });

  test("queues the actual channel text after an urgent send is refused", async () => {
    pairingByChannel = { slack: slackHome };
    const { adapter } = makeCapturingAdapter("slack", {
      success: false,
      error: "rate limited",
      undelivered: true,
    });
    const broadcaster = new NotificationBroadcaster([adapter]);
    const signal = makeSignal();
    signal.attentionHints.urgency = "critical";
    const patches: unknown[] = [];
    updateDeliveryStatusImpl = (_, patch) => {
      patches.push(patch);
    };
    const results = await broadcaster.broadcastDecision(
      signal,
      makeDecision({
        selectedChannels: ["slack"],
        renderedCopy: {
          slack: {
            title: "Alert",
            body: "Summary",
            deliveryText: "Original alert text",
          },
        },
      }),
    );
    expect(results[0]?.errorCode).toBe("retry_later");
    expect(patches).toContainEqual({ renderedBody: "Original alert text" });
  });

  test("a failed Slack send records nothing", async () => {
    composeFallbackReturn = {
      slack: { title: "Check-in", body: "Two items need your eyes today." },
    };
    pairingByChannel = { slack: slackHome };
    destinationBindingContexts = {
      slack: { sourceChannel: "slack", externalChatId: "D0123456789" },
    };

    const { adapter } = makeCapturingAdapter("slack", {
      success: false,
      error: "channel_not_found",
    });
    const broadcaster = new NotificationBroadcaster([adapter]);

    const results = await broadcaster.broadcastDecision(
      makeSignal(),
      makeDecision({ selectedChannels: ["slack"], renderedCopy: {} }),
    );

    expect(results[0]?.status).toBe("failed");
    expect(posts()).toHaveLength(0);
  });

  test("a successful send whose row write fails still reads as sent, without a row reference", async () => {
    composeFallbackReturn = {
      slack: { title: "Check-in", body: "Two items need your eyes today." },
    };
    pairingByChannel = { slack: slackHome };
    destinationBindingContexts = {
      slack: { sourceChannel: "slack", externalChatId: "D0123456789" },
    };
    getSqlite().exec(
      "CREATE TEMP TRIGGER reject_post BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'row write failed'); END",
    );
    const patches: Array<{
      status: string;
      patch?: { messageId?: string; canonicalMessageId?: string };
    }> = [];
    updateDeliveryStatusImpl = (status, patch) => {
      patches.push({ status, patch });
    };

    const { adapter } = makeCapturingAdapter("slack", {
      success: true,
      messageId: "1756800000.000100",
    });
    const broadcaster = new NotificationBroadcaster([adapter]);

    const results = await broadcaster.broadcastDecision(
      makeSignal(),
      makeDecision({ selectedChannels: ["slack"], renderedCopy: {} }),
    );

    expect(results[0]?.status).toBe("sent");
    const sent = patches.find((p) => p.status === "sent");
    expect(sent?.patch).toEqual({ messageId: "1756800000.000100" });
  });

  test("a cadet delivery is not recorded through this path", async () => {
    composeFallbackReturn = {
      cadet: { title: "Reminder", body: "Time to drink water" },
    };

    const { adapter } = makeCapturingAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([adapter]);

    await broadcaster.broadcastDecision(
      makeSignal(),
      makeDecision({ renderedCopy: {} }),
    );

    expect(posts()).toHaveLength(0);
  });
});

describe("NotificationBroadcaster platform deep-link from contextPayload", () => {
  test("uses deepLinkConversationId from contextPayload when no pairing exists", async () => {
    composeFallbackReturn = {
      platform: { title: "Reminder", body: "Check the oven" },
    };

    knownConversations = new Set(["conv-origin-1"]);

    const { adapter, sends } = makeCapturingAdapter("platform");
    const broadcaster = new NotificationBroadcaster([adapter]);

    const signal = makeSignal({
      sourceContextId: "schedule-job-1",
      contextPayload: { deepLinkConversationId: "conv-origin-1" },
    });
    const decision = makeDecision({
      selectedChannels: ["platform"],
      renderedCopy: {},
    });

    await broadcaster.broadcastDecision(signal, decision);

    expect(sends.length).toBe(1);
    expect(sends[0]?.payload.deepLinkTarget).toEqual({
      conversationId: "conv-origin-1",
    });
  });

  test("does not use deepLinkConversationId when it does not resolve to a real conversation", async () => {
    composeFallbackReturn = {
      platform: { title: "Reminder", body: "Check the oven" },
    };

    // conv-stale is NOT in knownConversations
    knownConversations = new Set();

    const { adapter, sends } = makeCapturingAdapter("platform");
    const broadcaster = new NotificationBroadcaster([adapter]);

    const signal = makeSignal({
      sourceContextId: "schedule-job-1",
      contextPayload: { deepLinkConversationId: "conv-stale" },
    });
    const decision = makeDecision({
      selectedChannels: ["platform"],
      renderedCopy: {},
    });

    await broadcaster.broadcastDecision(signal, decision);

    expect(sends.length).toBe(1);
    expect(sends[0]?.payload.deepLinkTarget).toBeUndefined();
  });

  test("omits deepLinkConversationId when not present in contextPayload", async () => {
    composeFallbackReturn = {
      platform: { title: "Reminder", body: "Check the oven" },
    };

    const { adapter, sends } = makeCapturingAdapter("platform");
    const broadcaster = new NotificationBroadcaster([adapter]);

    const signal = makeSignal({
      sourceContextId: "schedule-job-1",
      contextPayload: {},
    });
    const decision = makeDecision({
      selectedChannels: ["platform"],
      renderedCopy: {},
    });

    await broadcaster.broadcastDecision(signal, decision);

    expect(sends.length).toBe(1);
    expect(sends[0]?.payload.deepLinkTarget).toBeUndefined();
  });
});

describe("NotificationBroadcaster remotePushDispatched flag", () => {
  const bothChannelsCopy = () => {
    composeFallbackReturn = {
      cadet: { title: "Reminder", body: "Hello" },
      platform: { title: "Reminder", body: "Hello" },
    };
  };

  const bothChannelsDecision = () =>
    makeDecision({
      selectedChannels: ["cadet", "platform"],
      renderedCopy: {},
    });

  test("cadet payload carries true when the cloud adapter reports an accepted push; platform payload omits it", async () => {
    bothChannelsCopy();

    const cadet = makeCapturingAdapter("cadet");
    const platform = makeCapturingAdapter("platform", {
      success: true,
      remotePushAccepted: true,
    });
    const broadcaster = new NotificationBroadcaster([
      cadet.adapter,
      platform.adapter,
    ]);

    await broadcaster.broadcastDecision(makeSignal(), bothChannelsDecision());

    expect(cadet.sends.length).toBe(1);
    expect(cadet.sends[0]?.payload.remotePushDispatched).toBe(true);
    expect(platform.sends.length).toBe(1);
    expect(platform.sends[0]?.payload.correlationId).toBe(
      cadet.sends[0]?.payload.correlationId,
    );
    expect(platform.sends[0]?.payload.remotePushDispatched).toBeUndefined();
  });

  test("cadet payload carries false when the cloud dispatch fails", async () => {
    bothChannelsCopy();

    const cadet = makeCapturingAdapter("cadet");
    const platform = makeCapturingAdapter("platform", {
      success: false,
      error: "HTTP 503",
    });
    const broadcaster = new NotificationBroadcaster([
      cadet.adapter,
      platform.adapter,
    ]);

    await broadcaster.broadcastDecision(makeSignal(), bothChannelsDecision());

    expect(cadet.sends.length).toBe(1);
    expect(cadet.sends[0]?.payload.remotePushDispatched).toBe(false);
  });

  test("cadet payload carries platforms accepted before a partial failure", async () => {
    bothChannelsCopy();

    const cadet = makeCapturingAdapter("cadet");
    const platform = makeCapturingAdapter("platform", {
      success: false,
      error: "FCM failed",
      remotePushPlatforms: ["ios"],
    });
    const broadcaster = new NotificationBroadcaster([
      cadet.adapter,
      platform.adapter,
    ]);

    await broadcaster.broadcastDecision(makeSignal(), bothChannelsDecision());

    expect(cadet.sends[0]?.payload.remotePushPlatforms).toEqual(["ios"]);
  });

  test("cadet payload carries false when the cloud reports no accepted push (skipped or zero tokens)", async () => {
    bothChannelsCopy();

    const cadet = makeCapturingAdapter("cadet");
    const platform = makeCapturingAdapter("platform", {
      success: true,
      remotePushAccepted: false,
    });
    const broadcaster = new NotificationBroadcaster([
      cadet.adapter,
      platform.adapter,
    ]);

    await broadcaster.broadcastDecision(makeSignal(), bothChannelsDecision());

    expect(cadet.sends.length).toBe(1);
    expect(cadet.sends[0]?.payload.remotePushDispatched).toBe(false);
  });

  test("cadet payload carries false when the cloud result omits remotePushAccepted", async () => {
    bothChannelsCopy();

    const cadet = makeCapturingAdapter("cadet");
    const platform = makeCapturingAdapter("platform", { success: true });
    const broadcaster = new NotificationBroadcaster([
      cadet.adapter,
      platform.adapter,
    ]);

    await broadcaster.broadcastDecision(makeSignal(), bothChannelsDecision());

    expect(cadet.sends.length).toBe(1);
    expect(cadet.sends[0]?.payload.remotePushDispatched).toBe(false);
  });

  test("cadet payload carries false when the cloud adapter throws", async () => {
    bothChannelsCopy();

    const cadet = makeCapturingAdapter("cadet");
    const platform: ChannelAdapter = {
      channel: "platform",
      async send(): Promise<DeliveryResult> {
        throw new Error("boom");
      },
    };
    const broadcaster = new NotificationBroadcaster([cadet.adapter, platform]);

    const results = await broadcaster.broadcastDecision(
      makeSignal(),
      bothChannelsDecision(),
    );

    expect(cadet.sends.length).toBe(1);
    expect(cadet.sends[0]?.payload.remotePushDispatched).toBe(false);
    expect(results.find((r) => r.channel === "platform")?.status).toBe(
      "failed",
    );
    expect(results.find((r) => r.channel === "cadet")?.status).toBe("sent");
  });

  test("cadet intent still flushes with false when the cloud channel's prep throws", async () => {
    bothChannelsCopy();
    pairingErrorByChannel = { platform: new Error("pairing exploded") };

    const cadet = makeCapturingAdapter("cadet");
    const platform = makeCapturingAdapter("platform", {
      success: true,
      remotePushAccepted: true,
    });
    const broadcaster = new NotificationBroadcaster([
      cadet.adapter,
      platform.adapter,
    ]);

    await expect(
      broadcaster.broadcastDecision(makeSignal(), bothChannelsDecision()),
    ).rejects.toThrow("pairing exploded");

    // The cloud adapter never ran, but the deferred cadet send must not
    // be lost -- its pending delivery row would block retries forever.
    expect(platform.sends.length).toBe(0);
    expect(cadet.sends.length).toBe(1);
    expect(cadet.sends[0]?.payload.remotePushDispatched).toBe(false);
  });

  test("deadline expiry flushes cadet with false while the cloud dispatch finishes in the background", async () => {
    bothChannelsCopy();

    let resolvePlatform: ((result: DeliveryResult) => void) | undefined;
    const platformSends: CapturedSend[] = [];
    const platform: ChannelAdapter = {
      channel: "platform",
      send(
        payload: ChannelDeliveryPayload,
        destination: ChannelDestination,
        observer?: ChannelDeliveryObserver,
      ): Promise<DeliveryResult> {
        platformSends.push({ payload, destination });
        observer?.onRemotePushPlatforms(["ios"]);
        return new Promise<DeliveryResult>((resolve) => {
          resolvePlatform = resolve;
        });
      },
    };
    const cadet = makeCapturingAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadet.adapter, platform]);

    const results = await broadcaster.broadcastDecision(
      makeSignal(),
      bothChannelsDecision(),
      { platformOutcomeDeadlineMs: 20 },
    );

    expect(platformSends.length).toBe(1);
    expect(cadet.sends.length).toBe(1);
    expect(cadet.sends[0]?.payload.remotePushDispatched).toBe(false);
    expect(cadet.sends[0]?.payload.remotePushPlatforms).toEqual(["ios"]);
    expect(results.find((r) => r.channel === "platform")?.status).toBe(
      "pending",
    );

    // The dispatch settling after the deadline must not re-send cadet.
    resolvePlatform?.({ success: true, remotePushAccepted: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cadet.sends.length).toBe(1);
    expect(cadet.sends[0]?.payload.remotePushDispatched).toBe(false);
  });

  test("platform completing before the deadline sets the real outcome on the cadet payload", async () => {
    bothChannelsCopy();

    const cadet = makeCapturingAdapter("cadet");
    const platform: ChannelAdapter = {
      channel: "platform",
      async send(): Promise<DeliveryResult> {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { success: true, remotePushAccepted: true };
      },
    };
    const broadcaster = new NotificationBroadcaster([cadet.adapter, platform]);

    const results = await broadcaster.broadcastDecision(
      makeSignal(),
      bothChannelsDecision(),
      { platformOutcomeDeadlineMs: 1_000 },
    );

    expect(cadet.sends.length).toBe(1);
    expect(cadet.sends[0]?.payload.remotePushDispatched).toBe(true);
    expect(results.find((r) => r.channel === "platform")?.status).toBe("sent");
  });

  test("dispatches the cloud adapter before the cadet intent when both are selected", async () => {
    bothChannelsCopy();

    const callOrder: string[] = [];
    const cadet: ChannelAdapter = {
      channel: "cadet",
      async send(): Promise<DeliveryResult> {
        callOrder.push("cadet");
        return { success: true };
      },
    };
    const platform: ChannelAdapter = {
      channel: "platform",
      async send(): Promise<DeliveryResult> {
        callOrder.push("platform");
        return { success: true, remotePushAccepted: true };
      },
    };
    const broadcaster = new NotificationBroadcaster([cadet, platform]);

    await broadcaster.broadcastDecision(makeSignal(), bothChannelsDecision());

    expect(callOrder).toEqual(["platform", "cadet"]);
  });

  test("platform deep link still carries the cadet pairing when the cadet send is deferred", async () => {
    bothChannelsCopy();

    pairingByChannel = {
      cadet: {
        conversationId: "conv-cadet-1",
        messageId: "msg-1",
        strategy: "start_new_conversation",
        createdNewConversation: false,
        conversationFallbackUsed: false,
      },
    };

    const cadet = makeCapturingAdapter("cadet");
    const platform = makeCapturingAdapter("platform", {
      success: true,
      remotePushAccepted: true,
    });
    const broadcaster = new NotificationBroadcaster([
      cadet.adapter,
      platform.adapter,
    ]);

    await broadcaster.broadcastDecision(makeSignal(), bothChannelsDecision());

    expect(platform.sends.length).toBe(1);
    expect(platform.sends[0]?.payload.deepLinkTarget).toEqual({
      conversationId: "conv-cadet-1",
      messageId: "msg-1",
    });
  });
});

describe("NotificationBroadcaster forced-platform copy reuse", () => {
  test("platform payload reuses the cadet rendered copy instead of template fallback", async () => {
    // A urgency-forced platform channel has no rendered copy of its own; the
    // template fallback must lose to the cadet channel's rendered copy.
    composeFallbackReturn = {
      platform: { title: "Template title", body: "Template body" },
    };

    const cadet = makeCapturingAdapter("cadet");
    const platform = makeCapturingAdapter("platform", {
      success: true,
      remotePushAccepted: true,
    });
    const broadcaster = new NotificationBroadcaster([
      cadet.adapter,
      platform.adapter,
    ]);

    await broadcaster.broadcastDecision(
      makeSignal(),
      makeDecision({
        selectedChannels: ["cadet", "platform"],
        renderedCopy: {
          cadet: { title: "Rendered title", body: "Rendered body" },
        },
      }),
    );

    expect(platform.sends.length).toBe(1);
    expect(platform.sends[0]?.payload.copy.title).toBe("Rendered title");
    expect(platform.sends[0]?.payload.copy.body).toBe("Rendered body");
  });
});

// The card context is built once per broadcast (adapters render only); an
// answer-mode pending_question with structured options renders them as
// tappable card actions in the answer-token scheme the reply router
// recognizes.
describe("NotificationBroadcaster question option actions", () => {
  function questionSignal(payload: Record<string, unknown>) {
    return makeSignal({
      sourceEventName: "guardian.question",
      contextPayload: payload,
    });
  }

  const decisionForPlatform = () =>
    makeDecision({
      selectedChannels: ["platform"],
      renderedCopy: { platform: { title: "Question", body: "Which fruit?" } },
    });

  test("renders pending_question options as answer-token actions plus Skip", async () => {
    const { adapter, sends } = makeCapturingAdapter("platform");
    const broadcaster = new NotificationBroadcaster([adapter]);

    await broadcaster.broadcastDecision(
      questionSignal({
        requestKind: "pending_question",
        requestId: "req-q1",
        requestCode: "abc123",
        questionText: "Which fruit?",
        options: [
          { id: "apple", label: "Apple" },
          { id: "banana", label: "Banana" },
        ],
      }),
      decisionForPlatform(),
    );

    expect(sends.length).toBe(1);
    const approval = sends[0]?.payload.approvalContext;
    expect(approval?.requestId).toBe("req-q1");
    expect(approval?.actions).toEqual([
      { id: "answer_0", label: "Apple" },
      { id: "answer_1", label: "Banana" },
      { id: "answer_skip", label: "Skip" },
    ]);
    // The plain-text fallback keeps the answer-mode request-code instruction.
    expect(approval?.plainTextFallback).toContain("ABC123");
    expect(approval?.plainTextFallback).toContain("your answer");
  });

  test("an option-less pending_question (voice) carries the typed-reply instruction and no actions", async () => {
    const { adapter, sends } = makeCapturingAdapter("platform");
    const broadcaster = new NotificationBroadcaster([adapter]);

    await broadcaster.broadcastDecision(
      questionSignal({
        requestKind: "pending_question",
        requestId: "req-v1",
        requestCode: "def456",
        questionText: "What time works?",
        callSessionId: "call-1",
        activeGuardianRequestCount: 1,
      }),
      decisionForPlatform(),
    );

    expect(sends.length).toBe(1);
    // No buttons to draw, so the transports send text and append the
    // instruction; an approve/reject pair is never attached to a question.
    const approval = sends[0]?.payload.approvalContext;
    expect(approval?.requestId).toBe("req-v1");
    expect(approval?.actions).toEqual([]);
    expect(approval?.intent).toBe("question");
    expect(approval?.plainTextFallback).toBe(
      'Reference code: DEF456. Reply "DEF456 <your answer>".',
    );
  });

  test("a coded question that fails strict parsing still carries its typed-reply instruction", async () => {
    const { adapter, sends } = makeCapturingAdapter("platform");
    const broadcaster = new NotificationBroadcaster([adapter]);

    await broadcaster.broadcastDecision(
      questionSignal({
        requestKind: "pending_question",
        requestId: "req-lenient-1",
        requestCode: "abc999",
        // A null requester id fails the strict schema (string | undefined).
        requesterExternalUserId: null,
        questionText: "What time works?",
      }),
      decisionForPlatform(),
    );

    expect(sends.length).toBe(1);
    const approval = sends[0]?.payload.approvalContext;
    expect(approval?.requestId).toBe("req-lenient-1");
    expect(approval?.actions).toEqual([]);
    expect(approval?.plainTextFallback).toBe(
      'Reference code: ABC999. Reply "ABC999 <your answer>".',
    );
  });

  test("tool_approval payloads keep the approve/reject action pair", async () => {
    const { adapter, sends } = makeCapturingAdapter("platform");
    const broadcaster = new NotificationBroadcaster([adapter]);

    await broadcaster.broadcastDecision(
      questionSignal({
        requestKind: "tool_approval",
        requestId: "req-t1",
        requestCode: "ghi789",
        questionText: "Approve tool: bash",
        toolName: "bash",
      }),
      decisionForPlatform(),
    );

    expect(sends.length).toBe(1);
    const approval = sends[0]?.payload.approvalContext;
    expect(approval?.actions?.map((a) => a.id)).toEqual([
      "approve_once",
      "reject",
    ]);
  });
});

function testSignal(
  overrides?: Partial<NotificationSignal>,
): NotificationSignal {
  return {
    signalId: "sig-broadcast-001",
    createdAt: Date.now(),
    sourceChannel: "scheduler",
    sourceContextId: "sess-001",
    sourceEventName: "test.event",
    contextPayload: {},
    attentionHints: {
      requiresAction: false,
      urgency: "medium",
      isAsyncBackground: true,
      visibleInSourceNow: false,
    },
    ...overrides,
  };
}

function testDecision(
  overrides?: Partial<NotificationDecision>,
): NotificationDecision {
  return {
    shouldNotify: true,
    selectedChannels: ["cadet"],
    reasoningSummary: "Test decision",
    renderedCopy: {
      cadet: { title: "Test Alert", body: "Something happened" },
    },
    dedupeKey: "broadcast-test-001",
    confidence: 0.9,
    fallbackUsed: false,
    ...overrides,
  };
}

class MockAdapter implements ChannelAdapter {
  readonly channel: NotificationChannel;
  sent: ChannelDeliveryPayload[] = [];
  shouldFail = false;

  constructor(channel: NotificationChannel) {
    this.channel = channel;
  }

  async send(
    payload: ChannelDeliveryPayload,
    _dest: ChannelDestination,
  ): Promise<DeliveryResult> {
    this.sent.push(payload);
    if (this.shouldFail) {
      return { success: false, error: "Mock failure" };
    }
    return { success: true };
  }
}

// -- Tests -------------------------------------------------------------------

describe("notification broadcaster", () => {
  beforeEach(() => {
    createPairing = true;
    composeFallbackReturn = null;
    for (const channel of ["telegram", "slack"] as const) {
      destinationBindingContexts[channel] = {
        sourceChannel: channel,
        externalChatId: "ext-chat-" + channel,
        externalUserId: "ext-user-" + channel,
      };
    }
  });
  test("dispatches to the cadet adapter when selected", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);

    const signal = testSignal();
    const decision = testDecision();

    const results = await broadcaster.broadcastDecision(signal, decision);

    expect(cadetAdapter.sent).toHaveLength(1);
    expect(cadetAdapter.sent[0].copy.title).toBe("Test Alert");
    expect(
      results.some((r) => r.channel === "cadet" && r.status === "sent"),
    ).toBe(true);
  });

  test("skips channels without registered adapters", async () => {
    // Register only cadet, but decision selects both
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);

    const signal = testSignal();
    const decision = testDecision({
      selectedChannels: ["cadet", "telegram"],
      renderedCopy: {
        cadet: { title: "Test", body: "Body" },
        telegram: { title: "Test", body: "Body" },
      },
    });

    const results = await broadcaster.broadcastDecision(signal, decision);

    // Cadet should succeed, telegram should be skipped (no adapter registered)
    expect(results).toHaveLength(2);
    const cadetResult = results.find((r) => r.channel === "cadet");
    const telegramResult = results.find((r) => r.channel === "telegram");
    expect(cadetResult?.status).toBe("sent");
    expect(telegramResult?.status).toBe("skipped");
  });

  test("reports failed delivery when adapter returns error", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    cadetAdapter.shouldFail = true;
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);

    const signal = testSignal();
    const decision = testDecision();

    const results = await broadcaster.broadcastDecision(signal, decision);

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe("failed");
    expect(results[0].errorMessage).toContain("Mock failure");
  });

  test("passes deepLinkTarget through to adapter payload", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);

    const signal = testSignal();
    const decision = testDecision({
      deepLinkTarget: { conversationId: "conv-123", screen: "thread" },
    });

    await broadcaster.broadcastDecision(signal, decision);

    expect(cadetAdapter.sent).toHaveLength(1);
    // The broadcaster overwrites deepLinkTarget.conversationId with the
    // paired conversation ID, so the original 'conv-123' is replaced.
    // Verify the structure is correct and that conversationId comes from
    // the pairing result, not the pre-pairing placeholder.
    const deepLink = cadetAdapter.sent[0].deepLinkTarget;
    expect(deepLink).toBeDefined();
    expect(deepLink!.screen).toBe("thread");
    expect(deepLink!.conversationId).toBeDefined();
    expect(deepLink!.conversationId).not.toBe("conv-123");
    // Should be the paired conversation ID from conversation-pairing
    expect(deepLink!.conversationId).toMatch(/^mock-conv-\d+$/);
  });

  test("multiple channels receive independent copy from the decision", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const telegramAdapter = new MockAdapter("telegram");
    const broadcaster = new NotificationBroadcaster([
      cadetAdapter,
      telegramAdapter,
    ]);

    const signal = testSignal();
    const decision = testDecision({
      selectedChannels: ["cadet", "telegram"],
      renderedCopy: {
        cadet: { title: "Desktop Alert", body: "For desktop" },
        telegram: { title: "Mobile Alert", body: "For mobile" },
      },
    });

    await broadcaster.broadcastDecision(signal, decision);

    expect(cadetAdapter.sent).toHaveLength(1);
    expect(cadetAdapter.sent[0].copy.title).toBe("Desktop Alert");

    expect(telegramAdapter.sent).toHaveLength(1);
    expect(telegramAdapter.sent[0].copy.title).toBe("Mobile Alert");
  });

  test("uses fallback copy when decision is missing copy for a channel", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);

    const signal = testSignal({ sourceEventName: "schedule.notify" });
    const decision = testDecision({
      renderedCopy: {}, // No rendered copy
      fallbackUsed: true,
    });

    await broadcaster.broadcastDecision(signal, decision);

    expect(cadetAdapter.sent).toHaveLength(1);
    // The fallback should produce some copy (either from template or generic)
    expect(cadetAdapter.sent[0].copy.title).toBeDefined();
    expect(cadetAdapter.sent[0].copy.body).toBeDefined();
  });

  test("adapter receives concise copy (title/body), not the conversation seed message", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);

    const signal = testSignal();
    const decision = testDecision({
      renderedCopy: {
        cadet: {
          title: "Reminder",
          body: "Take out the trash",
          conversationSeedMessage:
            "This is a much richer seed message with more context about the reminder and what you should do about it.",
        },
      },
    });

    await broadcaster.broadcastDecision(signal, decision);

    expect(cadetAdapter.sent).toHaveLength(1);
    // The adapter payload uses the full copy object — title/body are what
    // the native notification displays. The conversationSeedMessage is only consumed
    // by conversation pairing, not by the adapter's display logic.
    expect(cadetAdapter.sent[0].copy.title).toBe("Reminder");
    expect(cadetAdapter.sent[0].copy.body).toBe("Take out the trash");
  });

  test("empty selectedChannels produces no deliveries", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);

    const signal = testSignal();
    const decision = testDecision({
      selectedChannels: [],
    });

    const results = await broadcaster.broadcastDecision(signal, decision);

    expect(results).toHaveLength(0);
    expect(cadetAdapter.sent).toHaveLength(0);
  });

  // ── Conversation-created event emission ─────────────────────────────

  test("fires onConversationCreated when a new cadet conversation is created (start_new)", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);
    const conversationCreatedCalls: ConversationCreatedInfo[] = [];
    broadcaster.setOnConversationCreated((info) => {
      conversationCreatedCalls.push(info);
    });

    const signal = testSignal();
    // No conversationActions means default start_new behavior
    const decision = testDecision();

    await broadcaster.broadcastDecision(signal, decision);

    // Pairing creates a new conversation by default, so onConversationCreated should fire
    expect(conversationCreatedCalls).toHaveLength(1);
    expect(conversationCreatedCalls[0].sourceEventName).toBe("test.event");
  });

  test("fires per-dispatch onConversationCreated callback on new conversation", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);
    const dispatchCalls: ConversationCreatedInfo[] = [];

    const signal = testSignal();
    const decision = testDecision();

    await broadcaster.broadcastDecision(signal, decision, {
      onConversationCreated: (info) => {
        dispatchCalls.push(info);
      },
    });

    expect(dispatchCalls).toHaveLength(1);
  });

  test("does NOT fire class-level onConversationCreated when reusing an existing conversation", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);
    const eventCalls: ConversationCreatedInfo[] = [];
    const dispatchCalls: ConversationCreatedInfo[] = [];
    broadcaster.setOnConversationCreated((info) => {
      eventCalls.push(info);
    });

    // Simulate a successful reuse by injecting a pairing result with
    // createdNewConversation=false. This bypasses the real conversation
    // store (which would fall back to creating a new conversation since
    // the target does not exist in the test DB).
    nextPairingResult = {
      conversationId: "conv-reused-456",
      messageId: "msg-reused-789",
      strategy: "start_new_conversation",
      createdNewConversation: false,
      conversationFallbackUsed: false,
    };

    const signal = testSignal();
    const decision = testDecision({
      conversationActions: {
        cadet: {
          action: "reuse_existing",
          conversationId: "conv-existing-123",
        },
      },
    });

    await broadcaster.broadcastDecision(signal, decision, {
      onConversationCreated: (info) => {
        dispatchCalls.push(info);
      },
    });

    // The class-level event callback should NOT fire because
    // createdNewConversation is false — the client already knows about
    // the reused conversation.
    expect(eventCalls).toHaveLength(0);

    // The per-dispatch callback SHOULD fire for both new and reused
    // pairings (used by callers like dispatchGuardianQuestion for
    // delivery bookkeeping).
    expect(dispatchCalls).toHaveLength(1);
    expect(dispatchCalls[0].conversationId).toBe("conv-reused-456");
  });

  // ── Destination binding context ────────────────────────────────────

  test("Telegram delivery carries destination binding context into pairing (additional)", async () => {
    const telegramAdapter2 = new MockAdapter("telegram");
    const broadcaster = new NotificationBroadcaster([telegramAdapter2]);

    const signal = testSignal();
    const decision = testDecision({
      selectedChannels: ["telegram"],
      renderedCopy: {
        telegram: { title: "Telegram Alert", body: "Something happened" },
      },
    });

    await broadcaster.broadcastDecision(signal, decision);

    const telegramCall = pairingInputs.find((c) => c.channel === "telegram");
    expect(telegramCall).toBeDefined();
    expect(telegramCall!.options?.bindingContext).toEqual({
      sourceChannel: "telegram",
      externalChatId: "ext-chat-telegram",
      externalUserId: "ext-user-telegram",
    });
  });

  test("Telegram delivery carries destination binding context into pairing", async () => {
    const telegramAdapter = new MockAdapter("telegram");
    const broadcaster = new NotificationBroadcaster([telegramAdapter]);

    const signal = testSignal();
    const decision = testDecision({
      selectedChannels: ["telegram"],
      renderedCopy: {
        telegram: { title: "Telegram Alert", body: "Something happened" },
      },
    });

    await broadcaster.broadcastDecision(signal, decision);

    const telegramCall = pairingInputs.find((c) => c.channel === "telegram");
    expect(telegramCall).toBeDefined();
    expect(telegramCall!.options?.bindingContext).toEqual({
      sourceChannel: "telegram",
      externalChatId: "ext-chat-telegram",
      externalUserId: "ext-user-telegram",
    });
  });

  test("Slack delivery carries destination binding context into pairing", async () => {
    const slackAdapter = new MockAdapter("slack");
    const broadcaster = new NotificationBroadcaster([slackAdapter]);

    const signal = testSignal();
    const decision = testDecision({
      selectedChannels: ["slack"],
      renderedCopy: {
        slack: { title: "Slack Alert", body: "Something happened" },
      },
    });

    await broadcaster.broadcastDecision(signal, decision);

    const slackCall = pairingInputs.find((c) => c.channel === "slack");
    expect(slackCall).toBeDefined();
    expect(slackCall!.options?.bindingContext).toEqual({
      sourceChannel: "slack",
      externalChatId: "ext-chat-slack",
      externalUserId: "ext-user-slack",
    });
  });

  test("reused conversation via binding-key continuation does NOT emit class-level onConversationCreated", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);
    const eventCalls: ConversationCreatedInfo[] = [];
    broadcaster.setOnConversationCreated((info) => {
      eventCalls.push(info);
    });

    // Simulate binding-key continuation: pairing reuses an existing bound
    // conversation (createdNewConversation=false, strategy=continue_existing_conversation)
    nextPairingResult = {
      conversationId: "conv-bound-voice-001",
      messageId: "msg-bound-voice-001",
      strategy: "continue_existing_conversation" as const,
      createdNewConversation: false,
      conversationFallbackUsed: false,
    };

    const signal = testSignal();
    const decision = testDecision();

    await broadcaster.broadcastDecision(signal, decision);

    // The class-level event callback should NOT fire because
    // createdNewConversation is false — the conversation already exists
    // in the external channel and the client already knows about it.
    expect(eventCalls).toHaveLength(0);
  });

  test("fresh conversation for continue_existing_conversation does NOT emit class-level onConversationCreated", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);
    const eventCalls: ConversationCreatedInfo[] = [];
    broadcaster.setOnConversationCreated((info) => {
      eventCalls.push(info);
    });

    // First delivery to a new destination: creates a fresh conversation but
    // the strategy is continue_existing_conversation (not start_new_conversation),
    // so the event should NOT fire — these are background conversations not
    // meant to appear in the sidebar.
    nextPairingResult = {
      conversationId: "conv-new-telegram-dest",
      messageId: "msg-new-telegram-dest",
      strategy: "continue_existing_conversation" as const,
      createdNewConversation: true,
      conversationFallbackUsed: false,
    };

    const signal = testSignal();
    const decision = testDecision();

    await broadcaster.broadcastDecision(signal, decision);

    // Even though createdNewConversation is true, the strategy is
    // continue_existing_conversation, so the event gate rejects it.
    expect(eventCalls).toHaveLength(0);
  });

  test("per-dispatch onConversationCreated fires for reused binding-key conversation", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);
    const dispatchCalls: ConversationCreatedInfo[] = [];

    // Binding-key reuse: conversation already exists
    nextPairingResult = {
      conversationId: "conv-bound-telegram-456",
      messageId: "msg-bound-telegram-789",
      strategy: "continue_existing_conversation" as const,
      createdNewConversation: false,
      conversationFallbackUsed: false,
    };

    const signal = testSignal();
    const decision = testDecision();

    await broadcaster.broadcastDecision(signal, decision, {
      onConversationCreated: (info) => {
        dispatchCalls.push(info);
      },
    });

    // The per-dispatch callback SHOULD fire regardless of reuse
    // (callers like dispatchGuardianQuestion need it for bookkeeping)
    expect(dispatchCalls).toHaveLength(1);
    expect(dispatchCalls[0].conversationId).toBe("conv-bound-telegram-456");
  });

  test("cadet delivery does NOT carry binding context into pairing", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);

    const signal = testSignal();
    const decision = testDecision();

    await broadcaster.broadcastDecision(signal, decision);

    const cadetCall = pairingInputs.find((c) => c.channel === "cadet");
    expect(cadetCall).toBeDefined();
    expect(cadetCall!.options?.bindingContext).toBeUndefined();
  });

  // ── conversationMetadata propagation ──────────────────────────────

  test("onConversationCreated includes groupId and source from conversationMetadata", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);
    const createdCalls: ConversationCreatedInfo[] = [];
    broadcaster.setOnConversationCreated((info) => {
      createdCalls.push(info);
    });

    const signal = testSignal({
      sourceEventName: "schedule.notify",
      conversationMetadata: {
        groupId: "system:scheduled",
        source: "schedule",
        scheduleJobId: "job-abc-123",
      },
    });
    const decision = testDecision();

    await broadcaster.broadcastDecision(signal, decision);

    expect(createdCalls).toHaveLength(1);
    expect(createdCalls[0].groupId).toBe("system:scheduled");
    expect(createdCalls[0].source).toBe("schedule");
    expect(createdCalls[0].sourceEventName).toBe("schedule.notify");
  });

  test("onConversationCreated omits groupId and source when conversationMetadata is absent", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);
    const createdCalls: ConversationCreatedInfo[] = [];
    broadcaster.setOnConversationCreated((info) => {
      createdCalls.push(info);
    });

    const signal = testSignal(); // no conversationMetadata
    const decision = testDecision();

    await broadcaster.broadcastDecision(signal, decision);

    expect(createdCalls).toHaveLength(1);
    expect(createdCalls[0].groupId).toBeUndefined();
    expect(createdCalls[0].source).toBeUndefined();
  });

  test("per-dispatch callback receives conversationMetadata fields", async () => {
    const cadetAdapter = new MockAdapter("cadet");
    const broadcaster = new NotificationBroadcaster([cadetAdapter]);
    const dispatchCalls: ConversationCreatedInfo[] = [];

    const signal = testSignal({
      sourceEventName: "schedule.notify",
      conversationMetadata: {
        groupId: "system:scheduled",
        source: "schedule",
      },
    });
    const decision = testDecision();

    await broadcaster.broadcastDecision(signal, decision, {
      onConversationCreated: (info) => {
        dispatchCalls.push(info);
      },
    });

    expect(dispatchCalls).toHaveLength(1);
    expect(dispatchCalls[0].groupId).toBe("system:scheduled");
    expect(dispatchCalls[0].source).toBe("schedule");
  });
});

describe("notification deep-link metadata", () => {
  beforeEach(() => {
    createPairing = true;
    composeFallbackReturn = null;
  });
  describe("NotificationBroadcaster deep-link injection", () => {
    test("broadcaster merges pairing conversationId into deepLinkTarget for cadet", async () => {
      const cadetAdapter = new MockAdapter("cadet");
      const broadcaster = new NotificationBroadcaster([cadetAdapter]);

      nextPairingResult = {
        conversationId: "conv-paired-abc",
        messageId: "msg-paired-abc",
        strategy: "start_new_conversation" as const,
        createdNewConversation: true,
        conversationFallbackUsed: false,
      };

      const signal = testSignal();
      const decision = testDecision();

      await broadcaster.broadcastDecision(signal, decision);

      expect(cadetAdapter.sent).toHaveLength(1);
      const deepLink = cadetAdapter.sent[0].deepLinkTarget;
      expect(deepLink).toBeDefined();
      expect(deepLink!.conversationId).toBe("conv-paired-abc");
    });

    test("broadcaster merges pairing messageId into deepLinkTarget for cadet", async () => {
      const cadetAdapter = new MockAdapter("cadet");
      const broadcaster = new NotificationBroadcaster([cadetAdapter]);

      nextPairingResult = {
        conversationId: "conv-paired-def",
        messageId: "msg-paired-def",
        strategy: "start_new_conversation" as const,
        createdNewConversation: true,
        conversationFallbackUsed: false,
      };

      const signal = testSignal();
      const decision = testDecision();

      await broadcaster.broadcastDecision(signal, decision);

      expect(cadetAdapter.sent).toHaveLength(1);
      const deepLink = cadetAdapter.sent[0].deepLinkTarget;
      expect(deepLink).toBeDefined();
      expect(deepLink!.messageId).toBe("msg-paired-def");
    });

    test("reused conversation deep-link points to the reused conversationId", async () => {
      const cadetAdapter = new MockAdapter("cadet");
      const broadcaster = new NotificationBroadcaster([cadetAdapter]);

      nextPairingResult = {
        conversationId: "conv-reused-xyz",
        messageId: "msg-reused-xyz",
        strategy: "start_new_conversation" as const,
        createdNewConversation: false,
        conversationFallbackUsed: false,
      };

      const signal = testSignal();
      const decision = testDecision({
        conversationActions: {
          cadet: {
            action: "reuse_existing",
            conversationId: "conv-original-placeholder",
          },
        },
      });

      await broadcaster.broadcastDecision(signal, decision);

      expect(cadetAdapter.sent).toHaveLength(1);
      const deepLink = cadetAdapter.sent[0].deepLinkTarget;
      expect(deepLink).toBeDefined();
      // The deep-link should use the pairing result, not the original placeholder
      expect(deepLink!.conversationId).toBe("conv-reused-xyz");
    });

    test("deep-link conversationId is stable across multiple deliveries to the same reused conversation", async () => {
      const cadetAdapter = new MockAdapter("cadet");
      const broadcaster = new NotificationBroadcaster([cadetAdapter]);

      const stableConvId = "conv-stable-reuse-001";

      // First delivery
      nextPairingResult = {
        conversationId: stableConvId,
        messageId: "msg-delivery-1",
        strategy: "start_new_conversation" as const,
        createdNewConversation: false,
        conversationFallbackUsed: false,
      };

      await broadcaster.broadcastDecision(testSignal(), testDecision());

      // Second delivery — same conversation reused via binding-key
      nextPairingResult = {
        conversationId: stableConvId,
        messageId: "msg-delivery-2",
        strategy: "start_new_conversation" as const,
        createdNewConversation: false,
        conversationFallbackUsed: false,
      };

      await broadcaster.broadcastDecision(testSignal(), testDecision());

      expect(cadetAdapter.sent).toHaveLength(2);

      const deepLink1 = cadetAdapter.sent[0].deepLinkTarget;
      const deepLink2 = cadetAdapter.sent[1].deepLinkTarget;

      // Both deliveries point to the same stable conversation
      expect(deepLink1!.conversationId).toBe(stableConvId);
      expect(deepLink2!.conversationId).toBe(stableConvId);

      // But each has a distinct messageId for scroll targeting
      expect(deepLink1!.messageId).toBe("msg-delivery-1");
      expect(deepLink2!.messageId).toBe("msg-delivery-2");
    });

    // ── Source-context fallback when pairing yields no conversation ──

    test("falls back to signal.sourceContextId for deep link when pairing returns no conversation and sourceContextId resolves", async () => {
      const cadetAdapter = new MockAdapter("cadet");
      const broadcaster = new NotificationBroadcaster([cadetAdapter]);

      // Passive cadet signal: pairing skips creation, returns null.
      nextPairingResult = {
        conversationId: null,
        messageId: null,
        strategy: "start_new_conversation" as const,
        createdNewConversation: false,
        conversationFallbackUsed: false,
      };

      const originConvId = "conv-origin-of-event";
      knownConversations.add(originConvId);

      const signal = testSignal({ sourceContextId: originConvId });
      const decision = testDecision();

      await broadcaster.broadcastDecision(signal, decision);

      expect(cadetAdapter.sent).toHaveLength(1);
      const deepLink = cadetAdapter.sent[0].deepLinkTarget;
      expect(deepLink).toBeDefined();
      expect(deepLink!.conversationId).toBe(originConvId);
    });

    test("omits conversationId from deep link when pairing returns no conversation and sourceContextId is a sentinel", async () => {
      const cadetAdapter = new MockAdapter("cadet");
      const broadcaster = new NotificationBroadcaster([cadetAdapter]);

      nextPairingResult = {
        conversationId: null,
        messageId: null,
        strategy: "start_new_conversation" as const,
        createdNewConversation: false,
        conversationFallbackUsed: false,
      };

      // Sentinel sourceContextId (job ID, access-req-*, etc.) — getConversation returns null.
      const signal = testSignal({ sourceContextId: "access-req-sentinel-xyz" });
      const decision = testDecision();

      await broadcaster.broadcastDecision(signal, decision);

      expect(cadetAdapter.sent).toHaveLength(1);
      const deepLink = cadetAdapter.sent[0].deepLinkTarget;
      // Decision did not carry a deepLinkTarget either — the resulting
      // deep link should be undefined or have no conversationId.
      expect(deepLink?.conversationId).toBeUndefined();
    });

    // ── Platform (APNs) channel deep-link enrichment ──────────────────
    //
    // The cloud adapter forwards deepLinkTarget verbatim as
    // deep_link_metadata, so the broadcaster must enrich it with the
    // conversationId the same way it does for cadet — otherwise remote-push
    // taps have no routing key and cannot navigate.

    test("broadcaster merges pairing conversationId and messageId into deepLinkTarget for platform", async () => {
      const cloudAdapter = new MockAdapter("platform");
      const broadcaster = new NotificationBroadcaster([cloudAdapter]);

      nextPairingResult = {
        conversationId: "conv-paired-platform",
        messageId: "msg-paired-platform",
        strategy: "start_new_conversation" as const,
        createdNewConversation: true,
        conversationFallbackUsed: false,
      };

      const signal = testSignal();
      const decision = testDecision({
        selectedChannels: ["platform"],
        renderedCopy: {
          platform: { title: "Test Alert", body: "Something happened" },
        },
      });

      await broadcaster.broadcastDecision(signal, decision);

      expect(cloudAdapter.sent).toHaveLength(1);
      const deepLink = cloudAdapter.sent[0].deepLinkTarget;
      expect(deepLink).toBeDefined();
      expect(deepLink!.conversationId).toBe("conv-paired-platform");
      expect(deepLink!.messageId).toBe("msg-paired-platform");
    });

    test("platform deep link falls back to signal.sourceContextId when pairing returns no conversation", async () => {
      const cloudAdapter = new MockAdapter("platform");
      const broadcaster = new NotificationBroadcaster([cloudAdapter]);

      // Production platform pairing: push_only strategy pairs no conversation.
      nextPairingResult = {
        conversationId: null,
        messageId: null,
        strategy: "push_only" as const,
        createdNewConversation: false,
        conversationFallbackUsed: false,
      };

      const originConvId = "conv-origin-of-push";
      knownConversations.add(originConvId);

      const signal = testSignal({ sourceContextId: originConvId });
      const decision = testDecision({
        selectedChannels: ["platform"],
        renderedCopy: {
          platform: { title: "Turn done", body: "Your task finished" },
        },
      });

      await broadcaster.broadcastDecision(signal, decision);

      expect(cloudAdapter.sent).toHaveLength(1);
      const deepLink = cloudAdapter.sent[0].deepLinkTarget;
      expect(deepLink).toBeDefined();
      expect(deepLink!.conversationId).toBe(originConvId);
    });

    test("platform deep link omits conversationId when sourceContextId is a sentinel", async () => {
      const cloudAdapter = new MockAdapter("platform");
      const broadcaster = new NotificationBroadcaster([cloudAdapter]);

      nextPairingResult = {
        conversationId: null,
        messageId: null,
        strategy: "push_only" as const,
        createdNewConversation: false,
        conversationFallbackUsed: false,
      };

      const signal = testSignal({ sourceContextId: "job-sentinel-123" });
      const decision = testDecision({
        selectedChannels: ["platform"],
        renderedCopy: {
          platform: { title: "Alert", body: "Body" },
        },
      });

      await broadcaster.broadcastDecision(signal, decision);

      expect(cloudAdapter.sent).toHaveLength(1);
      expect(
        cloudAdapter.sent[0].deepLinkTarget?.conversationId,
      ).toBeUndefined();
    });

    test("cadet and platform each receive deep-link enrichment in the same broadcast", async () => {
      const cadetAdapter = new MockAdapter("cadet");
      const cloudAdapter = new MockAdapter("platform");
      const broadcaster = new NotificationBroadcaster([
        cadetAdapter,
        cloudAdapter,
      ]);

      // Cadet is ordered first and consumes the queued pairing result;
      // the cloud pairing call then receives the mock's auto-generated
      // conversation, so each channel is enriched from its own pairing.
      nextPairingResult = {
        conversationId: "conv-cadet-paired",
        messageId: "msg-cadet-paired",
        strategy: "start_new_conversation" as const,
        createdNewConversation: true,
        conversationFallbackUsed: false,
      };

      const signal = testSignal();
      const decision = testDecision({
        selectedChannels: ["platform", "cadet"],
        renderedCopy: {
          cadet: { title: "Test Alert", body: "Something happened" },
          platform: { title: "Test Alert", body: "Something happened" },
        },
      });

      await broadcaster.broadcastDecision(signal, decision);

      // Cadet behavior unchanged: paired conversation wins.
      expect(cadetAdapter.sent).toHaveLength(1);
      expect(cadetAdapter.sent[0].deepLinkTarget?.conversationId).toBe(
        "conv-cadet-paired",
      );

      // Platform enriched independently from its own pairing call.
      expect(cloudAdapter.sent).toHaveLength(1);
      const platformConvId =
        cloudAdapter.sent[0].deepLinkTarget?.conversationId;
      expect(String(platformConvId)).toStartWith("mock-conv-");
    });

    // ── Cadet pairing carried into the cloud deep link ─────────────
    //
    // In production the cloud channel is push_only: its own pairing
    // returns null. When the cadet channel creates (or reuses) a
    // conversation in the same broadcast, the cloud deep link must
    // carry that conversation so remote-push taps land in the thread the
    // notification is about (approval requests, guardian questions).

    test("platform deep link carries the cadet-created conversation in a mixed broadcast", async () => {
      const cadetAdapter = new MockAdapter("cadet");
      const cloudAdapter = new MockAdapter("platform");
      const broadcaster = new NotificationBroadcaster([
        cadetAdapter,
        cloudAdapter,
      ]);

      pairingByChannel = {
        cadet: {
          conversationId: "conv-cadet-created",
          messageId: "msg-cadet-seed",
          strategy: "start_new_conversation",
          createdNewConversation: true,
          conversationFallbackUsed: false,
        },
        platform: {
          conversationId: null,
          messageId: null,
          strategy: "push_only",
          createdNewConversation: false,
          conversationFallbackUsed: false,
        },
      };

      // Sentinel source context (access-req-*) that resolves to no
      // conversation, so the cadet carry is the only viable deep-link source.
      const signal = testSignal({ sourceContextId: "access-req-123" });
      // Platform listed first to prove the cadet-first ordering makes the
      // carry available regardless of selectedChannels order.
      const decision = testDecision({
        selectedChannels: ["platform", "cadet"],
        renderedCopy: {
          cadet: { title: "Approval needed", body: "Allow file access?" },
          platform: { title: "Approval needed", body: "Allow file access?" },
        },
      });

      await broadcaster.broadcastDecision(signal, decision);

      // Cadet unchanged: enriched from its own pairing.
      expect(cadetAdapter.sent).toHaveLength(1);
      expect(cadetAdapter.sent[0].deepLinkTarget?.conversationId).toBe(
        "conv-cadet-created",
      );
      expect(cadetAdapter.sent[0].deepLinkTarget?.messageId).toBe(
        "msg-cadet-seed",
      );

      // Platform carries the cadet-created conversation and seed message.
      expect(cloudAdapter.sent).toHaveLength(1);
      expect(cloudAdapter.sent[0].deepLinkTarget?.conversationId).toBe(
        "conv-cadet-created",
      );
      expect(cloudAdapter.sent[0].deepLinkTarget?.messageId).toBe(
        "msg-cadet-seed",
      );
    });

    test("platform prefers the cadet pairing over the source-context fallback in a mixed broadcast", async () => {
      const cadetAdapter = new MockAdapter("cadet");
      const cloudAdapter = new MockAdapter("platform");
      const broadcaster = new NotificationBroadcaster([
        cadetAdapter,
        cloudAdapter,
      ]);

      pairingByChannel = {
        cadet: {
          conversationId: "conv-approval-thread",
          messageId: "msg-approval-card",
          strategy: "start_new_conversation",
          createdNewConversation: true,
          conversationFallbackUsed: false,
        },
        platform: {
          conversationId: null,
          messageId: null,
          strategy: "push_only",
          createdNewConversation: false,
          conversationFallbackUsed: false,
        },
      };

      // The source context resolves to a real conversation, but the tap
      // should land in the created approval thread, not the source.
      const originConvId = "conv-source-of-signal";
      knownConversations.add(originConvId);

      const signal = testSignal({ sourceContextId: originConvId });
      const decision = testDecision({
        selectedChannels: ["cadet", "platform"],
        renderedCopy: {
          cadet: { title: "Question", body: "Approve?" },
          platform: { title: "Question", body: "Approve?" },
        },
      });

      await broadcaster.broadcastDecision(signal, decision);

      expect(cloudAdapter.sent).toHaveLength(1);
      expect(cloudAdapter.sent[0].deepLinkTarget?.conversationId).toBe(
        "conv-approval-thread",
      );
    });

    test("platform deep link carries the conversation from a duplicate cadet delivery on retry", async () => {
      const cadetAdapter = new MockAdapter("cadet");
      const cloudAdapter = new MockAdapter("platform");
      const broadcaster = new NotificationBroadcaster([
        cadetAdapter,
        cloudAdapter,
      ]);

      // Persisted-decision retry: the cadet delivery row already exists
      // (with the paired conversation), so the cadet channel skips as a
      // duplicate before any fresh pairing runs.
      existingDeliveries = {
        cadet: {
          id: "delivery-cadet-existing",
          conversationId: "conv-from-existing-row",
          messageId: "msg-from-existing-row",
          conversationStrategy: "start_new_conversation",
        },
      };
      pairingByChannel = {
        platform: {
          conversationId: null,
          messageId: null,
          strategy: "push_only",
          createdNewConversation: false,
          conversationFallbackUsed: false,
        },
      };

      // Sentinel source context (access-req-*) that resolves to no
      // conversation, so the duplicate-row carry is the only viable source.
      const signal = testSignal({ sourceContextId: "access-req-retry-456" });
      const decision = testDecision({
        persistedDecisionId: "decision-retry-001",
        selectedChannels: ["platform", "cadet"],
        renderedCopy: {
          cadet: { title: "Approval needed", body: "Allow file access?" },
          platform: { title: "Approval needed", body: "Allow file access?" },
        },
      });

      const results = await broadcaster.broadcastDecision(signal, decision);

      // Cadet duplicate is skipped without re-sending.
      expect(cadetAdapter.sent).toHaveLength(0);
      const cadetResult = results.find((r) => r.channel === "cadet");
      expect(cadetResult?.status).toBe("skipped");
      expect(cadetResult?.conversationId).toBe("conv-from-existing-row");

      // Platform still delivers, carrying the existing row's conversation.
      expect(cloudAdapter.sent).toHaveLength(1);
      expect(cloudAdapter.sent[0].deepLinkTarget?.conversationId).toBe(
        "conv-from-existing-row",
      );
      expect(cloudAdapter.sent[0].deepLinkTarget?.messageId).toBe(
        "msg-from-existing-row",
      );
    });

    test("platform falls back to sourceContextId in a mixed broadcast when cadet pairs no conversation", async () => {
      const cadetAdapter = new MockAdapter("cadet");
      const cloudAdapter = new MockAdapter("platform");
      const broadcaster = new NotificationBroadcaster([
        cadetAdapter,
        cloudAdapter,
      ]);

      // Passive cadet signal: pairing skips conversation creation.
      pairingByChannel = {
        cadet: {
          conversationId: null,
          messageId: null,
          strategy: "start_new_conversation",
          createdNewConversation: false,
          conversationFallbackUsed: false,
        },
        platform: {
          conversationId: null,
          messageId: null,
          strategy: "push_only",
          createdNewConversation: false,
          conversationFallbackUsed: false,
        },
      };

      const originConvId = "conv-passive-origin";
      knownConversations.add(originConvId);

      const signal = testSignal({ sourceContextId: originConvId });
      const decision = testDecision({
        selectedChannels: ["cadet", "platform"],
        renderedCopy: {
          cadet: { title: "Turn done", body: "Task finished" },
          platform: { title: "Turn done", body: "Task finished" },
        },
      });

      await broadcaster.broadcastDecision(signal, decision);

      expect(cloudAdapter.sent).toHaveLength(1);
      expect(cloudAdapter.sent[0].deepLinkTarget?.conversationId).toBe(
        originConvId,
      );
    });

    test("channels other than cadet and platform do not receive deterministic enrichment", async () => {
      const telegramAdapter = new MockAdapter("telegram");
      const broadcaster = new NotificationBroadcaster([telegramAdapter]);

      nextPairingResult = {
        conversationId: "conv-telegram-paired",
        messageId: "msg-telegram-paired",
        strategy: "continue_existing_conversation" as const,
        createdNewConversation: true,
        conversationFallbackUsed: false,
      };

      const signal = testSignal();
      const decision = testDecision({
        selectedChannels: ["telegram"],
        renderedCopy: {
          telegram: { title: "Alert", body: "Body" },
        },
      });

      await broadcaster.broadcastDecision(signal, decision);

      expect(telegramAdapter.sent).toHaveLength(1);
      expect(telegramAdapter.sent[0].deepLinkTarget).toBeUndefined();
    });
  });
});
