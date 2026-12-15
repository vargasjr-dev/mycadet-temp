import { execSync } from "node:child_process";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { GuardianRequestWire } from "@mycadet/gateway-client";

import { createGuardianGatewaySim } from "../__tests__/guardian-gateway-sim.js";
import { initializeDb } from "../persistence/db-init.js";
import { serializeRequesterSignals } from "../runtime/introduction-policy.js";
import * as pendingInteractions from "../runtime/pending-interactions.js";
import { getObjectProperty } from "../util/object.js";
import { applyGuardianDecision } from "./guardian-decision-primitive.js";
import type {
  ActorContext,
  ResolverContext,
  ResolverDecision,
} from "./guardian-request-resolvers.js";
import {
  getResolver,
  introductionOutcomeForAction,
} from "./guardian-request-resolvers.js";

/**
 * Nothing a Discord access-request decision sends may land in the guild
 * channel the request came from.
 *
 * Two things travel on this path and both are meant for exactly one person: a
 * decision notice, and a 6-digit verification code. Discord has no ephemeral
 * message outside an interaction response, so anything posted back into the
 * room is readable by every member of the server. That makes the code the
 * sharper case: it is a live secret, and a `mint_outbound_session` is bound to
 * the requester's account, so publishing it hands anyone watching a ten-minute
 * window to spend it before the requester does.
 *
 * The assertions below are written as the failure shape rather than as
 * expected addresses. A test that checks "the notice went to the user id"
 * keeps passing when a *second* delivery is added that also posts to the
 * channel; a test that checks no delivery anywhere carries the guild channel
 * or the secret on a non-DM route does not.
 */

process.env.DISABLE_HTTP_AUTH = "true";

const emitSignalCalls: Array<Record<string, unknown>> = [];
mock.module("../notifications/emit-signal.js", () => ({
  emitNotificationSignal: async (params: Record<string, unknown>) => {
    emitSignalCalls.push(params);
    return {
      signalId: "mock-signal-id",
      deduplicated: false,
      dispatched: true,
      reason: "mock",
      deliveryResults: [],
    };
  },
}));

const deliverReplyCalls: Array<{
  url: string;
  payload: Record<string, unknown>;
}> = [];
mock.module("../runtime/gateway-client.js", () => ({
  deliverChannelReply: async (
    url: string,
    payload: Record<string, unknown>,
  ) => {
    deliverReplyCalls.push({ url, payload });
  },
}));

const withdrawCalls: Array<Record<string, unknown>> = [];
mock.module("./guardian-card-withdrawal.js", () => ({
  withdrawGuardianRequestCards: async (params: Record<string, unknown>) => {
    withdrawCalls.push(params);
  },
}));

const sim = createGuardianGatewaySim();
mock.module("../channels/gateway-guardian-requests.js", () => sim.module);

await initializeDb();

const TEST_PRINCIPAL_ID = "guardian-principal";

/** The public guild channel the request came from. */
const GUILD_CHANNEL = "700000000000000001";
/** The requester's own user snowflake. */
const REQUESTER = "900000000000000042";
/** The guardian's own user snowflake, when they decide from Discord. */
const GUARDIAN = "900000000000000007";

/**
 * The reply callback a Discord inbound carries: it addresses the guild
 * channel, which is precisely why a decision must not use it.
 */
const GUILD_REPLY_CALLBACK =
  "http://127.0.0.1:7830/deliver/discord?threadId=700000000000000055";

function resetState(): void {
  sim.reset();
  emitSignalCalls.length = 0;
  deliverReplyCalls.length = 0;
  withdrawCalls.length = 0;
}

function desktopGuardian(): ActorContext {
  return {
    actorPrincipalId: TEST_PRINCIPAL_ID,
    actorExternalUserId: undefined,
    channel: "cadet",
    guardianPrincipalId: TEST_PRINCIPAL_ID,
  };
}

/** A guardian who decided from Telegram about a Discord requester. */
function telegramGuardian(): ActorContext {
  return {
    actorPrincipalId: TEST_PRINCIPAL_ID,
    actorExternalUserId: "telegram-guardian-1",
    channel: "telegram",
    guardianPrincipalId: TEST_PRINCIPAL_ID,
  };
}

/** A guardian who decided by replying in the Discord guild channel. */
function discordGuardian(): ActorContext {
  return {
    actorPrincipalId: TEST_PRINCIPAL_ID,
    actorExternalUserId: GUARDIAN,
    channel: "discord",
    guardianPrincipalId: TEST_PRINCIPAL_ID,
  };
}

function makeDiscordAccessRequest() {
  return sim.seedRequest({
    kind: "access_request",
    sourceChannel: "discord",
    sourceConversationId: "access-req-conv",
    requesterExternalUserId: REQUESTER,
    requesterChatId: GUILD_CHANNEL,
    guardianPrincipalId: TEST_PRINCIPAL_ID,
    toolName: "ingress_access_request",
    requesterSignals: serializeRequesterSignals({ isStranger: true }),
    expiresAt: Date.now() + 60_000,
  });
}

/** Every chatId any delivery was addressed to. */
function deliveredChatIds(): string[] {
  return deliverReplyCalls.map((c) => String(c.payload.chatId ?? ""));
}

/**
 * Whether a delivery went out on a route that resolves to a DM.
 *
 * `dm=1` is the marker the Discord transport reads to treat `chatId` as a
 * recipient to open a DM with rather than a channel to post in, so a delivery
 * without it is a delivery into a room.
 */
function isDmRoute(url: string): boolean {
  return url.includes("dm=1");
}

describe("Discord access-request decisions stay out of the guild channel", () => {
  beforeEach(() => resetState());

  test("an on-channel approval never posts the code or the notice to the room", async () => {
    const req = makeDiscordAccessRequest();

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "verify_code",
      actorContext: discordGuardian(),
      channelDeliveryContext: {
        replyCallbackUrl: GUILD_REPLY_CALLBACK,
        guardianChatId: GUILD_CHANNEL,
        assistantId: "asst-test",
      },
    });

    expect(result.applied).toBe(true);
    const secret = sim.state.mintedSecret;
    expect(secret).toBeTruthy();

    // Nothing was addressed to the room.
    expect(deliveredChatIds()).not.toContain(GUILD_CHANNEL);

    // Nothing carrying the secret travelled on a non-DM route. This is the
    // assertion that fails if the in-band reply context is ever used again:
    // the guild callback carries no `dm=1`.
    for (const call of deliverReplyCalls) {
      const text = String(call.payload.text ?? "");
      if (text.includes(secret)) {
        expect(isDmRoute(call.url)).toBe(true);
      }
    }

    // The guardian who approved still gets their copy of the code. Without
    // this they would approve and never receive the thing they approved.
    const guardianCode = deliverReplyCalls.find(
      (c) =>
        c.payload.chatId === GUARDIAN &&
        String(c.payload.text ?? "").includes(secret),
    );
    expect(guardianCode).toBeDefined();
    expect(isDmRoute(guardianCode?.url ?? "")).toBe(true);

    // And the requester is told, on a DM route.
    const requesterNotice = deliverReplyCalls.find(
      (c) => c.payload.chatId === REQUESTER,
    );
    expect(requesterNotice).toBeDefined();
    expect(isDmRoute(requesterNotice?.url ?? "")).toBe(true);
  });

  test("a desktop approval reaches the requester rather than failing silently", async () => {
    // The regression the DM route introduced: the deliver URL says `dm=1`, so
    // passing the guild channel as chatId asks Discord to open a DM with a
    // channel. That call fails and the requester is never told.
    const req = makeDiscordAccessRequest();

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "verify_code",
      actorContext: desktopGuardian(),
    });

    expect(result.applied).toBe(true);
    expect(deliveredChatIds()).not.toContain(GUILD_CHANNEL);

    const requesterDelivery = deliverReplyCalls.find(
      (c) => c.payload.chatId === REQUESTER,
    );
    expect(requesterDelivery).toBeDefined();
    expect(isDmRoute(requesterDelivery?.url ?? "")).toBe(true);
  });

  test("an on-channel denial never posts to the room", async () => {
    const req = makeDiscordAccessRequest();

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "block",
      actorContext: discordGuardian(),
      channelDeliveryContext: {
        replyCallbackUrl: GUILD_REPLY_CALLBACK,
        guardianChatId: GUILD_CHANNEL,
        assistantId: "asst-test",
      },
    });

    expect(result.applied).toBe(true);
    expect(deliveredChatIds()).not.toContain(GUILD_CHANNEL);

    const requesterNotice = deliverReplyCalls.find(
      (c) => c.payload.chatId === REQUESTER,
    );
    expect(requesterNotice).toBeDefined();
    expect(isDmRoute(requesterNotice?.url ?? "")).toBe(true);
  });

  test("a guardian on another channel still gets their copy of the code", async () => {
    // The requester's route is suppressed because a Discord guild channel has
    // no one reader; the guardian's is not, because theirs is a private
    // Telegram chat. Suppressing both would leave the guardian with no
    // confirmation and no code, so the approval would read as a no-op.
    const req = makeDiscordAccessRequest();
    const TELEGRAM_CALLBACK = "http://127.0.0.1:7830/deliver/telegram";

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "verify_code",
      actorContext: telegramGuardian(),
      channelDeliveryContext: {
        replyCallbackUrl: TELEGRAM_CALLBACK,
        guardianChatId: "telegram-chat-1",
        assistantId: "asst-test",
      },
    });

    expect(result.applied).toBe(true);
    const secret = sim.state.mintedSecret;

    const guardianCode = deliverReplyCalls.find(
      (c) =>
        c.payload.chatId === "telegram-chat-1" &&
        String(c.payload.text ?? "").includes(secret),
    );
    expect(guardianCode).toBeDefined();
    // Their code goes to their own channel, never the requester's transport.
    expect(guardianCode?.url).toBe(TELEGRAM_CALLBACK);

    // The requester is still reached privately, on Discord's own route.
    const requesterDelivery = deliverReplyCalls.find(
      (c) => c.payload.chatId === REQUESTER,
    );
    expect(requesterDelivery).toBeDefined();
    expect(isDmRoute(requesterDelivery?.url ?? "")).toBe(true);
    expect(deliveredChatIds()).not.toContain(GUILD_CHANNEL);
  });

  test("the requester gets the code itself, now that a DM reply is heard", async () => {
    // The DM ingress lane lands with this change, so a code sent with "reply
    // with it here" can actually be answered. Before the lane existed the
    // requester got a courier notice instead, because a code they could not
    // spend is worse than one the guardian relays.
    const req = makeDiscordAccessRequest();

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "verify_code",
      actorContext: desktopGuardian(),
    });

    expect(result.applied).toBe(true);
    const secret = sim.state.mintedSecret;

    const codeToRequester = deliverReplyCalls.find(
      (c) =>
        c.payload.chatId === REQUESTER &&
        String(c.payload.text ?? "").includes(secret),
    );
    expect(codeToRequester).toBeDefined();
    // Still only ever on the DM route.
    expect(isDmRoute(codeToRequester?.url ?? "")).toBe(true);
    expect(deliveredChatIds()).not.toContain(GUILD_CHANNEL);
  });

  test("a denial still records the guardian-facing lifecycle signal", async () => {
    // The signal used to be gated on the in-band reply context, which the
    // per-reader suppression removes for Discord. Losing it would mean a
    // Discord denial left no record for the guardian at all.
    const req = makeDiscordAccessRequest();

    await applyGuardianDecision({
      requestId: req.id,
      action: "block",
      actorContext: discordGuardian(),
      channelDeliveryContext: {
        replyCallbackUrl: GUILD_REPLY_CALLBACK,
        guardianChatId: GUILD_CHANNEL,
        assistantId: "asst-test",
      },
    });

    const decisionSignals = emitSignalCalls.filter(
      (c) => c.sourceEventName === "ingress.trusted_contact.guardian_decision",
    );
    expect(decisionSignals).toHaveLength(1);
  });

  test("no Discord delivery is ever addressed to the originating conversation", async () => {
    // The umbrella invariant, swept across every decision this resolver takes,
    // so a newly added action cannot quietly reintroduce the leak.
    for (const action of [
      "verify_code",
      "block",
      "leave_unverified",
    ] as const) {
      resetState();
      const req = makeDiscordAccessRequest();

      await applyGuardianDecision({
        requestId: req.id,
        action,
        actorContext: discordGuardian(),
        channelDeliveryContext: {
          replyCallbackUrl: GUILD_REPLY_CALLBACK,
          guardianChatId: GUILD_CHANNEL,
          assistantId: "asst-test",
        },
      });

      expect(deliveredChatIds()).not.toContain(GUILD_CHANNEL);
      for (const call of deliverReplyCalls) {
        expect(isDmRoute(call.url)).toBe(true);
      }
    }
  });
});

/**
 * Tests for the ask_question branch of the `pending_question` guardian-request
 * resolver (`guardian-request-resolvers.ts`): a request without a
 * `callSessionId` resolves the parked in-memory `question` interaction via the
 * shared `resolvePendingQuestion` core, mapping the decision's answer-token /
 * free text / deny action onto a batch submission.
 */

const resolver = getResolver("pending_question");

const actor: ActorContext = {
  actorPrincipalId: "prin-guardian",
  actorExternalUserId: "tg-guardian",
  channel: "telegram",
  guardianPrincipalId: "prin-guardian",
};

function makeRequest(
  overrides: Partial<GuardianRequestWire> = {},
): GuardianRequestWire {
  return {
    id: "req-q1",
    kind: "pending_question",
    sourceType: "channel",
    sourceChannel: "telegram",
    sourceConversationId: "conv-1",
    requesterExternalUserId: "tg-guardian",
    requesterChatId: "chat-1",
    guardianExternalUserId: "tg-guardian",
    guardianPrincipalId: "prin-guardian",
    callSessionId: null,
    pendingQuestionId: null,
    questionText: "Which fruit?",
    requestCode: "ABC123",
    toolName: null,
    inputDigest: null,
    commandPreview: null,
    riskLevel: null,
    activityText: null,
    executionTarget: null,
    requesterSignals: null,
    requestTrigger: null,
    status: "approved",
    answerText: null,
    decidedByExternalUserId: null,
    decidedByPrincipalId: null,
    followupState: null,
    expiresAt: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function makeContext(
  decision: ResolverDecision,
  requestOverrides: Partial<GuardianRequestWire> = {},
): ResolverContext {
  return { request: makeRequest(requestOverrides), decision, actor };
}

/** Register a parked single-question interaction like QuestionPrompter does. */
function registerQuestion(
  requestId: string,
  options: string[],
  rpcResolve: (value: unknown) => void = () => {},
): void {
  pendingInteractions.register(requestId, {
    conversationId: "conv-1",
    kind: "question",
    rpcResolve,
    metadata: { orderedIds: ["q1"], optionsById: { q1: options } },
    questionDetails: {
      entries: [
        {
          id: "q1",
          question: "Which fruit?",
          options: options.map((id) => ({ id, label: id })),
        },
      ],
    },
  });
}

beforeEach(() => pendingInteractions.clear());
afterEach(() => pendingInteractions.clear());

describe("pending_question resolver — ask_question branch", () => {
  test("an answer-option token resolves the interaction with that option", async () => {
    const resolved: unknown[] = [];
    registerQuestion("req-q1", ["apple", "banana"], (v) => resolved.push(v));

    const result = await resolver!.resolve(
      makeContext({ action: "approve_once", userText: "answer_1" }),
    );

    expect(result).toEqual({ ok: true, applied: true });
    expect(getObjectProperty(resolved[0], "entries")).toEqual([
      { questionId: "q1", decision: "option", optionId: "banana" },
    ]);
    expect(pendingInteractions.get("req-q1")).toBeUndefined();
  });

  test("the skip token resolves the interaction as skipped", async () => {
    const resolved: unknown[] = [];
    registerQuestion("req-q1", ["apple", "banana"], (v) => resolved.push(v));

    const result = await resolver!.resolve(
      makeContext({ action: "reject", userText: "answer_skip" }),
    );

    expect(result).toEqual({ ok: true, applied: true });
    expect(getObjectProperty(resolved[0], "entries")).toEqual([
      { questionId: "q1", decision: "skipped" },
    ]);
  });

  test("free text resolves as a free_text answer", async () => {
    const resolved: unknown[] = [];
    registerQuestion("req-q1", ["apple", "banana"], (v) => resolved.push(v));

    const result = await resolver!.resolve(
      makeContext({ action: "approve_once", userText: "a ripe mango" }),
    );

    expect(result).toEqual({ ok: true, applied: true });
    expect(getObjectProperty(resolved[0], "entries")).toEqual([
      { questionId: "q1", decision: "free_text", text: "a ripe mango" },
    ]);
  });

  test("a deny decision with no text skips the question", async () => {
    const resolved: unknown[] = [];
    registerQuestion("req-q1", ["apple", "banana"], (v) => resolved.push(v));

    const result = await resolver!.resolve(makeContext({ action: "reject" }));

    expect(result).toEqual({ ok: true, applied: true });
    expect(getObjectProperty(resolved[0], "entries")).toEqual([
      { questionId: "q1", decision: "skipped" },
    ]);
  });

  test("an out-of-range option index fails without consuming the interaction", async () => {
    registerQuestion("req-q1", ["apple", "banana"]);

    const result = await resolver!.resolve(
      makeContext({ action: "approve_once", userText: "answer_9" }),
    );

    expect(result).toEqual({
      ok: false,
      reason: "question_option_index_out_of_range",
    });
    expect(pendingInteractions.get("req-q1")).toBeDefined();
  });

  test("a missing interaction reports no_pending_question_interaction", async () => {
    const result = await resolver!.resolve(
      makeContext({ action: "approve_once", userText: "answer_0" }),
    );

    expect(result).toEqual({
      ok: false,
      reason: "no_pending_question_interaction",
    });
  });

  test("a multi-question interaction is refused (cards are single-question)", async () => {
    pendingInteractions.register("req-q1", {
      conversationId: "conv-1",
      kind: "question",
      rpcResolve: () => {},
      metadata: {
        orderedIds: ["q1", "q2"],
        optionsById: { q1: ["a"], q2: ["b"] },
      },
    });

    const result = await resolver!.resolve(
      makeContext({ action: "approve_once", userText: "answer_0" }),
    );

    expect(result).toEqual({ ok: false, reason: "question_batch_not_single" });
    expect(pendingInteractions.get("req-q1")).toBeDefined();
  });
});

function makeAccessRequest(params: {
  sourceChannel?: string;
  signals?: { isBot?: boolean; isStranger?: boolean; isRestricted?: boolean };
}) {
  return sim.seedRequest({
    kind: "access_request",
    sourceChannel: params.sourceChannel ?? "slack",
    sourceConversationId: "access-req-conv",
    requesterExternalUserId: "U-REQUESTER",
    requesterChatId: "C-CHAT",
    guardianPrincipalId: TEST_PRINCIPAL_ID,
    toolName: "ingress_access_request",
    requesterSignals: params.signals
      ? serializeRequesterSignals(params.signals)
      : undefined,
    expiresAt: Date.now() + 60_000,
  });
}

function outcomesOfType(type: string): Array<Record<string, unknown>> {
  return sim.state.appliedOutcomes.filter((o) => o.type === type);
}

describe("introduction card decisions", () => {
  beforeEach(() => resetState());

  test("trust on a workspace member activates with verifiedVia manual", async () => {
    // Explicit positive signals: users.info resolved a regular member.
    const req = makeAccessRequest({
      sourceChannel: "slack",
      signals: { isStranger: false, isRestricted: false },
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "trust",
      actorContext: desktopGuardian(),
    });

    expect(result.applied).toBe(true);
    expect(sim.getRequest(req.id)?.status).toBe("approved");
    const activations = outcomesOfType("activate_member");
    expect(activations).toHaveLength(1);
    expect(activations[0].verifiedVia).toBe("manual");
    expect(outcomesOfType("mint_outbound_session")).toHaveLength(0);
  });

  // Regression (ladder honesty): trust-anyway on an external must record
  // inbound_channel_claim provenance — NOT the verified_handshake provenance
  // a code-verified contact carries.
  test("trust-anyway on an external records channel-claim provenance, not handshake", async () => {
    const req = makeAccessRequest({
      sourceChannel: "slack",
      signals: { isStranger: true },
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "trust",
      actorContext: desktopGuardian(),
    });

    expect(result.applied).toBe(true);
    const activations = outcomesOfType("activate_member");
    expect(activations).toHaveLength(1);
    expect(activations[0].verifiedVia).toBe("manual_channel_claim");
    expect(activations[0].verifiedVia).not.toBe("challenge");
    // No verification session — direct trust never mints a handshake.
    expect(outcomesOfType("mint_outbound_session")).toHaveLength(0);
  });

  test("verify_code on an external mints a verification session atomically", async () => {
    const req = makeAccessRequest({
      sourceChannel: "slack",
      signals: { isStranger: true },
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "verify_code",
      actorContext: desktopGuardian(),
    });

    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }
    const mints = outcomesOfType("mint_outbound_session");
    expect(mints).toHaveLength(1);
    expect(mints[0]).toMatchObject({
      channel: "slack",
      expectedExternalUserId: "U-REQUESTER",
      expectedChatId: "C-CHAT",
      identityBindingStatus: "bound",
      // The person, not the room. Slack delivers to a user id, and the room
      // may hold an audience the code was never meant for. `expectedChatId`
      // still carries the room because that is where the conversation is;
      // with both identity fields set the consume path requires the user
      // match, so the room is not a credential.
      destinationAddress: "U-REQUESTER",
      verificationPurpose: "trusted_contact",
    });
    expect(outcomesOfType("activate_member")).toHaveLength(0);
    // The desktop guardian receives the minted secret inline.
    expect(result.resolverReplyText).toContain(sim.state.mintedSecret);
  });

  test("handshake approval on a bot is coerced to direct trust (JARVIS-774)", async () => {
    for (const action of ["approve_once", "verify_code"] as const) {
      resetState();
      const req = makeAccessRequest({
        sourceChannel: "slack",
        signals: { isBot: true, isStranger: false, isRestricted: false },
      });

      const result = await applyGuardianDecision({
        requestId: req.id,
        action,
        actorContext: desktopGuardian(),
      });

      expect(result.applied).toBe(true);
      expect(outcomesOfType("mint_outbound_session")).toHaveLength(0);
      const activations = outcomesOfType("activate_member");
      expect(activations).toHaveLength(1);
      // A Slack workspace bot is workspace-vouched → manual provenance.
      expect(activations[0].verifiedVia).toBe("manual");
    }
  });

  test("handshake approval on an email sender is coerced to direct trust", async () => {
    for (const action of ["approve_once", "verify_code"] as const) {
      resetState();
      const req = makeAccessRequest({ sourceChannel: "email" });

      const result = await applyGuardianDecision({
        requestId: req.id,
        action,
        actorContext: desktopGuardian(),
      });

      expect(result.applied).toBe(true);
      // No code is minted: email has no route to deliver one to the sender.
      expect(outcomesOfType("mint_outbound_session")).toHaveLength(0);
      const activations = outcomesOfType("activate_member");
      expect(activations).toHaveLength(1);
      expect(activations[0].sourceChannel).toBe("email");
      expect(activations[0].verifiedVia).toBe("manual_channel_claim");
      // The reported and projected outcome is the trust that was applied.
      expect(result.applied && result.decidedAction).toBe("trust");
    }
  });

  test("leave_unverified persists the sender as unverified and is silent (legacy reject path)", async () => {
    for (const action of ["leave_unverified", "reject"] as const) {
      resetState();
      const req = makeAccessRequest({ sourceChannel: "slack" });

      const result = await applyGuardianDecision({
        requestId: req.id,
        action,
        actorContext: desktopGuardian(),
      });

      expect(result.applied).toBe(true);
      if (!result.applied) {
        continue;
      }
      // The primitive returns the resolved outcome so a caller completing the
      // card optimistically (the in-app path) renders the park, not a denial.
      expect(result.decidedAction).toBe("leave_unverified");
      expect(sim.getRequest(req.id)?.status).toBe("denied");
      expect(outcomesOfType("seed_unverified")).toHaveLength(1);
      expect(outcomesOfType("block")).toHaveLength(0);
      expect(outcomesOfType("activate_member")).toHaveLength(0);
      // Silent park (docs/trusted-contact-access.md): leave-unverified never
      // sends the requester a notice — they only learn if they message again.
      expect(deliverReplyCalls).toHaveLength(0);
      // The card projection reflects the resolved OUTCOME, not the raw button:
      // a generic `reject` parks the contact just like `leave_unverified`, so
      // the resolved card must read the neutral park — never "Denied".
      expect(withdrawCalls).toHaveLength(1);
      expect(withdrawCalls[0].decidedAction).toBe("leave_unverified");
    }
  });

  test("block revokes the sender's channel and resolves to denied", async () => {
    const req = makeAccessRequest({ sourceChannel: "slack" });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "block",
      actorContext: desktopGuardian(),
    });

    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }
    // Block stays an active denial in the returned outcome too.
    expect(result.decidedAction).toBe("block");
    expect(sim.getRequest(req.id)?.status).toBe("denied");
    const blocks = outcomesOfType("block");
    expect(blocks).toHaveLength(1);
    expect(blocks[0].externalUserId).toBe("U-REQUESTER");
    expect(blocks[0].reason).toBe("introduction_block");
    expect(outcomesOfType("seed_unverified")).toHaveLength(0);
    // Unlike leave-unverified, block DOES notify the requester with the decline
    // notice (the block itself is not revealed).
    const declineNotices = deliverReplyCalls.filter(
      (c) =>
        typeof c.payload.text === "string" &&
        c.payload.text.includes("Your access request was declined."),
    );
    expect(declineNotices).toHaveLength(1);
    // The terminal decision projects onto the delivered cards, and block stays
    // an active denial on the card — never normalized to a park.
    expect(withdrawCalls).toHaveLength(1);
    expect(withdrawCalls[0].decidedAction).toBe("block");
  });

  test("block persist failure leaves the request pending and retryable (fail closed)", async () => {
    sim.state.outcomeError = new Error("gateway block write failed");
    const req = makeAccessRequest({ sourceChannel: "slack" });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "block",
      actorContext: desktopGuardian(),
    });

    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }
    expect(result.resolverFailed).toBe(true);
    expect(result.resolverFailureReason).toBe("block_persist_failed");
    // The gateway transaction rolled back: no `denied` row ever existed to
    // suppress re-prompts without the revoke landing.
    expect(sim.getRequest(req.id)?.status).toBe("pending");
    // The pending request keeps its cards — withdrawing them would strip
    // the guardian's only button path to retry.
    expect(withdrawCalls).toHaveLength(0);
  });

  test("trust activation failure leaves the request pending and retryable (fail closed)", async () => {
    sim.state.outcomeError = new Error("gateway refused the activation");
    const req = makeAccessRequest({ sourceChannel: "slack" });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "trust",
      actorContext: desktopGuardian(),
    });

    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }
    expect(result.resolverFailed).toBe(true);
    expect(result.resolverFailureReason).toBe("trust_activation_failed");
    // Nothing committed: the sender is not trusted and the request stays
    // decidable.
    expect(sim.getRequest(req.id)?.status).toBe("pending");
    expect(withdrawCalls).toHaveLength(0);
  });

  test("block without a channel identity aborts before any status write", async () => {
    const req = sim.seedRequest({
      kind: "access_request",
      sourceChannel: "cadet",
      sourceConversationId: "access-req-conv",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "block",
      actorContext: desktopGuardian(),
    });

    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }
    expect(result.resolverFailed).toBe(true);
    expect(result.resolverFailureReason).toBe("block_missing_channel_identity");
    // No decide was ever attempted.
    expect(sim.state.decideCalls).toHaveLength(0);
    expect(sim.getRequest(req.id)?.status).toBe("pending");
  });

  test("introduction actions are rejected for non-access-request kinds", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceChannel: "telegram",
      sourceConversationId: "conv-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      inputDigest: "sha256:abc",
      expiresAt: Date.now() + 60_000,
    });

    for (const action of [
      "trust",
      "verify_code",
      "leave_unverified",
      "block",
    ] as const) {
      const result = await applyGuardianDecision({
        requestId: req.id,
        action,
        actorContext: desktopGuardian(),
      });
      expect(result.applied).toBe(false);
      if (result.applied) {
        continue;
      }
      expect(result.reason).toBe("invalid_action");
    }
    // The request is untouched by the rejected actions.
    expect(sim.getRequest(req.id)?.status).toBe("pending");
  });
});

describe("introductionOutcomeForAction", () => {
  const slackStranger = {
    sourceChannel: "slack",
    requesterSignals: serializeRequesterSignals({ isStranger: true }) ?? null,
  };

  test("folds the generic decision pair onto the introduction outcomes", () => {
    // `reject` and `leave_unverified` both park the contact at `unverified`;
    // `approve_once` starts the handshake. Introduction actions map to
    // themselves. Callers that must present the resolved outcome (the card
    // projection) rely on this so a `reject` park never reads as "Denied".
    const outcome = (
      action: Parameters<typeof introductionOutcomeForAction>[1],
    ) => introductionOutcomeForAction(slackStranger, action);
    expect(outcome("reject")).toBe("leave_unverified");
    expect(outcome("leave_unverified")).toBe("leave_unverified");
    expect(outcome("approve_once")).toBe("verify_code");
    expect(outcome("verify_code")).toBe("verify_code");
    expect(outcome("trust")).toBe("trust");
    expect(outcome("block")).toBe("block");
  });

  test("a handshake approval resolves to trust where the handshake cannot complete", () => {
    const email = { sourceChannel: "email", requesterSignals: null };
    const bot = {
      sourceChannel: "slack",
      requesterSignals: serializeRequesterSignals({ isBot: true }) ?? null,
    };
    for (const request of [email, bot]) {
      expect(introductionOutcomeForAction(request, "approve_once")).toBe(
        "trust",
      );
      expect(introductionOutcomeForAction(request, "verify_code")).toBe(
        "trust",
      );
    }
  });
});

/**
 * Guard test: `isTrusted` must not appear in production code.
 *
 * The authorization model was migrated from a boolean `isTrusted` flag to
 * principal-based authorization (`guardianPrincipalId` matching). This guard
 * ensures the legacy pattern is never reintroduced in production source files.
 *
 * The invariant: `actor.guardianPrincipalId === request.guardianPrincipalId`
 * (with cross-channel fallback via the cadet canonical principal).
 *
 * Allowed exceptions:
 *   - Variable names like `isTrustedActor` or `isTrustedContact` that refer
 *     to trust-class checks (e.g. `trustClass === 'guardian'`), NOT to a
 *     boolean `isTrusted` property on ActorContext.
 *   - Test files (__tests__/) — may reference `isTrusted` in test descriptions
 *     or comments about the migration.
 */

const repoRoot = resolve(__dirname, "..", "..", "..");

describe("isTrusted guard", () => {
  test("isTrusted property must not exist in production ActorContext usage", () => {
    // Search for `isTrusted` used as a property (e.g., `.isTrusted`, `isTrusted:`,
    // `isTrusted =`) in production TypeScript files, excluding tests, node_modules,
    // and the allowed trust-class variable pattern.
    const raw = execSync(
      [
        'grep -rn "isTrusted" assistant/src/ --include="*.ts"',
        'grep -v "__tests__"',
        'grep -v "node_modules"',
        'grep -v "guardian-request-resolvers.test.ts"',
      ].join(" | ") + " || true",
      { encoding: "utf-8", cwd: repoRoot },
    );

    // Filter in JS: strip allowed token names from each line, then check if
    // `isTrusted` still appears. This avoids the grep -v approach which could
    // mask forbidden usage on lines that also contain allowed tokens.
    const ALLOWED_TOKENS = [
      "isTrustedActor",
      "isTrustedContact",
      "isTrustedTrustClass",
    ];
    const offending = raw
      .trim()
      .split("\n")
      .filter((line) => {
        if (!line) {
          return false;
        }
        let stripped = line;
        for (const token of ALLOWED_TOKENS) {
          stripped = stripped.replaceAll(token, "");
        }
        return stripped.includes("isTrusted");
      });

    if (offending.length > 0) {
      throw new Error(
        "Found `isTrusted` references in production code. Authorization must use " +
          "`guardianPrincipalId` matching instead. Offending lines:\n" +
          offending.join("\n"),
      );
    }
  });

  test("ActorContext interface must not declare isTrusted field", () => {
    // Verify the ActorContext type definition does not include isTrusted
    const result = execSync(
      [
        'grep -n "isTrusted" assistant/src/approvals/guardian-request-resolvers.ts',
        "true",
      ].join(" || "),
      { encoding: "utf-8", cwd: repoRoot },
    );

    expect(result.trim()).toBe("");
  });
});
