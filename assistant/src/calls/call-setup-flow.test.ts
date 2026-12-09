import { describe, expect, test } from "bun:test";
import { beforeEach, mock } from "bun:test";

import type { TrustVerdict } from "@mycadet/gateway-client";
import { TrustClass } from "@mycadet/gateway-client";
import { z } from "zod";

import type { ChannelStatus } from "../contacts/types.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import {
  CallSetupFlow,
  type CallSetupFlowDeps,
  UnsupportedSetupFlowError,
} from "./call-setup-flow.js";
import { GuardianWaitHandle } from "./call-setup-flow.js";
import type {
  SetupFlowResult,
  SetupFlowState,
  SetupFlowTransport,
} from "./call-setup-flow-types.js";
import type { SetupOutcome, SetupResolved } from "./call-setup-router.js";
import type {
  GuardianWaitControllerDeps,
  GuardianWaitDisposeReason,
  GuardianWaitStartParams,
} from "./guardian-wait-controller.js";
import type { MediaStreamOutput } from "./media-stream-output.js";
import type { CallSession } from "./types.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CALL_SESSION_ID = "call-session-1";
const PHONE_NUMBER = "+15555550100";

function makeResolved(trustClass: TrustClass = "guardian"): SetupResolved {
  return {
    assistantId: "self",
    isInbound: true,
    otherPartyNumber: PHONE_NUMBER,
    actorTrust: {
      canonicalSenderId: PHONE_NUMBER,
      guardianBindingMatch: null,
      memberRecord: null,
      trustClass,
      actorMetadata: {
        identifier: PHONE_NUMBER,
        displayName: undefined,
        senderDisplayName: undefined,
        memberDisplayName: undefined,
        username: undefined,
        channel: "phone",
        trustStatus: trustClass,
      },
    },
  };
}

function createFakeTransport() {
  const spokenTokens: Array<{ token: string; last: boolean }> = [];
  const endReasons: Array<string | undefined> = [];
  const transport: SetupFlowTransport = {
    sendTextToken: (token, last) => {
      spokenTokens.push({ token, last });
    },
    endSession: (reason) => {
      endReasons.push(reason);
    },
    requiresPcmAudio: true,
  };
  return { transport, spokenTokens, endReasons };
}

function createFlow(overrides?: Partial<CallSetupFlowDeps>) {
  const fake = createFakeTransport();
  const spoken: string[] = [];
  const sessionUpdates: Array<Record<string, unknown>> = [];
  const events: Array<{
    eventType: string;
    payload?: Record<string, unknown>;
  }> = [];
  const results: SetupFlowResult[] = [];

  const deps: CallSetupFlowDeps = {
    speakSystemPrompt: async (text) => {
      spoken.push(text);
    },
    updateCallSession: (_id, updates) => {
      sessionUpdates.push(updates);
    },
    recordCallEvent: (_callSessionId, eventType, payload) => {
      events.push({ eventType, payload });
    },
    onComplete: (result) => {
      results.push(result);
    },
    ttsPlaybackDelayMs: 0,
    attemptInviteCodeRedemption: async () => ({
      outcome: "failure" as const,
      ttsMessage: "unused",
    }),
    resolveGuardianLabel: () => "Bob",
    resolveAssistantLabel: () => null,
    getCallSession: () => ({ conversationId: "conv-1" }),
    finalizeCall: () => {},
    fireCallTranscriptNotifier: () => {},
    resolveMidCallTrustContext: async () => ({
      sourceChannel: "phone" as const,
      trustClass: "trusted_contact" as const,
    }),
    ...overrides,
  };

  const flow = new CallSetupFlow(CALL_SESSION_ID, fake.transport, deps);
  return { flow, ...fake, spoken, sessionUpdates, events, results };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("CallSetupFlow", () => {
  describe("normal_call", () => {
    test("completes with proceed-initial-greeting carrying the resolved trust", async () => {
      const { flow, results, spoken, endReasons } = createFlow();
      const resolved = makeResolved("guardian");

      expect(flow.getState()).toBe("idle");
      await flow.start({ action: "normal_call", isInbound: true }, resolved);

      expect(flow.getState()).toBe("completed");
      expect(results).toHaveLength(1);
      const result = results[0];
      expect(result.kind).toBe("proceed-initial-greeting");
      if (result.kind !== "proceed-initial-greeting") {
        throw new Error("expected proceed-initial-greeting");
      }
      expect(result.assistantId).toBe("self");
      expect(result.trustContext.trustClass).toBe("guardian");
      expect(result.trustContext.sourceChannel).toBe("phone");
      expect(result.trustContext.requesterChatId).toBe(PHONE_NUMBER);

      // No speech and no teardown on the normal path.
      expect(spoken).toEqual([]);
      expect(endReasons).toEqual([]);
    });
  });

  describe("deny", () => {
    const denyOutcome: SetupOutcome = {
      action: "deny",
      message: "This number is not authorized to use this assistant.",
      logReason: "Inbound voice ACL: member policy deny",
    };

    test("records the ACL event, fails the session, speaks, and ends", async () => {
      const { flow, results, spoken, events, sessionUpdates, endReasons } =
        createFlow();
      const resolved = makeResolved("unknown");

      await flow.start(denyOutcome, resolved);

      expect(events).toEqual([
        {
          eventType: "inbound_acl_denied",
          payload: {
            from: PHONE_NUMBER,
            trustClass: "unknown",
            channelId: undefined,
            memberPolicy: undefined,
          },
        },
      ]);
      expect(sessionUpdates).toHaveLength(1);
      expect(sessionUpdates[0].status).toBe("failed");
      expect(sessionUpdates[0].lastError).toBe(denyOutcome.logReason);
      expect(sessionUpdates[0].endedAt).toBeNumber();

      expect(spoken).toEqual([denyOutcome.message]);
      expect(flow.getState()).toBe("completed");
      expect(results).toEqual([
        { kind: "ended", reason: denyOutcome.logReason },
      ]);

      // Session teardown fires after the playback delay, not inline.
      await sleep(0);
      expect(endReasons).toEqual([denyOutcome.logReason]);
    });

    test("delays endSession until the playback delay elapses", async () => {
      const { flow, endReasons } = createFlow({ ttsPlaybackDelayMs: 25 });

      await flow.start(denyOutcome, makeResolved("unknown"));

      expect(endReasons).toEqual([]);
      await sleep(40);
      expect(endReasons).toEqual([denyOutcome.logReason]);
    });
  });

  describe("unsupported actions", () => {
    test("throws UnsupportedSetupFlowError and stays idle", async () => {
      const { flow, results } = createFlow();

      await expect(
        flow.start({ action: "not_a_real_action" }, makeResolved("unknown")),
      ).rejects.toBeInstanceOf(UnsupportedSetupFlowError);

      expect(flow.getState()).toBe("idle");
      expect(results).toEqual([]);
    });
  });

  describe("lifecycle guards", () => {
    test("start() may only run once", async () => {
      const { flow } = createFlow();
      const resolved = makeResolved();

      await flow.start({ action: "normal_call", isInbound: true }, resolved);
      await expect(
        flow.start({ action: "normal_call", isInbound: true }, resolved),
      ).rejects.toThrow("may only be called once");
    });

    test("start() during an in-flight deny path throws", async () => {
      // The deny path awaits TTS before completing, so the flow is still
      // in `idle` state while the first start() is in flight.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { flow } = createFlow({ speakSystemPrompt: () => gate });
      const denyOutcome: SetupOutcome = {
        action: "deny",
        message: "Denied.",
        logReason: "test deny",
      };

      const first = flow.start(denyOutcome, makeResolved("unknown"));
      await expect(
        flow.start(denyOutcome, makeResolved("unknown")),
      ).rejects.toThrow("may only be called once");

      release();
      await first;
    });

    test("input methods are no-ops while idle and completed", async () => {
      const { flow, results, spoken } = createFlow();

      // Idle: inputs are swallowed.
      flow.pushDtmfDigit("1");
      flow.pushTranscriptFinal("hello");
      expect(flow.getState()).toBe("idle");

      await flow.start(
        { action: "normal_call", isInbound: true },
        makeResolved(),
      );

      // Completed: inputs are swallowed.
      flow.pushDtmfDigit("2");
      flow.pushTranscriptFinal("still here");
      expect(flow.getState()).toBe("completed");
      expect(results).toHaveLength(1);
      expect(spoken).toEqual([]);
    });
  });

  describe("type surfaces", () => {
    test("MediaStreamOutput is assignable to SetupFlowTransport", () => {
      // Compile-time assertion: the structural transport subset is
      // satisfied by the media-stream output adapter.
      const assertAssignable = (
        output: MediaStreamOutput,
      ): SetupFlowTransport => output;
      expect(assertAssignable).toBeInstanceOf(Function);
    });

    test("all SetupFlowResult variants are representable", () => {
      const trustContext: TrustContext = {
        sourceChannel: "phone",
        trustClass: "trusted_contact",
      };
      const variants: SetupFlowResult[] = [
        { kind: "proceed-initial-greeting", assistantId: "self", trustContext },
        {
          kind: "proceed-post-verification-greeting",
          assistantId: "self",
          trustContext,
        },
        { kind: "proceed-handoff-spoken", assistantId: "self", trustContext },
        { kind: "ended", reason: "test" },
      ];
      expect(variants.map((v) => v.kind)).toEqual([
        "proceed-initial-greeting",
        "proceed-post-verification-greeting",
        "proceed-handoff-spoken",
        "ended",
      ]);
    });

    test("all SetupFlowState values are representable", () => {
      const states: SetupFlowState[] = [
        "idle",
        "collecting_code",
        "capturing_name",
        "awaiting_guardian_decision",
        "completed",
      ];
      expect(states).toHaveLength(5);
    });
  });
});

/**
 * Unit tests for `resolveMidCallTrustContext` — the mid-setup trust
 * re-resolution used after verification/activation on a phone call.
 *
 * The gateway verdict is the sole trust source: a usable verdict (including
 * memberless unknown and memberful blocked/revoked) is consumed directly; an
 * unusable verdict (missing, failed, member-unresolvable, memberless guardian
 * claim) throws, and the flow's caller keeps the setup-time trust. Local
 * `resolveActorTrust` is never consulted.
 */

const FROM_NUMBER = "+15555550100";

// ── Module mocks ─────────────────────────────────────────────────────

// Verdict returned by the mocked gateway reader; null exercises the
// missing-verdict path.
let mockVerdict: TrustVerdict | null = null;

const realInboundTrustReader = {
  ...(await import("./inbound-trust-reader.js")),
};

// Records any (forbidden) fallback-path cache warms.
let guardianDeliveryFreshCalls = 0;
const realGuardianDeliveryReader = {
  ...(await import("../contacts/guardian-delivery-reader.js")),
};

// Local resolver stub: `resolveActorTrust` must never be consulted mid-call.
let localResolutions = 0;
const realActorTrustResolver = {
  ...(await import("../runtime/actor-trust-resolver.js")),
};

const { resolveMidCallTrustContext } = await import("./call-setup-flow.js");

beforeEach(() => {
  mockVerdict = null;
  guardianDeliveryFreshCalls = 0;
  localResolutions = 0;
});

// ── Tests ────────────────────────────────────────────────────────────

describe("resolveMidCallTrustContext", () => {
  test("usable guardian verdict re-resolves trust from the gateway verdict", async () => {
    // Guardian verdicts carry a same-channel member row — a memberless
    // guardian claim is contradictory and unusable (asserted below).
    mockVerdict = {
      trustClass: "guardian",
      canonicalSenderId: FROM_NUMBER,
      guardianExternalUserId: FROM_NUMBER,
      guardianPrincipalId: FROM_NUMBER,
      contactId: "ct_g",
      channelId: "ch_g",
      status: "active",
      policy: "allow",
    };

    const context = await resolveMidCallTrustContext("self", FROM_NUMBER);

    expect(localResolutions).toBe(0);
    expect(context.sourceChannel).toBe("phone");
    expect(context.trustClass).toBe("guardian");
    expect(context.guardianExternalUserId).toBe(FROM_NUMBER);
  });

  test("memberless guardian claim is contradictory and throws with no local fallback", async () => {
    mockVerdict = {
      trustClass: "guardian",
      canonicalSenderId: FROM_NUMBER,
      guardianExternalUserId: FROM_NUMBER,
      guardianPrincipalId: FROM_NUMBER,
    };

    await expect(
      resolveMidCallTrustContext("self", FROM_NUMBER),
    ).rejects.toThrow(/verdict unavailable/);
    expect(localResolutions).toBe(0);
  });

  test("usable trusted-contact member verdict is consumed directly", async () => {
    mockVerdict = {
      trustClass: "trusted_contact",
      canonicalSenderId: FROM_NUMBER,
      contactId: "ct_1",
      channelId: "ch_1",
      status: "active",
      policy: "allow",
    };

    const context = await resolveMidCallTrustContext("self", FROM_NUMBER);

    expect(localResolutions).toBe(0);
    expect(context.trustClass).toBe("trusted_contact");
    expect(context.memberStatus).toBe("active");
  });

  test("missing verdict throws (caller keeps setup-time trust) with no local fallback", async () => {
    mockVerdict = null;

    await expect(
      resolveMidCallTrustContext("self", FROM_NUMBER),
    ).rejects.toThrow(/verdict unavailable/);
    expect(localResolutions).toBe(0);
    expect(guardianDeliveryFreshCalls).toBe(0);
  });

  test("resolutionFailed verdict throws with no local fallback", async () => {
    mockVerdict = {
      trustClass: "unknown",
      canonicalSenderId: null,
      resolutionFailed: true,
    };

    await expect(
      resolveMidCallTrustContext("self", FROM_NUMBER),
    ).rejects.toThrow(/verdict unavailable/);
    expect(localResolutions).toBe(0);
    expect(guardianDeliveryFreshCalls).toBe(0);
  });

  test("member-claiming but unresolvable verdict throws with no local fallback", async () => {
    // Claims a member (contactId/channelId) but the ACL can't be reassembled
    // (missing status/policy) — the unusable condition.
    mockVerdict = {
      trustClass: "trusted_contact",
      canonicalSenderId: FROM_NUMBER,
      contactId: "ct_unusable",
      channelId: "ch_unusable",
    };

    await expect(
      resolveMidCallTrustContext("self", FROM_NUMBER),
    ).rejects.toThrow(/verdict unavailable/);
    expect(localResolutions).toBe(0);
  });

  test("memberless unknown verdict is consumed as unknown (gateway is authoritative)", async () => {
    mockVerdict = {
      trustClass: "unknown",
      canonicalSenderId: FROM_NUMBER,
    };

    const context = await resolveMidCallTrustContext("self", FROM_NUMBER);

    expect(localResolutions).toBe(0);
    expect(context.trustClass).toBe("unknown");
  });

  test("memberful blocked unknown verdict is honored (verdict path enforces blocked status)", async () => {
    // The gateway classifies a blocked member as trustClass "unknown" but
    // still carries contactId/channelId and the deny ACL. This memberful
    // unknown takes the verdict path so its blocked status is enforced.
    mockVerdict = {
      trustClass: "unknown",
      canonicalSenderId: FROM_NUMBER,
      contactId: "ct_blocked",
      channelId: "ch_blocked",
      status: "blocked",
      policy: "deny",
    };

    const context = await resolveMidCallTrustContext("self", FROM_NUMBER);

    expect(localResolutions).toBe(0);
    expect(context.memberStatus).toBe("blocked");
    expect(context.memberPolicy).toBe("deny");
  });

  test("memberful revoked unknown verdict is honored (verdict path enforces revoked status)", async () => {
    mockVerdict = {
      trustClass: "unknown",
      canonicalSenderId: FROM_NUMBER,
      contactId: "ct_revoked",
      channelId: "ch_revoked",
      status: "revoked",
      policy: "deny",
    };

    const context = await resolveMidCallTrustContext("self", FROM_NUMBER);

    expect(localResolutions).toBe(0);
    expect(context.memberStatus).toBe("revoked");
    expect(context.memberPolicy).toBe("deny");
  });
});

mock.module("./inbound-trust-reader.js", () => ({
  ...realInboundTrustReader,
  getPhoneCallerVerdict: async () => mockVerdict,
}));
mock.module("../contacts/guardian-delivery-reader.js", () => ({
  ...realGuardianDeliveryReader,
  getGuardianDeliveryFresh: async () => {
    guardianDeliveryFreshCalls += 1;
    return [];
  },
}));
mock.module("../runtime/actor-trust-resolver.js", () => ({
  ...realActorTrustResolver,
  resolveActorTrust: () => {
    localResolutions += 1;
    throw new Error(
      "resolveMidCallTrustContext must not call resolveActorTrust",
    );
  },
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TO_NUMBER = "+15555550101";
const REQUEST_ID = "canonical-req-1";
const CALLER_NAME = "John Smith";

const UPGRADED_TRUST: TrustContext = {
  sourceChannel: "phone",
  trustClass: "trusted_contact",
  requesterChatId: PHONE_NUMBER,
};

const nameCaptureOutcome: SetupOutcome = {
  action: "name_capture",
  assistantId: "self",
  fromNumber: PHONE_NUMBER,
};

function unverifiedOutcome(isGuardian: boolean): SetupOutcome {
  return {
    action: "unverified_caller",
    assistantId: "self",
    fromNumber: PHONE_NUMBER,
    displayName: "Sam Example",
    isGuardian,
  };
}

function makeNameCaptureResolved(
  trustClass: TrustClass = "unknown",
): SetupResolved {
  return {
    assistantId: "self",
    isInbound: true,
    otherPartyNumber: PHONE_NUMBER,
    actorTrust: {
      canonicalSenderId: PHONE_NUMBER,
      guardianBindingMatch: null,
      memberRecord: null,
      trustClass,
      actorMetadata: {
        identifier: PHONE_NUMBER,
        displayName: undefined,
        senderDisplayName: undefined,
        memberDisplayName: undefined,
        username: undefined,
        channel: "phone",
        trustStatus: trustClass,
      },
    },
  };
}

/**
 * A resolved context whose caller is a known member with the given channel
 * status — used to exercise the `previousMemberStatus` threading into the
 * guardian-notify call (a `revoked` caller reaches name capture when the phone
 * admission floor is inactive; see `routeSetup`).
 */
function makeResolvedWithMemberStatus(status: ChannelStatus): SetupResolved {
  const base = makeNameCaptureResolved(
    status === "revoked" || status === "blocked"
      ? "unknown"
      : "unverified_contact",
  );
  return {
    ...base,
    actorTrust: {
      ...base.actorTrust,
      memberRecord: {
        contact: {
          id: "contact-caller",
          displayName: "Sam Example",
          notes: null,
          createdAt: 0,
          updatedAt: 0,
          contactType: "human",
          userFile: null,
          channels: [],
        },
        channel: {
          id: "channel-caller",
          contactId: "contact-caller",
          type: "phone",
          address: PHONE_NUMBER,
          isPrimary: true,
          externalChatId: null,
          updatedAt: null,
          createdAt: 0,
        },
        status,
        policy: "allow",
        role: "contact",
      },
    },
  };
}

function makeSession(overrides?: Partial<CallSession>): CallSession {
  return {
    id: CALL_SESSION_ID,
    conversationId: "conv-1",
    provider: "twilio",
    providerCallSid: null,
    fromNumber: PHONE_NUMBER,
    toNumber: TO_NUMBER,
    task: null,
    status: "in_progress",
    callMode: null,
    verificationSessionId: null,
    inviteFriendName: null,
    inviteGuardianName: null,
    callerIdentityMode: null,
    callerIdentitySource: null,
    skipDisclosure: false,
    initiatedFromConversationId: null,
    startedAt: null,
    endedAt: null,
    lastError: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

/** Fake wait controller capturing the flow's wiring for the tests to drive. */
class FakeGuardianWait implements GuardianWaitHandle {
  startParams: GuardianWaitStartParams | null = null;
  transcripts: string[] = [];
  disposeReasons: GuardianWaitDisposeReason[] = [];

  constructor(readonly deps: GuardianWaitControllerDeps) {}

  start(params: GuardianWaitStartParams): void {
    this.startParams = params;
  }

  handleTranscript(text: string): void {
    this.transcripts.push(text);
  }

  dispose(reason: GuardianWaitDisposeReason = "teardown"): void {
    this.disposeReasons.push(reason);
  }
}

type NotifyParams = Parameters<
  NonNullable<CallSetupFlowDeps["notifyGuardianOfAccessRequest"]>
>[0];
type NotifyResult = Awaited<
  ReturnType<NonNullable<CallSetupFlowDeps["notifyGuardianOfAccessRequest"]>>
>;

function createNameCaptureFlow(opts?: {
  deps?: Partial<CallSetupFlowDeps>;
  notifyResult?: NotifyResult | Error;
}) {
  const endReasons: Array<string | undefined> = [];
  const transport: SetupFlowTransport = {
    sendTextToken: () => {},
    endSession: (reason) => {
      endReasons.push(reason);
    },
  };

  const spoken: string[] = [];
  const sessionUpdates: Array<Record<string, unknown>> = [];
  const events: Array<{
    eventType: string;
    payload?: Record<string, unknown>;
  }> = [];
  const results: SetupFlowResult[] = [];
  const notifyCalls: NotifyParams[] = [];
  const notified: Array<{
    conversationId: string;
    callSessionId: string;
    speaker: string;
    text: string;
  }> = [];
  const trustResolutions: Array<{ assistantId: string; fromNumber: string }> =
    [];
  const finalized: Array<{ callSessionId: string; conversationId: string }> =
    [];
  const waits: FakeGuardianWait[] = [];

  const session = makeSession();
  const notifyResult: NotifyResult | Error = opts?.notifyResult ?? {
    notified: true,
    created: true,
    requestId: REQUEST_ID,
  };

  const deps: CallSetupFlowDeps = {
    speakSystemPrompt: async (text) => {
      spoken.push(text);
    },
    updateCallSession: (_id, updates) => {
      sessionUpdates.push(updates);
    },
    recordCallEvent: (_callSessionId, eventType, payload) => {
      events.push({ eventType, payload });
    },
    onComplete: (result) => {
      results.push(result);
    },
    ttsPlaybackDelayMs: 0,
    getCallSession: () => session,
    finalizeCall: (callSessionId, conversationId) => {
      finalized.push({ callSessionId, conversationId });
    },
    fireCallTranscriptNotifier: (
      conversationId,
      callSessionId,
      speaker,
      text,
    ) => {
      notified.push({ conversationId, callSessionId, speaker, text });
    },
    resolveGuardianLabel: () => "Alex",
    resolveAssistantLabel: () => "Aria",
    notifyGuardianOfAccessRequest: async (params) => {
      notifyCalls.push(params);
      if (notifyResult instanceof Error) {
        throw notifyResult;
      }
      return notifyResult;
    },
    createGuardianWaitController: (_callSessionId, waitDeps) => {
      const wait = new FakeGuardianWait(waitDeps);
      waits.push(wait);
      return wait;
    },
    resolveMidCallTrustContext: async (assistantId, fromNumber) => {
      trustResolutions.push({ assistantId, fromNumber });
      return UPGRADED_TRUST;
    },
    nameCaptureTimeoutMs: 10_000,
    ...opts?.deps,
  };

  const flow = new CallSetupFlow(CALL_SESSION_ID, transport, deps);
  return {
    flow,
    endReasons,
    spoken,
    sessionUpdates,
    events,
    results,
    notifyCalls,
    notified,
    trustResolutions,
    finalized,
    waits,
  };
}

const sleepMs = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Start name capture and speak the caller's name, returning the fake wait. */
async function startWait(f: ReturnType<typeof createNameCaptureFlow>) {
  await f.flow.start(nameCaptureOutcome, makeNameCaptureResolved());
  f.flow.pushTranscriptFinal(CALLER_NAME);
  await sleepMs();
  const wait = f.waits[0];
  if (!wait) {
    throw new Error("expected a guardian wait controller to be created");
  }
  return wait;
}

function eventTypes(events: Array<{ eventType: string }>): string[] {
  return events.map((e) => e.eventType);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("CallSetupFlow name capture", () => {
  test("start records the started event, speaks the intro greeting, and captures the name", async () => {
    const f = createNameCaptureFlow();

    await f.flow.start(nameCaptureOutcome, makeNameCaptureResolved());

    expect(f.flow.getState()).toBe("capturing_name");
    expect(f.events).toEqual([
      {
        eventType: "inbound_acl_name_capture_started",
        payload: { from: PHONE_NUMBER, trustClass: "unknown" },
      },
    ]);
    expect(f.spoken).toEqual([
      "Hi, this is Aria, Alex's assistant. Sorry, I don't recognize this number. I'll let Alex know you called and see if I have permission to speak with you. Can I get your name?",
    ]);
  });

  test("intro greeting omits the assistant name when unavailable", async () => {
    const f = createNameCaptureFlow({
      deps: { resolveAssistantLabel: () => null },
    });

    await f.flow.start(nameCaptureOutcome, makeNameCaptureResolved());

    expect(f.spoken).toEqual([
      "Hi, this is Alex's assistant. Sorry, I don't recognize this number. I'll let Alex know you called and see if I have permission to speak with you. Can I get your name?",
    ]);
  });

  test("blank transcripts and DTMF are ignored while capturing the name", async () => {
    const f = createNameCaptureFlow();
    await f.flow.start(nameCaptureOutcome, makeNameCaptureResolved());

    f.flow.pushTranscriptFinal("   ");
    for (const digit of "123456") {
      f.flow.pushDtmfDigit(digit);
    }
    await sleepMs();

    expect(f.notifyCalls).toHaveLength(0);
    expect(f.flow.getState()).toBe("capturing_name");
  });

  test("the caller's name creates the access request and hands off to the wait controller", async () => {
    const f = createNameCaptureFlow();

    const wait = await startWait(f);

    expect(eventTypes(f.events)).toEqual([
      "inbound_acl_name_capture_started",
      "inbound_acl_name_captured",
    ]);
    expect(
      f.events.find((e) => e.eventType === "inbound_acl_name_captured")
        ?.payload,
    ).toEqual({ from: PHONE_NUMBER, callerName: CALLER_NAME });
    expect(f.notifyCalls).toEqual([
      {
        sourceChannel: "phone",
        conversationExternalId: PHONE_NUMBER,
        actorExternalId: PHONE_NUMBER,
        actorDisplayName: CALLER_NAME,
      },
    ]);
    expect(wait.startParams).toEqual({
      requestId: REQUEST_ID,
      assistantId: "self",
      fromNumber: PHONE_NUMBER,
      callerName: CALLER_NAME,
    });
    expect(f.flow.getState()).toBe("awaiting_guardian_decision");
  });

  test("wait-state utterances are routed to the controller", async () => {
    const f = createNameCaptureFlow();
    const wait = await startWait(f);

    f.flow.pushTranscriptFinal("hello are you still there");
    f.flow.pushTranscriptFinal("yes call me back please");

    expect(wait.transcripts).toEqual([
      "hello are you still there",
      "yes call me back please",
    ]);
    // Wait-state DTMF stays ignored.
    f.flow.pushDtmfDigit("5");
    expect(f.results).toHaveLength(0);
  });

  test("approval runs the activation continuation and completes with proceed-handoff-spoken", async () => {
    const f = createNameCaptureFlow();
    const wait = await startWait(f);

    await wait.deps.onApproved({
      requestId: REQUEST_ID,
      assistantId: "self",
      fromNumber: PHONE_NUMBER,
      callerName: CALLER_NAME,
      callbackOptIn: false,
    });

    expect(
      f.events.find((e) => e.eventType === "inbound_acl_access_approved")
        ?.payload,
    ).toEqual({
      from: PHONE_NUMBER,
      callerName: CALLER_NAME,
      requestId: REQUEST_ID,
    });
    expect(f.trustResolutions).toEqual([
      { assistantId: "self", fromNumber: PHONE_NUMBER },
    ]);
    expect(f.sessionUpdates).toContainEqual({ status: "in_progress" });

    const handoff = "Great! Alex said I can speak with you. How can I help?";
    expect(f.spoken).toContain(handoff);
    expect(
      f.events.find((e) => e.eventType === "assistant_spoke")?.payload,
    ).toEqual({ text: handoff });
    expect(f.notified).toEqual([
      {
        conversationId: "conv-1",
        callSessionId: CALL_SESSION_ID,
        speaker: "assistant",
        text: handoff,
      },
    ]);
    expect(eventTypes(f.events)).toContain(
      "inbound_acl_post_approval_handoff_spoken",
    );
    expect(f.results).toEqual([
      {
        kind: "proceed-handoff-spoken",
        assistantId: "self",
        trustContext: UPGRADED_TRUST,
        deferredTranscripts: undefined,
      },
    ]);
    expect(f.flow.hasFinalized()).toBe(false);
  });

  test("denial speaks the goodbye copy, fails the session, and ends", async () => {
    const f = createNameCaptureFlow();
    const wait = await startWait(f);

    await wait.deps.onDenied({
      requestId: REQUEST_ID,
      assistantId: "self",
      fromNumber: PHONE_NUMBER,
      callerName: CALLER_NAME,
      callbackOptIn: false,
    });

    expect(
      f.events.find((e) => e.eventType === "inbound_acl_access_denied")
        ?.payload,
    ).toEqual({ from: PHONE_NUMBER, requestId: REQUEST_ID });
    expect(f.sessionUpdates.at(-1)).toMatchObject({
      status: "failed",
      lastError: "Inbound voice ACL: guardian denied access request",
    });
    expect(f.spoken).toContain(
      "Sorry, Alex says I'm not allowed to speak with you. Goodbye.",
    );
    expect(f.results).toEqual([
      { kind: "ended", reason: "Access request denied" },
    ]);
    await sleepMs();
    expect(f.endReasons).toEqual(["Access request denied"]);
  });

  test("timeout without callback opt-in speaks the base copy and ends", async () => {
    const f = createNameCaptureFlow();
    const wait = await startWait(f);

    await wait.deps.onTimeout({
      requestId: REQUEST_ID,
      assistantId: "self",
      fromNumber: PHONE_NUMBER,
      callerName: CALLER_NAME,
      callbackOptIn: false,
    });

    expect(
      f.events.find((e) => e.eventType === "inbound_acl_access_timeout")
        ?.payload,
    ).toEqual({
      from: PHONE_NUMBER,
      requestId: REQUEST_ID,
      callbackOptIn: false,
    });
    expect(f.sessionUpdates.at(-1)).toMatchObject({
      status: "failed",
      lastError: "Inbound voice ACL: guardian approval wait timed out",
    });
    expect(f.spoken).toContain(
      "Sorry, I can't get ahold of Alex right now. I'll let them know you called.",
    );
    expect(f.results).toEqual([
      { kind: "ended", reason: "Access request timed out" },
    ]);
    await sleepMs();
    expect(f.endReasons).toEqual(["Access request timed out"]);
  });

  test("timeout with callback opt-in appends the callback note", async () => {
    const f = createNameCaptureFlow();
    const wait = await startWait(f);

    await wait.deps.onTimeout({
      requestId: REQUEST_ID,
      assistantId: "self",
      fromNumber: PHONE_NUMBER,
      callerName: CALLER_NAME,
      callbackOptIn: true,
    });

    expect(
      f.events.find((e) => e.eventType === "inbound_acl_access_timeout")
        ?.payload,
    ).toMatchObject({ callbackOptIn: true });
    expect(f.spoken).toContain(
      "Sorry, I can't get ahold of Alex right now. I'll let them know you called. I've noted that you'd like a callback — I'll pass that along to Alex.",
    );
    expect(f.results).toEqual([
      { kind: "ended", reason: "Access request timed out" },
    ]);
  });

  test("name-capture timeout fails the session, speaks the timeout copy, and ends", async () => {
    const f = createNameCaptureFlow({ deps: { nameCaptureTimeoutMs: 5 } });
    await f.flow.start(nameCaptureOutcome, makeNameCaptureResolved());

    await sleepMs(15);

    expect(
      f.events.find((e) => e.eventType === "inbound_acl_name_capture_timeout")
        ?.payload,
    ).toEqual({ from: PHONE_NUMBER });
    expect(f.sessionUpdates.at(-1)).toMatchObject({
      status: "failed",
      lastError: "Inbound voice ACL: name capture timed out",
    });
    expect(f.spoken).toContain(
      "Sorry, I didn't catch your name. Please try calling back. Goodbye.",
    );
    expect(f.results).toEqual([
      { kind: "ended", reason: "Name capture timed out" },
    ]);
    await sleepMs();
    expect(f.endReasons).toEqual(["Name capture timed out"]);
  });

  test("a name arriving after capture completes does not double-handle", async () => {
    const f = createNameCaptureFlow({ deps: { nameCaptureTimeoutMs: 5 } });
    await f.flow.start(nameCaptureOutcome, makeNameCaptureResolved());
    await sleepMs(15);
    expect(f.results).toHaveLength(1);

    f.flow.pushTranscriptFinal(CALLER_NAME);
    await sleepMs();

    expect(f.notifyCalls).toHaveLength(0);
    expect(f.results).toHaveLength(1);
  });

  test("access-request creation failure fails closed to the timeout copy", async () => {
    const f = createNameCaptureFlow({
      notifyResult: new Error("gateway down"),
    });
    await f.flow.start(nameCaptureOutcome, makeNameCaptureResolved());

    f.flow.pushTranscriptFinal(CALLER_NAME);
    await sleepMs();

    expect(f.waits).toHaveLength(0);
    expect(
      f.events.find((e) => e.eventType === "inbound_acl_access_timeout")
        ?.payload,
    ).toEqual({ from: PHONE_NUMBER, requestId: null, callbackOptIn: false });
    expect(f.spoken).toContain(
      "Sorry, I can't get ahold of Alex right now. I'll let them know you called.",
    );
    expect(f.results).toEqual([
      { kind: "ended", reason: "Access request timed out" },
    ]);
  });

  test("a notified:false result (no sender id) also fails closed", async () => {
    const f = createNameCaptureFlow({
      notifyResult: { notified: false, reason: "no_sender_id" },
    });
    await f.flow.start(nameCaptureOutcome, makeNameCaptureResolved());

    f.flow.pushTranscriptFinal(CALLER_NAME);
    await sleepMs();

    expect(f.waits).toHaveLength(0);
    expect(f.results).toEqual([
      { kind: "ended", reason: "Access request timed out" },
    ]);
  });

  test("a kept-out (revoked) caller reaching name capture is threaded + gets the denial copy", async () => {
    // A `revoked` caller (trustClass `unknown`, status `revoked`, not `blocked`)
    // reaches name capture when the phone admission floor is inactive — see
    // routeSetup. startNameCapture threads the caller's channel status as
    // `previousMemberStatus`, so the guardian-notify helper suppresses
    // (contact_kept_out) and the caller hears the denial copy, not the timeout
    // copy. Asserting the threaded param (not just the mocked reply) proves the
    // wiring is live, not defensive dead code.
    const f = createNameCaptureFlow({
      notifyResult: { notified: false, reason: "contact_kept_out" },
    });
    await f.flow.start(
      nameCaptureOutcome,
      makeResolvedWithMemberStatus("revoked"),
    );

    f.flow.pushTranscriptFinal(CALLER_NAME);
    await sleepMs();

    // The caller's durable status is threaded into the guardian-notify call.
    expect(f.notifyCalls).toHaveLength(1);
    expect(f.notifyCalls[0].previousMemberStatus).toBe("revoked");

    // And the caller gets the denial copy rather than the "I'll let them know"
    // timeout copy.
    expect(f.waits).toHaveLength(0);
    expect(
      f.events.find((e) => e.eventType === "inbound_acl_access_denied")
        ?.payload,
    ).toEqual({ from: PHONE_NUMBER, requestId: null });
    expect(f.spoken).toContain(
      "Sorry, Alex says I'm not allowed to speak with you. Goodbye.",
    );
    expect(f.results).toEqual([
      { kind: "ended", reason: "Access request denied" },
    ]);
  });

  describe("dispose", () => {
    test("disconnect mid-wait disposes the controller and never emits a result", async () => {
      const f = createNameCaptureFlow();
      const wait = await startWait(f);

      f.flow.dispose("transport_closed");

      expect(wait.disposeReasons).toEqual(["transport_closed"]);
      expect(f.flow.getState()).toBe("completed");
      expect(f.flow.hasFinalized()).toBe(false);
      expect(f.results).toHaveLength(0);

      // Idempotent, and late input is swallowed.
      f.flow.dispose("transport_closed");
      f.flow.pushTranscriptFinal("hello?");
      expect(wait.disposeReasons).toEqual(["transport_closed"]);
      expect(wait.transcripts).toEqual([]);
    });

    test("disconnect mid-capture clears the name-capture timer", async () => {
      const f = createNameCaptureFlow({ deps: { nameCaptureTimeoutMs: 5 } });
      await f.flow.start(nameCaptureOutcome, makeNameCaptureResolved());

      f.flow.dispose("transport_closed");
      await sleepMs(15);

      // No timeout copy, no terminal result, no session teardown after dispose.
      expect(
        eventTypes(f.events).includes("inbound_acl_name_capture_timeout"),
      ).toBe(false);
      expect(f.results).toHaveLength(0);
      expect(f.endReasons).toEqual([]);
    });

    test("dispose during access-request creation suppresses the fail-closed teardown", async () => {
      let releaseNotify!: (result: NotifyResult) => void;
      const gated = new Promise<NotifyResult>((resolve) => {
        releaseNotify = resolve;
      });
      const f = createNameCaptureFlow({
        deps: { notifyGuardianOfAccessRequest: () => gated },
      });
      await f.flow.start(nameCaptureOutcome, makeNameCaptureResolved());
      f.flow.pushTranscriptFinal(CALLER_NAME);
      await sleepMs();

      f.flow.dispose("transport_closed");
      releaseNotify({ notified: true, created: true, requestId: REQUEST_ID });
      await sleepMs();

      expect(f.waits).toHaveLength(0);
      expect(f.results).toHaveLength(0);
    });

    test("dispose during post-approval trust re-resolution suppresses the handoff", async () => {
      let releaseTrust!: (ctx: TrustContext) => void;
      const gated = new Promise<TrustContext>((resolve) => {
        releaseTrust = resolve;
      });
      const f = createNameCaptureFlow({
        deps: { resolveMidCallTrustContext: () => gated },
      });
      const wait = await startWait(f);

      const approval = wait.deps.onApproved({
        requestId: REQUEST_ID,
        assistantId: "self",
        fromNumber: PHONE_NUMBER,
        callerName: CALLER_NAME,
        callbackOptIn: false,
      });
      await sleepMs();

      // Caller hangs up while trust re-resolution is still in flight.
      f.flow.dispose("transport_closed");
      releaseTrust(UPGRADED_TRUST);
      await approval;

      // No synthetic handoff on the dead call: no speech, transcript
      // event, notifier delivery, or terminal result.
      expect(f.spoken).not.toContain(
        "Great! Alex said I can speak with you. How can I help?",
      );
      expect(eventTypes(f.events)).not.toContain("assistant_spoke");
      expect(eventTypes(f.events)).not.toContain(
        "inbound_acl_post_approval_handoff_spoken",
      );
      expect(f.notified).toEqual([]);
      expect(f.results).toHaveLength(0);
    });

    test("hasFinalized reports flow-side finalization so the close handler can skip", async () => {
      // Drive a sub-flow that finalizes inside the flow (invite failure).
      const f = createNameCaptureFlow({
        deps: {
          attemptInviteCodeRedemption: async () => ({
            outcome: "failure" as const,
            ttsMessage: "That code is not valid. Goodbye.",
          }),
        },
      });
      await f.flow.start(
        {
          action: "invite_redemption",
          assistantId: "self",
          fromNumber: PHONE_NUMBER,
          inviteeName: null,
        },
        makeNameCaptureResolved(),
      );
      for (const digit of "123456") {
        f.flow.pushDtmfDigit(digit);
      }
      await sleepMs();

      expect(f.finalized).toEqual([
        { callSessionId: CALL_SESSION_ID, conversationId: "conv-1" },
      ]);
      expect(f.flow.hasFinalized()).toBe(true);

      // A transport close after the flow finalized must not finalize again.
      f.flow.dispose("transport_closed");
      expect(f.finalized).toHaveLength(1);
    });
  });
});

describe("CallSetupFlow unverified caller", () => {
  test("guardian variant speaks the self-service verification guidance and ends", async () => {
    const f = createNameCaptureFlow();

    await f.flow.start(unverifiedOutcome(true), makeNameCaptureResolved());

    expect(f.events).toEqual([
      {
        eventType: "inbound_acl_unverified_caller",
        payload: { callSessionId: CALL_SESSION_ID, isGuardian: true },
      },
    ]);
    expect(f.sessionUpdates.at(-1)).toMatchObject({
      status: "failed",
      lastError: "Inbound voice ACL: caller channel unverified",
    });
    expect(f.spoken).toEqual([
      "This number is registered as Sam Example's phone but has not been verified yet. " +
        "To verify, open your assistant's contacts page, click Verify next to the phone channel, " +
        "and follow the prompts. Then call back once the verification session is active.",
    ]);
    expect(f.results).toEqual([
      { kind: "ended", reason: "Inbound voice ACL: caller channel unverified" },
    ]);
    await sleepMs();
    expect(f.endReasons).toEqual([
      "Inbound voice ACL: caller channel unverified",
    ]);
  });

  test("non-guardian variant directs the caller to the guardian", async () => {
    const f = createNameCaptureFlow();

    await f.flow.start(unverifiedOutcome(false), makeNameCaptureResolved());

    expect(f.spoken).toEqual([
      "This number is registered as Sam Example's phone but has not been verified yet. " +
        "Please reach out to the account guardian to start a new verification session, " +
        "then call back once the verification session is active.",
    ]);
    expect(f.results).toEqual([
      { kind: "ended", reason: "Inbound voice ACL: caller channel unverified" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CORRECT_CODE = "123456";

const VERIFICATION_TRUST: TrustContext = {
  sourceChannel: "phone",
  trustClass: "guardian",
  requesterChatId: PHONE_NUMBER,
};

function makeVerificationResolved(
  trustClass: TrustClass = "unknown",
  overrides?: Partial<SetupResolved>,
): SetupResolved {
  return {
    assistantId: "self",
    isInbound: true,
    otherPartyNumber: PHONE_NUMBER,
    actorTrust: {
      canonicalSenderId: PHONE_NUMBER,
      guardianBindingMatch: null,
      memberRecord: null,
      trustClass,
      actorMetadata: {
        identifier: PHONE_NUMBER,
        displayName: undefined,
        senderDisplayName: undefined,
        memberDisplayName: undefined,
        username: undefined,
        channel: "phone",
        trustStatus: trustClass,
      },
    },
    ...overrides,
  };
}

function makeVerificationSession(
  overrides?: Partial<CallSession>,
): CallSession {
  return {
    id: CALL_SESSION_ID,
    conversationId: "conv-1",
    provider: "twilio",
    providerCallSid: null,
    fromNumber: PHONE_NUMBER,
    toNumber: TO_NUMBER,
    task: null,
    status: "in_progress",
    callMode: null,
    verificationSessionId: null,
    inviteFriendName: null,
    inviteGuardianName: null,
    callerIdentityMode: null,
    callerIdentitySource: null,
    skipDisclosure: false,
    initiatedFromConversationId: "conv-origin",
    startedAt: null,
    endedAt: null,
    lastError: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

const inboundVerificationOutcome: SetupOutcome = {
  action: "verification",
  assistantId: "self",
  fromNumber: PHONE_NUMBER,
};

const outboundVerificationOutcome: SetupOutcome = {
  action: "outbound_verification",
  assistantId: "self",
  sessionId: "vs-1",
  toNumber: TO_NUMBER,
};

function calleeOutcome(maxAttempts = 3, codeLength = 4): SetupOutcome {
  return {
    action: "callee_verification",
    verificationConfig: { maxAttempts, codeLength },
  };
}

type AttemptParams = Parameters<
  NonNullable<CallSetupFlowDeps["attemptVerificationCode"]>
>[0];

/** Mirror of call-verification's attemptVerificationCode result contract. */
function fakeAttemptVerification(opts: {
  correctCode: string;
  verificationType?: "guardian" | "trusted_contact";
}): NonNullable<CallSetupFlowDeps["attemptVerificationCode"]> {
  return async (params) => {
    if (params.enteredCode === opts.correctCode) {
      return {
        outcome: "success",
        verificationType: opts.verificationType ?? "guardian",
        eventName: params.isOutbound
          ? "outbound_voice_verification_succeeded"
          : "voice_verification_succeeded",
      };
    }
    const attempts = params.verificationAttempts + 1;
    if (attempts >= params.verificationMaxAttempts) {
      return {
        outcome: "failure",
        eventName: params.isOutbound
          ? "outbound_voice_verification_failed"
          : "voice_verification_failed",
        ttsMessage: "Verification failed. Goodbye.",
        attempts,
      };
    }
    return {
      outcome: "retry",
      ttsMessage: "That code was incorrect. Please try again.",
      attempt: attempts,
      maxAttempts: params.verificationMaxAttempts,
    };
  };
}

function createVerificationFlow(opts?: {
  deps?: Partial<CallSetupFlowDeps>;
  session?: CallSession | null;
}) {
  const spokenTokens: Array<{ token: string; last: boolean }> = [];
  const endReasons: Array<string | undefined> = [];
  const transport: SetupFlowTransport = {
    sendTextToken: (token, last) => {
      spokenTokens.push({ token, last });
    },
    endSession: (reason) => {
      endReasons.push(reason);
    },
  };

  const spoken: string[] = [];
  const sessionUpdates: Array<Record<string, unknown>> = [];
  const events: Array<{
    eventType: string;
    payload?: Record<string, unknown>;
  }> = [];
  const results: SetupFlowResult[] = [];
  const attemptCalls: AttemptParams[] = [];
  const pointerMessages: Array<{
    conversationId: string;
    event: string;
    phoneNumber: string;
    extra?: Record<string, unknown>;
  }> = [];
  const addedMessages: Array<{
    conversationId: string;
    role: string;
    content: string;
    metadata?: Record<string, unknown>;
  }> = [];
  const finalized: Array<{ callSessionId: string; conversationId: string }> =
    [];
  const notified: Array<{
    conversationId: string;
    callSessionId: string;
    speaker: string;
    text: string;
  }> = [];
  const trustResolutions: Array<{ assistantId: string; fromNumber: string }> =
    [];

  const session =
    opts && "session" in opts ? opts.session! : makeVerificationSession();
  const attempt = fakeAttemptVerification({ correctCode: CORRECT_CODE });

  const deps: CallSetupFlowDeps = {
    speakSystemPrompt: async (text) => {
      spoken.push(text);
    },
    updateCallSession: (_id, updates) => {
      sessionUpdates.push(updates);
    },
    recordCallEvent: (_callSessionId, eventType, payload) => {
      events.push({ eventType, payload });
    },
    onComplete: (result) => {
      results.push(result);
    },
    ttsPlaybackDelayMs: 0,
    getCallSession: () => session,
    finalizeCall: (callSessionId, conversationId) => {
      finalized.push({ callSessionId, conversationId });
    },
    addMessage: async (conversationId, role, content, options) => {
      addedMessages.push({
        conversationId,
        role,
        content,
        metadata: options?.metadata,
      });
      return {
        id: "test-message",
        conversationId,
        role,
        content,
        createdAt: Date.now(),
        deduplicated: false,
      };
    },
    postPointerMessage: (
      conversationId: string,
      event: string,
      phoneNumber: string,
      extra?: Record<string, unknown>,
    ) => {
      pointerMessages.push({ conversationId, event, phoneNumber, extra });
    },
    fireCallTranscriptNotifier: (
      conversationId,
      callSessionId,
      speaker,
      text,
    ) => {
      notified.push({ conversationId, callSessionId, speaker, text });
    },
    resolveGuardianLabel: () => "Alex",
    resolveAssistantLabel: () => "Aria",
    attemptVerificationCode: async (params) => {
      attemptCalls.push(params);
      return attempt(params);
    },
    resolveMidCallTrustContext: async (assistantId, fromNumber) => {
      trustResolutions.push({ assistantId, fromNumber });
      return VERIFICATION_TRUST;
    },
    ...opts?.deps,
  };

  const flow = new CallSetupFlow(CALL_SESSION_ID, transport, deps);
  return {
    flow,
    endReasons,
    spoken,
    sessionUpdates,
    events,
    results,
    attemptCalls,
    pointerMessages,
    addedMessages,
    finalized,
    notified,
    trustResolutions,
  };
}

function pushCode(flow: CallSetupFlow, code: string): void {
  for (const digit of code) {
    flow.pushDtmfDigit(digit);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("CallSetupFlow verification sub-flows", () => {
  describe("inbound guardian verification", () => {
    test("start records the started event and prompts for the code", async () => {
      const { flow, events, spoken } = createVerificationFlow();

      await flow.start(inboundVerificationOutcome, makeVerificationResolved());

      expect(flow.getState()).toBe("collecting_code");
      expect(events).toEqual([
        {
          eventType: "voice_verification_started",
          payload: { assistantId: "self", maxAttempts: 3 },
        },
      ]);
      expect(spoken).toEqual([
        "Welcome. Please enter your six-digit verification code using your keypad, or speak the digits now.",
      ]);
    });

    test("correct DTMF code proceeds to initial greeting under re-resolved trust", async () => {
      const { flow, results, events, attemptCalls, trustResolutions } =
        createVerificationFlow();
      await flow.start(inboundVerificationOutcome, makeVerificationResolved());

      pushCode(flow, CORRECT_CODE);
      await sleepMs();

      expect(attemptCalls).toHaveLength(1);
      expect(attemptCalls[0]).toMatchObject({
        verificationFromNumber: PHONE_NUMBER,
        enteredCode: CORRECT_CODE,
        isOutbound: false,
        codeDigits: 6,
      });
      expect(eventTypes(events)).toContain("voice_verification_succeeded");
      expect(
        events.find((e) => e.eventType === "voice_verification_succeeded")
          ?.payload,
      ).toEqual({ verificationType: "guardian" });
      expect(trustResolutions).toEqual([
        { assistantId: "self", fromNumber: PHONE_NUMBER },
      ]);

      expect(flow.getState()).toBe("completed");
      expect(results).toEqual([
        {
          kind: "proceed-initial-greeting",
          assistantId: "self",
          trustContext: VERIFICATION_TRUST,
          deferredTranscripts: undefined,
        },
      ]);
    });

    test("spoken digits are parsed and verified", async () => {
      const { flow, results, attemptCalls } = createVerificationFlow();
      await flow.start(inboundVerificationOutcome, makeVerificationResolved());

      flow.pushTranscriptFinal("one two three four five six");
      await sleepMs();

      expect(attemptCalls[0]?.enteredCode).toBe(CORRECT_CODE);
      expect(results[0]?.kind).toBe("proceed-initial-greeting");
    });

    test("partial spoken digits re-prompt without attempting", async () => {
      const { flow, spoken, attemptCalls } = createVerificationFlow();
      await flow.start(inboundVerificationOutcome, makeVerificationResolved());

      flow.pushTranscriptFinal("one two three");
      await sleepMs();

      expect(attemptCalls).toHaveLength(0);
      expect(spoken).toContain(
        "I heard 3 digits. Please enter all 6 digits of your code.",
      );
      expect(flow.getState()).toBe("collecting_code");
    });

    test("wrong code under max attempts re-prompts, then a correct code proceeds", async () => {
      const { flow, results, spoken, attemptCalls } = createVerificationFlow();
      await flow.start(inboundVerificationOutcome, makeVerificationResolved());

      pushCode(flow, "000000");
      await sleepMs();

      expect(spoken).toContain("That code was incorrect. Please try again.");
      expect(flow.getState()).toBe("collecting_code");
      expect(results).toHaveLength(0);

      pushCode(flow, CORRECT_CODE);
      await sleepMs();

      // The retry attempt counter carries into the second validation call.
      expect(attemptCalls[1]?.verificationAttempts).toBe(1);
      expect(results[0]?.kind).toBe("proceed-initial-greeting");
    });

    test("exhausted attempts fail the session, finalize, speak goodbye, and end", async () => {
      const { flow, results, spoken, events, sessionUpdates, finalized } =
        createVerificationFlow();
      await flow.start(inboundVerificationOutcome, makeVerificationResolved());

      for (const code of ["000000", "111111", "222222"]) {
        pushCode(flow, code);
        await sleepMs();
      }

      expect(
        events.find((e) => e.eventType === "voice_verification_failed")
          ?.payload,
      ).toEqual({ attempts: 3 });
      expect(sessionUpdates.at(-1)).toMatchObject({
        status: "failed",
        lastError: "Guardian voice verification failed — max attempts exceeded",
      });
      expect(finalized).toEqual([
        { callSessionId: CALL_SESSION_ID, conversationId: "conv-1" },
      ]);
      expect(spoken).toContain("Verification failed. Goodbye.");
      expect(results).toEqual([
        { kind: "ended", reason: "Verification failed — challenge rejected" },
      ]);
    });

    test("further input after completion is ignored", async () => {
      const { flow, attemptCalls } = createVerificationFlow();
      await flow.start(inboundVerificationOutcome, makeVerificationResolved());

      pushCode(flow, CORRECT_CODE);
      await sleepMs();
      expect(flow.getState()).toBe("completed");

      pushCode(flow, CORRECT_CODE);
      flow.pushTranscriptFinal("one two three four five six");
      await sleepMs();
      expect(attemptCalls).toHaveLength(1);
    });

    test("trusted-contact success runs the activation continuation and hands off", async () => {
      const { flow, results, spoken, events, sessionUpdates, notified } =
        createVerificationFlow({
          deps: {
            attemptVerificationCode: fakeAttemptVerification({
              correctCode: CORRECT_CODE,
              verificationType: "trusted_contact",
            }),
          },
        });
      await flow.start(inboundVerificationOutcome, makeVerificationResolved());

      pushCode(flow, CORRECT_CODE);
      await sleepMs();

      const handoff = "Great! Alex said I can speak with you. How can I help?";
      expect(sessionUpdates).toContainEqual({ status: "in_progress" });
      expect(spoken).toContain(handoff);
      expect(
        events.find((e) => e.eventType === "assistant_spoke")?.payload,
      ).toEqual({ text: handoff });
      expect(notified).toEqual([
        {
          conversationId: "conv-1",
          callSessionId: CALL_SESSION_ID,
          speaker: "assistant",
          text: handoff,
        },
      ]);
      expect(results).toEqual([
        {
          kind: "proceed-handoff-spoken",
          assistantId: "self",
          trustContext: VERIFICATION_TRUST,
          deferredTranscripts: undefined,
        },
      ]);
    });

    test("a transcript arriving during trust re-resolution is deferred and rides the result", async () => {
      let releaseTrust!: (ctx: TrustContext) => void;
      const gated = new Promise<TrustContext>((resolve) => {
        releaseTrust = resolve;
      });
      const { flow, results, spoken } = createVerificationFlow({
        deps: { resolveMidCallTrustContext: () => gated },
      });
      await flow.start(inboundVerificationOutcome, makeVerificationResolved());

      pushCode(flow, CORRECT_CODE);
      await sleepMs();

      // Re-resolution is in flight — a final transcript must be buffered,
      // not treated as spoken digits and not answered under stale trust.
      expect(results).toHaveLength(0);
      flow.pushTranscriptFinal("hello are you there");
      await sleepMs();
      expect(results).toHaveLength(0);
      expect(spoken.some((t) => t.startsWith("I heard"))).toBe(false);

      releaseTrust(VERIFICATION_TRUST);
      await sleepMs();

      expect(results).toEqual([
        {
          kind: "proceed-initial-greeting",
          assistantId: "self",
          trustContext: VERIFICATION_TRUST,
          deferredTranscripts: ["hello are you there"],
        },
      ]);
    });

    test("trust re-resolution failure falls back to the setup-time trust", async () => {
      const { flow, results } = createVerificationFlow({
        deps: {
          resolveMidCallTrustContext: async () => {
            throw new Error("gateway blip");
          },
        },
      });
      await flow.start(
        inboundVerificationOutcome,
        makeVerificationResolved("guardian"),
      );

      pushCode(flow, CORRECT_CODE);
      await sleepMs();

      expect(results).toHaveLength(1);
      const result = results[0];
      if (result.kind !== "proceed-initial-greeting") {
        throw new Error("expected proceed-initial-greeting");
      }
      expect(result.trustContext.trustClass).toBe("guardian");
    });
  });

  describe("outbound guardian verification", () => {
    test("start records the started event and speaks the call intro", async () => {
      const { flow, events, spoken } = createVerificationFlow();

      await flow.start(
        outboundVerificationOutcome,
        makeVerificationResolved("unknown", {
          isInbound: false,
          otherPartyNumber: TO_NUMBER,
        }),
      );

      expect(flow.getState()).toBe("collecting_code");
      expect(events).toEqual([
        {
          eventType: "outbound_voice_verification_started",
          payload: {
            assistantId: "self",
            verificationSessionId: "vs-1",
            maxAttempts: 3,
          },
        },
      ]);
      expect(spoken).toHaveLength(1);
      expect(spoken[0]).toContain("guardian verification call");
      expect(spoken[0]).toContain("6-digit verification code");
    });

    test("success posts the succeeded pointer and proceeds to the post-verification greeting", async () => {
      const {
        flow,
        results,
        events,
        sessionUpdates,
        pointerMessages,
        attemptCalls,
        trustResolutions,
      } = createVerificationFlow();
      await flow.start(
        outboundVerificationOutcome,
        makeVerificationResolved("unknown", {
          isInbound: false,
          otherPartyNumber: TO_NUMBER,
        }),
      );

      pushCode(flow, CORRECT_CODE);
      await sleepMs();

      expect(attemptCalls[0]).toMatchObject({
        isOutbound: true,
        verificationFromNumber: TO_NUMBER,
      });
      expect(eventTypes(events)).toContain(
        "outbound_voice_verification_succeeded",
      );
      expect(pointerMessages).toEqual([
        {
          conversationId: "conv-origin",
          event: "verification_succeeded",
          phoneNumber: TO_NUMBER,
          extra: { channel: "phone" },
        },
      ]);
      expect(trustResolutions).toEqual([
        { assistantId: "self", fromNumber: TO_NUMBER },
      ]);
      expect(sessionUpdates).toContainEqual({ status: "in_progress" });
      expect(results).toEqual([
        {
          kind: "proceed-post-verification-greeting",
          assistantId: "self",
          trustContext: VERIFICATION_TRUST,
          deferredTranscripts: undefined,
        },
      ]);
    });

    test("exhausted attempts post the failed pointer, finalize, and end", async () => {
      const { flow, results, events, pointerMessages, finalized, endReasons } =
        createVerificationFlow();
      await flow.start(
        outboundVerificationOutcome,
        makeVerificationResolved("unknown", {
          isInbound: false,
          otherPartyNumber: TO_NUMBER,
        }),
      );

      for (const code of ["000000", "111111", "222222"]) {
        pushCode(flow, code);
        await sleepMs();
      }

      expect(
        events.find((e) => e.eventType === "outbound_voice_verification_failed")
          ?.payload,
      ).toEqual({ attempts: 3 });
      expect(pointerMessages).toEqual([
        {
          conversationId: "conv-origin",
          event: "verification_failed",
          phoneNumber: TO_NUMBER,
          extra: {
            channel: "phone",
            reason: "Max verification attempts exceeded",
          },
        },
      ]);
      expect(finalized).toEqual([
        { callSessionId: CALL_SESSION_ID, conversationId: "conv-1" },
      ]);
      expect(results).toEqual([
        { kind: "ended", reason: "Verification failed — challenge rejected" },
      ]);
      await sleepMs();
      expect(endReasons).toEqual(["Verification failed — challenge rejected"]);
    });
  });

  describe("callee verification", () => {
    const calleeResolved = () =>
      makeVerificationResolved("unknown", {
        isInbound: false,
        otherPartyNumber: TO_NUMBER,
      });

    /** Extract the generated code from the message posted to the origin conversation. */
    function postedCode(
      addedMessages: Array<{ content: string }>,
      codeLength: number,
    ): string {
      const text = z
        .array(z.looseObject({ text: z.string() }))
        .parse(JSON.parse(addedMessages[0].content))[0].text;
      const match = text.match(new RegExp(`(\\d{${codeLength}})$`));
      if (!match) {
        throw new Error(`No code found in posted message: ${text}`);
      }
      return match[1];
    }

    test("start posts the code to the origin conversation and prompts with spoken digits", async () => {
      const { flow, events, spoken, addedMessages } = createVerificationFlow();

      await flow.start(calleeOutcome(3, 4), calleeResolved());

      expect(flow.getState()).toBe("collecting_code");
      expect(events).toEqual([
        {
          eventType: "callee_verification_started",
          payload: { codeLength: 4, maxAttempts: 3 },
        },
      ]);

      expect(addedMessages).toHaveLength(1);
      expect(addedMessages[0].conversationId).toBe("conv-origin");
      expect(addedMessages[0].content).toContain(
        `Verification code for call to ${TO_NUMBER}:`,
      );
      const code = postedCode(addedMessages, 4);

      // The TTS prompt speaks the same code digit by digit.
      expect(spoken).toEqual([
        `Please enter the verification code: ${code.split("").join(". ")}.`,
      ]);
    });

    test("no code message is posted without an origin conversation", async () => {
      const { flow, addedMessages } = createVerificationFlow({
        session: makeVerificationSession({ initiatedFromConversationId: null }),
      });

      await flow.start(calleeOutcome(), calleeResolved());
      expect(addedMessages).toHaveLength(0);
    });

    test("correct DTMF code proceeds under the setup-time trust without re-resolution", async () => {
      const { flow, results, events, addedMessages, trustResolutions } =
        createVerificationFlow();
      await flow.start(calleeOutcome(3, 4), calleeResolved());
      const code = postedCode(addedMessages, 4);

      pushCode(flow, code);
      await sleepMs();

      expect(eventTypes(events)).toContain("callee_verification_succeeded");
      expect(trustResolutions).toEqual([]);
      expect(results).toHaveLength(1);
      const result = results[0];
      if (result.kind !== "proceed-initial-greeting") {
        throw new Error("expected proceed-initial-greeting");
      }
      expect(result.assistantId).toBe("self");
      expect(result.trustContext.trustClass).toBe("unknown");
      expect(result.trustContext.requesterChatId).toBe(TO_NUMBER);
    });

    test("speech is ignored — the callee flow is DTMF-only", async () => {
      const { flow, results, spoken, addedMessages } = createVerificationFlow();
      await flow.start(calleeOutcome(3, 4), calleeResolved());
      const code = postedCode(addedMessages, 4);
      const promptCount = spoken.length;

      // Speaking the correct code out loud must not verify or re-prompt.
      flow.pushTranscriptFinal(code.split("").join(" "));
      await sleepMs();

      expect(results).toHaveLength(0);
      expect(spoken).toHaveLength(promptCount);
      expect(flow.getState()).toBe("collecting_code");
    });

    test("a wrong code re-prompts, and a subsequent correct code succeeds", async () => {
      const { flow, results, spoken, addedMessages } = createVerificationFlow();
      await flow.start(calleeOutcome(3, 4), calleeResolved());
      const code = postedCode(addedMessages, 4);
      const wrong = code === "0000" ? "1111" : "0000";

      pushCode(flow, wrong);
      await sleepMs();
      expect(spoken).toContain("That code was incorrect. Please try again.");
      expect(results).toHaveLength(0);

      pushCode(flow, code);
      await sleepMs();
      expect(results[0]?.kind).toBe("proceed-initial-greeting");
    });

    test("max attempts fail the session, finalize, post the failed pointer, and end", async () => {
      const {
        flow,
        results,
        spoken,
        events,
        sessionUpdates,
        finalized,
        pointerMessages,
        endReasons,
        addedMessages,
      } = createVerificationFlow();
      await flow.start(calleeOutcome(2, 4), calleeResolved());
      const code = postedCode(addedMessages, 4);
      const wrong = code === "0000" ? "1111" : "0000";

      pushCode(flow, wrong);
      await sleepMs();
      pushCode(flow, wrong);
      await sleepMs();

      expect(
        events.find((e) => e.eventType === "callee_verification_failed")
          ?.payload,
      ).toEqual({ attempts: 2 });
      expect(sessionUpdates.at(-1)).toMatchObject({
        status: "failed",
        lastError: "Callee verification failed — max attempts exceeded",
      });
      expect(finalized).toEqual([
        { callSessionId: CALL_SESSION_ID, conversationId: "conv-1" },
      ]);
      expect(pointerMessages).toEqual([
        {
          conversationId: "conv-origin",
          event: "failed",
          phoneNumber: TO_NUMBER,
          extra: { reason: "Callee verification failed" },
        },
      ]);
      expect(spoken).toContain("Verification failed. Goodbye.");
      expect(results).toEqual([
        { kind: "ended", reason: "Verification failed" },
      ]);
      await sleepMs();
      expect(endReasons).toEqual(["Verification failed"]);
    });
  });

  describe("dep validation", () => {
    test("start throws a descriptive error when verification deps are missing", async () => {
      const { flow } = createVerificationFlow({
        deps: {
          getCallSession: undefined,
          finalizeCall: undefined,
          addMessage: undefined,
          postPointerMessage: undefined,
          fireCallTranscriptNotifier: undefined,
          resolveGuardianLabel: undefined,
          resolveAssistantLabel: undefined,
        },
      });

      expect(
        flow.start(inboundVerificationOutcome, makeVerificationResolved()),
      ).rejects.toThrow(/verification deps missing: getCallSession/);
    });
  });

  describe("in-flight submission guard", () => {
    test("a 12-digit DTMF burst fires exactly one validation attempt", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const attempt = fakeAttemptVerification({ correctCode: CORRECT_CODE });
      const calls: AttemptParams[] = [];
      const { flow, results } = createVerificationFlow({
        deps: {
          attemptVerificationCode: async (params) => {
            calls.push(params);
            await gate;
            return attempt(params);
          },
        },
      });
      await flow.start(inboundVerificationOutcome, makeVerificationResolved());

      // Duplicated DTMF burst: the correct code arrives twice back-to-back.
      pushCode(flow, CORRECT_CODE + CORRECT_CODE);
      await sleepMs();

      expect(calls).toHaveLength(1);
      expect(calls[0]?.enteredCode).toBe(CORRECT_CODE);

      release();
      await sleepMs();

      expect(calls).toHaveLength(1);
      expect(results).toHaveLength(1);
      expect(results[0]?.kind).toBe("proceed-initial-greeting");
    });

    test("a spoken code during a pending validation is dropped", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const attempt = fakeAttemptVerification({ correctCode: CORRECT_CODE });
      const calls: AttemptParams[] = [];
      const { flow, results } = createVerificationFlow({
        deps: {
          attemptVerificationCode: async (params) => {
            calls.push(params);
            await gate;
            return attempt(params);
          },
        },
      });
      await flow.start(inboundVerificationOutcome, makeVerificationResolved());

      pushCode(flow, CORRECT_CODE);
      await sleepMs();
      expect(calls).toHaveLength(1);

      // The same code re-spoken while the validation is pending must not
      // launch a second attempt.
      flow.pushTranscriptFinal("one two three four five six");
      await sleepMs();
      expect(calls).toHaveLength(1);

      release();
      await sleepMs();
      expect(calls).toHaveLength(1);
      expect(results).toHaveLength(1);
    });

    test("the attempt counter advances once per settled attempt", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const attempt = fakeAttemptVerification({ correctCode: CORRECT_CODE });
      const calls: AttemptParams[] = [];
      const { flow } = createVerificationFlow({
        deps: {
          attemptVerificationCode: async (params) => {
            calls.push(params);
            await gate;
            return attempt(params);
          },
        },
      });
      await flow.start(inboundVerificationOutcome, makeVerificationResolved());

      // Duplicated wrong code: only the first submission validates.
      pushCode(flow, "000000" + "000000");
      flow.pushTranscriptFinal("zero zero zero zero zero zero");
      await sleepMs();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.verificationAttempts).toBe(0);

      release();
      await sleepMs();

      // The next submission sees a counter advanced exactly once.
      pushCode(flow, "111111");
      await sleepMs();
      expect(calls).toHaveLength(2);
      expect(calls[1]?.verificationAttempts).toBe(1);
    });
  });
});
