import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

import type { GuardianDelivery } from "@mycadet/gateway-client";

import { saveRawConfig } from "../config/loader.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { notificationEvents } from "../persistence/schema/notifications.js";
import type { EmitSignalParams } from "./emit-signal.js";
import type { NotificationDeliveryResult } from "./types.js";
import type { NotificationChannel } from "./types.js";

const evaluateSignalMock = mock();
type EnforceRoutingIntent =
  typeof import("./decision-engine.js").enforceRoutingIntent;
const enforceRoutingIntentMock = mock<EnforceRoutingIntent>();
const updateDecisionMock = mock();
const runDeterministicChecksMock = mock();
const createEventMock = mock();
const setEventDedupeKeyMock = mock();
type DispatchDecision = typeof import("./runtime-dispatch.js").dispatchDecision;
const dispatchDecisionMock = mock<DispatchDecision>();
const isCloudClientConfiguredMock = mock();
const writeNotificationInboxItemForSignalMock = mock(
  async (..._args: unknown[]) => null,
);

mock.module("./inbox-projection.js", () => ({
  writeNotificationInboxItemForSignal: (...args: unknown[]) =>
    writeNotificationInboxItemForSignalMock(...args),
}));

let deliverableChannels: string[] = [];
let gatewayGuardians: GuardianDelivery[] | null = null;

mock.module("../channels/config.js", () => ({
  getDeliverableChannels: () => deliverableChannels,
}));

// Guardian connectivity is resolved from the gateway pull. No active guardian
// binding ⇒ binding-based channels (telegram) are not reported connected.
mock.module("../contacts/guardian-delivery-reader.js", () => ({
  getGuardianDelivery: async () => gatewayGuardians,
}));

mock.module("./adapters/macos.js", () => ({
  CadetAdapter: class {
    constructor(_broadcastFn: unknown) {}
  },
}));

mock.module("./adapters/telegram.js", () => ({
  TelegramAdapter: class {},
}));

mock.module("./broadcaster.js", () => ({
  NotificationBroadcaster: class {
    constructor(_adapters: unknown[]) {}
    setOnConversationCreated(_fn: unknown) {}
  },
}));

// Capture the real enforcement before the module mock below replaces it:
// the single_channel interplay tests exercise the genuine cap logic against
// the urgency force-add's channel ordering.
const { enforceRoutingIntent: realEnforceRoutingIntent } =
  await import("./decision-engine.js");

mock.module("./decision-engine.js", () => ({
  evaluateSignal: (...args: unknown[]) => evaluateSignalMock(...args),
  enforceRoutingIntent: (...args: Parameters<EnforceRoutingIntent>) =>
    enforceRoutingIntentMock(...args),
}));

mock.module("./decisions-store.js", () => ({
  updateDecision: (...args: unknown[]) => updateDecisionMock(...args),
}));

const { runDeterministicChecks } = await import("./deterministic-checks.js");
const { createEvent, setEventDedupeKey } = await import("./events-store.js");

mock.module("./deterministic-checks.js", () => ({
  runDeterministicChecks: (...args: unknown[]) =>
    runDeterministicChecksMock(...args),
  // emit-signal also imports checkSourceActiveSuppression for the pre-decision
  // gate. Mirror its real signal-only contract here so the gate behaves under
  // the mock without depending on bun's export-merge semantics. The real
  // implementation is unit-tested in
  // notifications/__tests__/deterministic-checks.test.ts.
  checkSourceActiveSuppression: (signal: {
    attentionHints: { visibleInSourceNow?: boolean };
  }) =>
    signal.attentionHints.visibleInSourceNow
      ? {
          passed: false,
          reason:
            "Source-active suppression: user is already viewing the source context",
        }
      : { passed: true },
}));

mock.module("./events-store.js", () => ({
  createEvent: (...args: unknown[]) => createEventMock(...args),
  setEventDedupeKey: (...args: unknown[]) => setEventDedupeKeyMock(...args),
}));

mock.module("./runtime-dispatch.js", () => ({
  dispatchDecision: (...args: Parameters<DispatchDecision>) =>
    dispatchDecisionMock(...args),
}));

mock.module("../cloud/client.js", () => ({
  // The adapter import graph needs the class symbol; nothing in these tests
  // dispatches through it.
  CadetCloudClient: class {
    static async create(): Promise<null> {
      return null;
    }
  },
  isCloudClientConfigured: isCloudClientConfiguredMock,
}));

import {
  classifyNotificationReceipt,
  emitNotificationSignal,
  getConnectedChannels,
} from "./emit-signal.js";

beforeEach(() => {
  deliverableChannels = ["cadet", "telegram"];
  gatewayGuardians = [];
  saveRawConfig({});
  writeNotificationInboxItemForSignalMock.mockClear();
  evaluateSignalMock.mockReset();
  enforceRoutingIntentMock.mockReset();
  updateDecisionMock.mockReset();
  runDeterministicChecksMock.mockReset();
  createEventMock.mockReset();
  setEventDedupeKeyMock.mockReset();
  dispatchDecisionMock.mockReset();
  isCloudClientConfiguredMock.mockReset();

  createEventMock.mockReturnValue({ id: "evt-1" });
  runDeterministicChecksMock.mockResolvedValue({ passed: true });
  dispatchDecisionMock.mockResolvedValue({
    dispatched: true,
    reason: "ok",
    deliveryResults: [],
  });
  isCloudClientConfiguredMock.mockResolvedValue(true);
  enforceRoutingIntentMock.mockImplementation((decision) => decision);
});

describe("emitNotificationSignal chat reply preference", () => {
  test.each([
    [false, false],
    [true, true],
    [false, true],
    [true, false],
  ])(
    "preserves routing candidates when the setting changes %s -> %s",
    async (initial, enabled) => {
      saveRawConfig({ notifications: { newMessageEnabled: initial } });
      const selectedChannels: NotificationChannel[] = [
        "cadet",
        "platform",
        "telegram",
      ];
      const decision = {
        shouldNotify: true,
        selectedChannels,
        reasoningSummary: "Selected reply delivery",
        renderedCopy: {
          cadet: { title: "Answer", body: "The result is ready." },
        },
        dedupeKey: "reply-1",
        confidence: 1,
        fallbackUsed: false,
        persistedDecisionId: "decision-1",
      };
      evaluateSignalMock.mockResolvedValue(decision);
      enforceRoutingIntentMock.mockReturnValue(decision);
      runDeterministicChecksMock.mockImplementation(async () => {
        await Promise.resolve();
        saveRawConfig({ notifications: { newMessageEnabled: enabled } });
        return { passed: true };
      });
      const result = await emitNotificationSignal({
        sourceEventName: "chat.assistant_reply",
        sourceChannel: "cadet",
        sourceContextId: "conv-1",
        attentionHints: {
          urgency: "high",
          requiresAction: false,
          isAsyncBackground: false,
          visibleInSourceNow: false,
        },
        routingIntent: "all_channels",
      });
      expect(runDeterministicChecksMock.mock.calls[0]?.[1]).toMatchObject({
        selectedChannels: decision.selectedChannels,
      });
      expect(result.selectedChannels).toEqual(selectedChannels);
      expect(result.dispatched).toBe(true);
      expect(dispatchDecisionMock.mock.calls[0]?.[1]).toMatchObject({
        shouldNotify: true,
        selectedChannels,
      });
      expect(writeNotificationInboxItemForSignalMock).toHaveBeenCalledTimes(1);
      expect(
        writeNotificationInboxItemForSignalMock.mock.calls[0]?.[1],
      ).toMatchObject({
        shouldNotify: true,
        selectedChannels,
      });
      expect(updateDecisionMock).not.toHaveBeenCalled();
    },
  );

  test.each([
    "schedule.result",
    "guardian.question",
    "ingress.access_request",
    "activity.failed",
    "chat.assistant_reply.extra",
  ])("preserves platform selection for %s", async (sourceEventName) => {
    saveRawConfig({ notifications: { newMessageEnabled: false } });
    evaluateSignalMock.mockResolvedValue({
      shouldNotify: true,
      selectedChannels: ["cadet", "platform"],
      reasoningSummary: "Urgent delivery",
      renderedCopy: { cadet: { title: "Alert", body: "Action required." } },
      dedupeKey: "alert-1",
      confidence: 1,
      fallbackUsed: false,
      persistedDecisionId: "decision-1",
    });
    const result = await emitNotificationSignal({
      sourceEventName,
      sourceChannel: "cadet",
      sourceContextId: "conv-1",
      attentionHints: {
        urgency: "critical",
        requiresAction: true,
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
    });
    expect(result.selectedChannels).toEqual(["cadet", "platform"]);
    expect(updateDecisionMock).not.toHaveBeenCalled();
  });
});

describe("emitNotificationSignal routing intent re-persistence", () => {
  test("re-persists selectedChannels/reasoningSummary when enforcement changes the decision", async () => {
    const preDecision = {
      shouldNotify: true,
      selectedChannels: ["cadet"],
      reasoningSummary: "LLM selected cadet only",
      renderedCopy: {
        cadet: { title: "Reminder", body: "Take out trash" },
      },
      dedupeKey: "dedupe-rem-1",
      confidence: 0.9,
      fallbackUsed: false,
      persistedDecisionId: "dec-1",
    };

    const enforcedDecision: ReturnType<EnforceRoutingIntent> = {
      ...preDecision,
      selectedChannels: ["cadet", "telegram"],
      reasoningSummary: `${preDecision.reasoningSummary} [routing_intent=all_channels enforced: cadet, telegram]`,
    };

    evaluateSignalMock.mockResolvedValue(preDecision);
    enforceRoutingIntentMock.mockReturnValue(enforcedDecision);

    const result = await emitNotificationSignal({
      sourceEventName: "schedule.notify",
      sourceChannel: "scheduler",
      sourceContextId: "rem-1",
      attentionHints: {
        requiresAction: true,
        urgency: "high",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      contextPayload: { reminderId: "rem-1" },
      routingIntent: "all_channels",
    });

    expect(result.dispatched).toBe(true);
    expect(updateDecisionMock).toHaveBeenCalledTimes(1);
    expect(updateDecisionMock).toHaveBeenCalledWith("dec-1", {
      selectedChannels: ["cadet", "telegram"],
      reasoningSummary: `${preDecision.reasoningSummary} [routing_intent=all_channels enforced: cadet, telegram]`,
      validationResults: {
        dedupeKey: "dedupe-rem-1",
        channelCount: 2,
        hasCopy: true,
      },
    });
  });

  test("does not re-persist when enforcement leaves the decision unchanged", async () => {
    const decision = {
      shouldNotify: true,
      selectedChannels: ["cadet"],
      reasoningSummary: "No routing override needed",
      renderedCopy: {
        cadet: { title: "Reminder", body: "Drink water" },
      },
      dedupeKey: "dedupe-rem-2",
      confidence: 0.8,
      fallbackUsed: false,
      persistedDecisionId: "dec-2",
    };

    evaluateSignalMock.mockResolvedValue(decision);
    enforceRoutingIntentMock.mockImplementation(
      (inputDecision) => inputDecision,
    );

    await emitNotificationSignal({
      sourceEventName: "schedule.notify",
      sourceChannel: "scheduler",
      sourceContextId: "rem-2",
      attentionHints: {
        requiresAction: false,
        urgency: "medium",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      contextPayload: { reminderId: "rem-2" },
      routingIntent: "single_channel",
    });

    expect(updateDecisionMock).not.toHaveBeenCalled();
  });

  test("excludes unverified binding channels from connected channel candidates", async () => {
    const decision = {
      shouldNotify: true,
      selectedChannels: ["cadet"],
      reasoningSummary: "Local only",
      renderedCopy: {
        cadet: { title: "Reminder", body: "Check this" },
      },
      dedupeKey: "dedupe-rem-3",
      confidence: 0.8,
      fallbackUsed: false,
      persistedDecisionId: "dec-3",
    };

    evaluateSignalMock.mockResolvedValue(decision);
    enforceRoutingIntentMock.mockImplementation(
      (inputDecision) => inputDecision,
    );

    await emitNotificationSignal({
      sourceEventName: "schedule.notify",
      sourceChannel: "scheduler",
      sourceContextId: "rem-3",
      attentionHints: {
        requiresAction: false,
        urgency: "medium",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      contextPayload: { reminderId: "rem-3" },
      routingIntent: "single_channel",
    });

    expect(evaluateSignalMock).toHaveBeenCalled();
    const callArgs = evaluateSignalMock.mock.calls[0];
    expect(callArgs).toBeDefined();
    expect(callArgs?.[1]).toEqual(["cadet"]);
  });
});

describe("emitNotificationSignal source-active pre-gate", () => {
  test("suppresses visibleInSourceNow signals before the decision engine runs", async () => {
    const result = await emitNotificationSignal({
      sourceEventName: "ingress.trusted_contact.verification_sent",
      sourceChannel: "slack",
      sourceContextId: "conv-1",
      attentionHints: {
        requiresAction: false,
        urgency: "low",
        isAsyncBackground: true,
        visibleInSourceNow: true,
      },
      contextPayload: { verificationSessionId: "vs-1" },
    });

    // The event row is still persisted (audit trail), but the signal
    // short-circuits before the LLM-backed decision stage and never dispatches.
    expect(createEventMock).toHaveBeenCalledTimes(1);
    expect(evaluateSignalMock).not.toHaveBeenCalled();
    expect(runDeterministicChecksMock).not.toHaveBeenCalled();
    expect(dispatchDecisionMock).not.toHaveBeenCalled();
    expect(result.dispatched).toBe(false);
    expect(result.reason).toContain("Source-active suppression");
  });

  test("does not short-circuit when visibleInSourceNow is false", async () => {
    evaluateSignalMock.mockResolvedValue({
      shouldNotify: false,
      selectedChannels: [],
      reasoningSummary: "no notify",
      renderedCopy: {},
      dedupeKey: "dk-not-source-active",
      confidence: 0.5,
      fallbackUsed: false,
    });

    await emitNotificationSignal({
      sourceEventName: "schedule.notify",
      sourceChannel: "scheduler",
      sourceContextId: "conv-2",
      attentionHints: {
        requiresAction: false,
        urgency: "low",
        isAsyncBackground: true,
        visibleInSourceNow: false,
      },
      contextPayload: {},
    });

    expect(evaluateSignalMock).toHaveBeenCalledTimes(1);
  });
});

describe("access-request cadet floor", () => {
  test("rescues a suppressed access-request decision onto the cadet channel", async () => {
    evaluateSignalMock.mockResolvedValue({
      shouldNotify: false,
      selectedChannels: [],
      reasoningSummary: "LLM suppressed",
      renderedCopy: {},
      dedupeKey: "dedupe-ar-1",
      confidence: 0.9,
      fallbackUsed: false,
      persistedDecisionId: "dec-ar-1",
    });
    enforceRoutingIntentMock.mockImplementation((decision) => decision);

    const result = await emitNotificationSignal({
      sourceEventName: "ingress.access_request",
      sourceChannel: "telegram",
      sourceContextId: "access-req-telegram-user-1",
      requiresConversation: true,
      attentionHints: {
        requiresAction: true,
        urgency: "medium",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      contextPayload: {
        requestId: "req-1",
        requestCode: "AB12CD",
        sourceChannel: "telegram",
        conversationExternalId: "chat-123",
        actorExternalId: "user-1",
        actorDisplayName: "User One",
        actorUsername: null,
        senderIdentifier: "User One",
        guardianBindingChannel: null,
        guardianResolutionSource: "none",
        previousMemberStatus: null,
        messagePreview: null,
        trigger: "admitted",
      },
    });

    expect(result.dispatched).toBe(true);
    expect(dispatchDecisionMock).toHaveBeenCalledTimes(1);
    const dispatched = dispatchDecisionMock.mock.calls[0][1];
    expect(dispatched.shouldNotify).toBe(true);
    expect(dispatched.selectedChannels).toContain("cadet");
    expect(dispatched.reasoningSummary).toContain(
      "cadet forced: decisionable access request",
    );
  });

  test("an all_channels access request the decision engine suppressed still fans out", async () => {
    evaluateSignalMock.mockResolvedValue({
      shouldNotify: false,
      selectedChannels: [],
      reasoningSummary: "LLM suppressed",
      renderedCopy: {},
      dedupeKey: "dedupe-ar-email",
      confidence: 0.9,
      fallbackUsed: false,
      persistedDecisionId: "dec-ar-email",
    });
    // The real enforcement leaves a suppressed decision alone and replaces
    // the selection with every connected channel otherwise.
    enforceRoutingIntentMock.mockImplementation(
      (decision, intent, connected) =>
        intent === "all_channels" && decision.shouldNotify
          ? { ...decision, selectedChannels: [...connected] }
          : decision,
    );

    await emitNotificationSignal({
      sourceEventName: "ingress.access_request",
      sourceChannel: "email",
      sourceContextId: "access-req-email-stranger",
      requiresConversation: true,
      routingIntent: "all_channels",
      attentionHints: {
        requiresAction: true,
        urgency: "high",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      contextPayload: {
        requestId: "req-email",
        requestCode: "EM12CD",
        sourceChannel: "email",
        conversationExternalId: "<thread-1@example.com>",
        actorExternalId: "stranger@example.com",
        actorDisplayName: null,
        actorUsername: null,
        senderIdentifier: "stranger@example.com",
        guardianBindingChannel: null,
        guardianResolutionSource: "cadet-anchor",
        previousMemberStatus: null,
        messagePreview: null,
      },
    });

    const enforced = enforceRoutingIntentMock.mock.calls[0][0];
    expect(enforced.shouldNotify).toBe(true);
    const dispatched = dispatchDecisionMock.mock.calls[0][1];
    expect(dispatched.selectedChannels).toContain("cadet");
  });

  test("re-adds cadet when single_channel routing enforcement strips it", async () => {
    evaluateSignalMock.mockResolvedValue({
      shouldNotify: true,
      selectedChannels: ["cadet", "telegram"],
      reasoningSummary: "LLM selected cadet + telegram",
      renderedCopy: {},
      dedupeKey: "dedupe-ar-2",
      confidence: 0.9,
      fallbackUsed: false,
      persistedDecisionId: "dec-ar-2",
    });
    // single_channel enforcement caps the selection to the source channel.
    enforceRoutingIntentMock.mockImplementation((decision) => ({
      ...decision,
      selectedChannels: ["telegram"],
    }));

    await emitNotificationSignal({
      sourceEventName: "ingress.access_request",
      sourceChannel: "telegram",
      sourceContextId: "access-req-telegram-user-2",
      requiresConversation: true,
      routingIntent: "single_channel",
      attentionHints: {
        requiresAction: true,
        urgency: "medium",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      contextPayload: {
        requestId: "req-2",
        requestCode: "CD34EF",
        sourceChannel: "telegram",
        conversationExternalId: "chat-123",
        actorExternalId: "user-2",
        actorDisplayName: "User Two",
        actorUsername: null,
        senderIdentifier: "User Two",
        guardianBindingChannel: "telegram",
        guardianResolutionSource: "source-channel-contact",
        previousMemberStatus: null,
        messagePreview: null,
      },
    });

    const dispatched = dispatchDecisionMock.mock.calls[0][1];
    expect(dispatched.selectedChannels).toContain("cadet");
    expect(dispatched.selectedChannels).toContain("telegram");
    // The floor's change is re-persisted alongside enforcement's.
    expect(updateDecisionMock).toHaveBeenCalledWith(
      "dec-ar-2",
      expect.objectContaining({
        selectedChannels: expect.arrayContaining(["cadet", "telegram"]),
      }),
    );
  });

  test("does not rescue suppressed non-access-request signals", async () => {
    evaluateSignalMock.mockResolvedValue({
      shouldNotify: false,
      selectedChannels: [],
      reasoningSummary: "LLM suppressed",
      renderedCopy: {},
      dedupeKey: "dedupe-bg-1",
      confidence: 0.9,
      fallbackUsed: false,
      persistedDecisionId: "dec-bg-1",
    });
    enforceRoutingIntentMock.mockImplementation((decision) => decision);

    await emitNotificationSignal({
      sourceEventName: "schedule.notify",
      sourceChannel: "scheduler",
      sourceContextId: "rem-2",
      attentionHints: {
        requiresAction: false,
        urgency: "medium",
        isAsyncBackground: true,
        visibleInSourceNow: false,
      },
      contextPayload: {},
    });

    // Suppression handling stays inside dispatchDecision — the floor must
    // not have rewritten the decision for a non-access-request signal.
    const dispatched = dispatchDecisionMock.mock.calls[0][1];
    expect(dispatched.shouldNotify).toBe(false);
    expect(dispatched.reasoningSummary).not.toContain("cadet forced");
  });
});

describe("high/critical urgency channel force", () => {
  function makeDecision(overrides: Record<string, unknown>) {
    return {
      shouldNotify: true,
      selectedChannels: ["telegram"],
      reasoningSummary: "LLM selected telegram only",
      renderedCopy: {},
      dedupeKey: "dedupe-urg-1",
      confidence: 0.9,
      fallbackUsed: false,
      persistedDecisionId: "dec-urg-1",
      ...overrides,
    };
  }

  function emitWithUrgency(urgency: "low" | "medium" | "high" | "critical") {
    return emitNotificationSignal({
      sourceEventName: "schedule.notify",
      sourceChannel: "scheduler",
      sourceContextId: "rem-urg-1",
      attentionHints: {
        requiresAction: true,
        urgency,
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      contextPayload: { reminderId: "rem-urg-1" },
    });
  }

  test("forces cadet and platform onto a high-urgency decision missing both", async () => {
    evaluateSignalMock.mockResolvedValue(makeDecision({}));

    const result = await emitWithUrgency("high");

    expect(result.dispatched).toBe(true);
    const dispatched = dispatchDecisionMock.mock.calls[0][1];
    expect(dispatched.selectedChannels).toContain("cadet");
    expect(dispatched.selectedChannels).toContain("platform");
    expect(dispatched.selectedChannels).toContain("telegram");
    expect(dispatched.reasoningSummary).toContain(
      "(cadet, platform forced: high urgency)",
    );
  });

  test("re-persists the stored decision with the force-added channels when routing enforcement is a no-op", async () => {
    evaluateSignalMock.mockResolvedValue(makeDecision({}));

    await emitWithUrgency("high");

    // The identity enforcement mock leaves the decision unchanged, so only
    // the urgency force-add differs from the evaluated decision. The stored
    // row must still be synced to the dispatched channels.
    expect(updateDecisionMock).toHaveBeenCalledTimes(1);
    expect(updateDecisionMock).toHaveBeenCalledWith("dec-urg-1", {
      selectedChannels: ["cadet", "telegram", "platform"],
      reasoningSummary:
        "LLM selected telegram only (cadet, platform forced: high urgency)",
      validationResults: {
        dedupeKey: "dedupe-urg-1",
        channelCount: 3,
        hasCopy: false,
      },
    });
  });

  test("forces only the missing channel when the other is already selected", async () => {
    evaluateSignalMock.mockResolvedValue(
      makeDecision({ selectedChannels: ["cadet"] }),
    );

    await emitWithUrgency("critical");

    const dispatched = dispatchDecisionMock.mock.calls[0][1];
    expect(dispatched.selectedChannels).toEqual(["cadet", "platform"]);
    expect(dispatched.reasoningSummary).toContain(
      "(platform forced: critical urgency)",
    );
  });

  test("leaves a high-urgency decision untouched when both channels are already selected", async () => {
    evaluateSignalMock.mockResolvedValue(
      makeDecision({ selectedChannels: ["cadet", "platform"] }),
    );

    await emitWithUrgency("high");

    const dispatched = dispatchDecisionMock.mock.calls[0][1];
    expect(dispatched.selectedChannels).toEqual(["cadet", "platform"]);
    expect(dispatched.reasoningSummary).not.toContain("forced");
    expect(updateDecisionMock).not.toHaveBeenCalled();
  });

  test("leaves medium and low urgency selections untouched", async () => {
    for (const urgency of ["medium", "low"] as const) {
      dispatchDecisionMock.mockClear();
      evaluateSignalMock.mockResolvedValue(makeDecision({}));

      await emitWithUrgency(urgency);

      const dispatched = dispatchDecisionMock.mock.calls[0][1];
      expect(dispatched.selectedChannels).toEqual(["telegram"]);
      expect(dispatched.reasoningSummary).not.toContain("forced");
    }
  });

  test("does not force channels when the decision suppresses the notification", async () => {
    evaluateSignalMock.mockResolvedValue(
      makeDecision({ shouldNotify: false, selectedChannels: [] }),
    );

    await emitWithUrgency("high");

    const dispatched = dispatchDecisionMock.mock.calls[0][1];
    expect(dispatched.shouldNotify).toBe(false);
    expect(dispatched.selectedChannels).toEqual([]);
    expect(dispatched.reasoningSummary).not.toContain("forced");
  });

  test("routing-intent enforcement runs after the force-add and can cap channels", async () => {
    evaluateSignalMock.mockResolvedValue(makeDecision({}));
    // single_channel enforcement caps the selection to the source channel.
    enforceRoutingIntentMock.mockImplementation((decision) => ({
      ...decision,
      selectedChannels: ["telegram"],
    }));

    await emitNotificationSignal({
      sourceEventName: "schedule.notify",
      sourceChannel: "scheduler",
      sourceContextId: "rem-urg-2",
      routingIntent: "single_channel",
      attentionHints: {
        requiresAction: true,
        urgency: "high",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      contextPayload: { reminderId: "rem-urg-2" },
    });

    // Enforcement sees the force-added channels...
    const enforcedInput = enforceRoutingIntentMock.mock.calls[0][0];
    expect(enforcedInput.selectedChannels).toEqual([
      "cadet",
      "telegram",
      "platform",
    ]);
    // ...and its cap wins over the force-add.
    const dispatched = dispatchDecisionMock.mock.calls[0][1];
    expect(dispatched.selectedChannels).toEqual(["telegram"]);
  });

  test("forces only cadet when the cloud client is not configured", async () => {
    isCloudClientConfiguredMock.mockResolvedValue(false);
    evaluateSignalMock.mockResolvedValue(makeDecision({}));

    await emitWithUrgency("high");

    const dispatched = dispatchDecisionMock.mock.calls[0][1];
    expect(dispatched.selectedChannels).toEqual(["cadet", "telegram"]);
    expect(dispatched.reasoningSummary).toContain(
      "(cadet forced: high urgency)",
    );
  });

  // Real single_channel enforcement caps to the source channel when it is
  // connected, else to the FIRST selected channel. The force-add prepends
  // cadet precisely so that fallback keeps the in-app banner; these tests
  // run the genuine enforcement to pin the interplay.
  describe("interplay with real single_channel enforcement", () => {
    beforeEach(() => {
      enforceRoutingIntentMock.mockImplementation(realEnforceRoutingIntent);
    });

    function emitHighUrgencySingleChannel(
      sourceChannel: "watcher" | "assistant_tool",
    ) {
      return emitNotificationSignal({
        sourceEventName: "watcher.notification",
        sourceChannel,
        sourceContextId: "watch-1",
        routingIntent: "single_channel",
        attentionHints: {
          requiresAction: true,
          urgency: "high",
          isAsyncBackground: false,
          visibleInSourceNow: false,
        },
        contextPayload: {},
      });
    }

    test("cadet survives the cap when the decision selected only cadet", async () => {
      evaluateSignalMock.mockResolvedValue(
        makeDecision({ selectedChannels: ["cadet"] }),
      );

      await emitHighUrgencySingleChannel("watcher");

      // Force-add appends platform: ["cadet", "platform"]. The source
      // channel is not connected, so the cap falls back to index 0.
      const dispatched = dispatchDecisionMock.mock.calls[0][1];
      expect(dispatched.selectedChannels).toEqual(["cadet"]);
    });

    test("the cap picks the prepended cadet when the decision selected another channel", async () => {
      evaluateSignalMock.mockResolvedValue(
        makeDecision({ selectedChannels: ["telegram"] }),
      );

      await emitHighUrgencySingleChannel("assistant_tool");

      // Force-add yields ["cadet", "telegram", "platform"]; the
      // non-connected source channel makes the cap take index 0.
      const dispatched = dispatchDecisionMock.mock.calls[0][1];
      expect(dispatched.selectedChannels).toEqual(["cadet"]);
    });
  });
});

describe("exclusive channelAllowlist policy", () => {
  function makeDecision(overrides: Record<string, unknown>) {
    return {
      shouldNotify: true,
      selectedChannels: ["telegram"],
      reasoningSummary: "LLM selected telegram only",
      renderedCopy: {},
      dedupeKey: "dedupe-allow-1",
      confidence: 0.9,
      fallbackUsed: false,
      persistedDecisionId: "dec-allow-1",
      ...overrides,
    };
  }

  test("skips urgent cadet and platform force", async () => {
    evaluateSignalMock.mockResolvedValue(
      makeDecision({ selectedChannels: ["cadet"] }),
    );

    const result = await emitNotificationSignal({
      sourceEventName: "user.send_notification",
      sourceChannel: "assistant_tool",
      sourceContextId: "cli-allowlist-1",
      attentionHints: {
        requiresAction: true,
        urgency: "critical",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      contextPayload: {
        requestedMessage: "telegram only",
        channelAllowlist: ["cadet"],
      },
    });

    expect(enforceRoutingIntentMock).not.toHaveBeenCalled();
    const dispatched = dispatchDecisionMock.mock.calls[0][1];
    expect(dispatched.selectedChannels).toEqual(["cadet"]);
    expect(dispatched.reasoningSummary).not.toContain("forced");
    expect(result.selectedChannels).toEqual(["cadet"]);
    expect(result.receiptClass).toBe("unknown");
  });

  test("replaces an LLM selection with the connected allowlist", async () => {
    evaluateSignalMock.mockResolvedValue(
      makeDecision({ selectedChannels: ["cadet", "telegram", "platform"] }),
    );

    await emitNotificationSignal({
      sourceEventName: "user.send_notification",
      sourceChannel: "assistant_tool",
      sourceContextId: "cli-allowlist-2",
      attentionHints: {
        requiresAction: true,
        urgency: "high",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      contextPayload: { channelAllowlist: ["cadet"] },
    });

    const dispatched = dispatchDecisionMock.mock.calls[0][1];
    expect(dispatched.selectedChannels).toEqual(["cadet"]);
    expect(dispatched.shouldNotify).toBe(true);
    expect(dispatched.reasoningSummary).toContain("channelAllowlist: cadet");
  });

  test("access-request floor still adds cadet when the allowlist omitted it", async () => {
    evaluateSignalMock.mockResolvedValue(
      makeDecision({ shouldNotify: false, selectedChannels: [] }),
    );

    await emitNotificationSignal<string>({
      sourceEventName: "ingress.access_request",
      sourceChannel: "telegram",
      sourceContextId: "access-req-allowlist-1",
      requiresConversation: true,
      attentionHints: {
        requiresAction: true,
        urgency: "high",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      contextPayload: {
        requestId: "req-allowlist-1",
        channelAllowlist: ["telegram"],
      },
    });

    const dispatched = dispatchDecisionMock.mock.calls[0][1];
    expect(dispatched.shouldNotify).toBe(true);
    expect(dispatched.selectedChannels).toContain("cadet");
    expect(dispatched.reasoningSummary).toContain(
      "cadet forced: decisionable access request",
    );
  });
});

describe("classifyNotificationReceipt", () => {
  test("reports provider_accepted when an external channel is sent", () => {
    expect(
      classifyNotificationReceipt([
        { channel: "telegram", destination: "chat-1", status: "sent" },
        { channel: "cadet", destination: "cadet", status: "sent" },
      ]),
    ).toBe("provider_accepted");
  });

  test("reports gateway_accepted when only platform is accepted", () => {
    expect(
      classifyNotificationReceipt([
        { channel: "platform", destination: "push", status: "pending" },
      ]),
    ).toBe("gateway_accepted");
  });

  test("does not claim client_os_posted from a cadet sent row", () => {
    expect(
      classifyNotificationReceipt([
        { channel: "cadet", destination: "cadet", status: "sent" },
      ]),
    ).toBe("unknown");
  });
});

function gatewayBinding(
  channelType: string,
  externalChatId: string,
): GuardianDelivery {
  return {
    channelType,
    contactId: "c1",
    address: "addr",
    externalChatId,
    status: "active",
  };
}

describe("getConnectedChannels gateway connectivity", () => {
  test("marks telegram connected from a gateway binding", async () => {
    deliverableChannels = ["telegram"];
    gatewayGuardians = [gatewayBinding("telegram", "123")];

    expect(await getConnectedChannels()).toContain("telegram");
  });

  test("marks telegram disconnected when the gateway is unreachable (null)", async () => {
    deliverableChannels = ["telegram"];
    gatewayGuardians = null;

    expect(await getConnectedChannels()).not.toContain("telegram");
  });

  test("marks telegram disconnected when the gateway has no binding", async () => {
    deliverableChannels = ["telegram"];
    gatewayGuardians = [];

    expect(await getConnectedChannels()).not.toContain("telegram");
  });

  test("only marks slack connected for D-prefixed (DM) chat IDs", async () => {
    deliverableChannels = ["slack"];
    gatewayGuardians = [gatewayBinding("slack", "C-public")];
    expect(await getConnectedChannels()).not.toContain("slack");

    gatewayGuardians = [gatewayBinding("slack", "D-dm")];
    expect(await getConnectedChannels()).toContain("slack");
  });

  test("marks discord connected from a verified guardian binding", async () => {
    deliverableChannels = ["discord"];
    gatewayGuardians = [gatewayBinding("discord", "999888777666555444")];
    expect(await getConnectedChannels()).toContain("discord");
  });

  test("marks discord disconnected when the gateway has no binding", async () => {
    deliverableChannels = ["discord"];
    gatewayGuardians = [];
    expect(await getConnectedChannels()).not.toContain("discord");
  });

  test("always reports cadet and platform connected", async () => {
    deliverableChannels = ["cadet", "platform"];
    gatewayGuardians = null;

    const connected = await getConnectedChannels();
    expect(connected).toContain("cadet");
    expect(connected).toContain("platform");
  });
});

/**
 * Regression tests for what a failed emit leaves behind in the events store.
 *
 * `createEvent` claims the producer's dedupe key as its first pipeline step.
 * A failure after that point releases the claim, so the retry is not
 * short-circuited as "deduplicated at event store level" by an emit that
 * never reached a verdict. A completed emit keeps its claim so real
 * duplicates still collapse.
 *
 * A failure that already reached a channel keeps its claim too: the retry
 * would broadcast under a fresh decision id, and delivery dedupe is keyed to
 * the decision, so every channel that already went out would go out twice.
 *
 * The events store, its DB, and the deterministic checks are the real ones;
 * only the decision engine, the dispatch step, and the adapter graph around
 * them are stubbed.
 */

describe("emitNotificationSignal dedupe claim on failure", () => {
  beforeAll(async () => {
    await initializeDb();
  });
  const DEDUPE_KEY = "schedule-definition-error:plugin:news/digest:2026-01-01";

  function emit() {
    const params: EmitSignalParams<string> = {
      sourceEventName: "schedule.definition_error",
      sourceChannel: "scheduler",
      sourceContextId: "plugin:news/digest",
      dedupeKey: DEDUPE_KEY,
      contextPayload: { pluginName: "news", scheduleName: "digest" },
      attentionHints: {
        requiresAction: false,
        urgency: "medium",
        isAsyncBackground: true,
        visibleInSourceNow: false,
      },
    };
    return emitNotificationSignal(params);
  }

  /**
   * Stub one dispatch as a broadcast that settles the given channels and then
   * throws on a later channel's prep. What already happened leaves the
   * broadcast through the results sink; the return value dies with the throw.
   */
  function throwAfterChannels(...settled: NotificationDeliveryResult[]): void {
    dispatchDecisionMock.mockImplementationOnce(
      async (
        _signal: unknown,
        _decision: unknown,
        _broadcaster: unknown,
        options,
      ) => {
        options?.resultsSink?.push(...settled);
        throw new Error("conversation pairing failed for a later channel");
      },
    );
  }

  beforeEach(() => {
    deliverableChannels = ["cadet"];
    isCloudClientConfiguredMock.mockResolvedValue(false);
    createEventMock.mockImplementation(createEvent);
    setEventDedupeKeyMock.mockImplementation(setEventDedupeKey);
    runDeterministicChecksMock.mockImplementation(runDeterministicChecks);
    evaluateSignalMock.mockResolvedValue({
      shouldNotify: true,
      selectedChannels: ["cadet"],
      reasoningSummary: "deliver",
      renderedCopy: {
        cadet: {
          title: "Plugin schedule error",
          body: "digest failed to load",
        },
      },
      dedupeKey: DEDUPE_KEY,
      confidence: 0.9,
      fallbackUsed: false,
    });
    getDb().delete(notificationEvents).run();
    dispatchDecisionMock.mockReset();
    dispatchDecisionMock.mockResolvedValue({
      dispatched: true,
      reason: "Dispatched to 1/1 channels",
      deliveryResults: [],
    });
  });

  test("a retry after a mid-pipeline failure dispatches", async () => {
    dispatchDecisionMock.mockRejectedValueOnce(new Error("transient outage"));

    const failed = await emit();
    expect(failed.pipelineFailed).toBe(true);
    expect(failed.dispatched).toBe(false);

    const retried = await emit();
    expect(retried.pipelineFailed).toBe(false);
    expect(retried.deduplicated).toBe(false);
    expect(retried.dispatched).toBe(true);

    // The failed attempt keeps its row for the audit trail; only its claim on
    // the dedupe key is released.
    const rows = getDb().select().from(notificationEvents).all();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === failed.signalId)?.dedupeKey).toBeNull();
    expect(rows.find((r) => r.id === retried.signalId)?.dedupeKey).toBe(
      DEDUPE_KEY,
    );
  });

  // "sent" is a completed channel delivery; "pending" is the cloud push
  // that passed its outcome deadline and is still in flight. Both are
  // side effects a retry would repeat.
  for (const status of ["sent", "pending"] as const) {
    test(`a failure after a ${status} channel keeps its dedupe key`, async () => {
      throwAfterChannels({
        channel: "cadet",
        destination: "cadet",
        status,
      });

      const partial = await emit();
      expect(partial.pipelineFailed).toBe(true);

      const retried = await emit();
      expect(retried.deduplicated).toBe(true);
      expect(retried.dispatched).toBe(false);
      expect(dispatchDecisionMock).toHaveBeenCalledTimes(1);

      const rows = getDb().select().from(notificationEvents).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.dedupeKey).toBe(DEDUPE_KEY);
    });
  }

  test("a failure after only skipped and failed channels releases its key", async () => {
    throwAfterChannels(
      { channel: "slack", destination: "slack", status: "skipped" },
      { channel: "telegram", destination: "telegram", status: "failed" },
    );

    const failed = await emit();
    expect(failed.pipelineFailed).toBe(true);

    const retried = await emit();
    expect(retried.deduplicated).toBe(false);
    expect(retried.dispatched).toBe(true);
  });

  test("a completed emit keeps its dedupe key, so a repeat is deduplicated", async () => {
    const first = await emit();
    expect(first.dispatched).toBe(true);

    const second = await emit();
    expect(second.deduplicated).toBe(true);
    expect(second.dispatched).toBe(false);
    expect(second.pipelineFailed).toBe(false);
    expect(dispatchDecisionMock).toHaveBeenCalledTimes(1);
  });
});
