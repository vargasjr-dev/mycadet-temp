import {
  afterAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import type { SimGuardianRequest } from "../__tests__/guardian-gateway-sim.js";
import { useApprovalCardRequests } from "../__tests__/helpers/approval-card-requests.js";
import {
  bridgeState,
  useGuardianRequestStore,
} from "../__tests__/helpers/gateway-guardian-requests-store-bridge.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import type { AssistantEvent } from "../api/index.js";
import * as surfaces from "../daemon/conversation-surfaces.js";
import {
  recordApprovalCardDelivery,
  recordGuardianRequestDeliveries,
} from "../notifications/guardian-delivery-recorder.js";
import { setBroadcastOverrideForTesting } from "../runtime/assistant-event-hub.js";
import { withdrawGuardianRequestCards } from "./guardian-card-withdrawal.js";
const requests = useApprovalCardRequests();

import { mockHttp } from "../__tests__/requests-mock.js";
function rejectKeyboardEdit() {
  let attempts = 0;
  mockHttp().on("/editMessageReplyMarkup", () =>
    ++attempts <= 2
      ? Response.json(
          { ok: false, description: "Bad Request: edit rejected" },
          { status: 400 },
        )
      : Response.json({ ok: true, result: true }),
  );
}
// The recorder writes through the gateway client; serve that surface from
// the in-memory sim the assertions read.

useGuardianRequestStore();

useWorkspaceDatabase();

const PRINCIPAL_ID = "withdrawal-test-principal";

function makeRequest(
  overrides: Partial<SimGuardianRequest> = {},
): SimGuardianRequest {
  return bridgeState.seedRequest({
    kind: "access_request",
    sourceType: "channel",
    sourceChannel: "slack",
    guardianPrincipalId: PRINCIPAL_ID,
    ...overrides,
  });
}

function deliveriesFor(requestId: string) {
  return bridgeState.deliveries.filter((d) => d.requestId === requestId);
}

describe("withdrawGuardianRequestCards", () => {
  const completeSurfaceAndNotify = spyOn(
    surfaces,
    "completeSurfaceAndNotify",
  ).mockReturnValue(true);
  const markSurfaceCompleted = spyOn(
    surfaces,
    "markSurfaceCompleted",
  ).mockReturnValue(true);
  afterAll(() => {
    completeSurfaceAndNotify.mockRestore();
    markSurfaceCompleted.mockRestore();
  });
  beforeEach(() => {
    bridgeState.reset();
    completeSurfaceAndNotify.mockClear();
    markSurfaceCompleted.mockClear();
  });

  test("withdraws + broadcasts the in-app card when the decision came from another surface", async () => {
    const req = makeRequest();
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-1",
    });

    await withdrawGuardianRequestCards({
      request: req,
      status: "approved",
      originChannel: "slack",
    });

    expect(completeSurfaceAndNotify).toHaveBeenCalledTimes(1);
    expect(completeSurfaceAndNotify).toHaveBeenCalledWith(
      "conv-1",
      `access-request-${req.id}`,
      "Approved",
    );
  });

  test("persists the in-app card's completion without broadcasting when the decision originated in-app", async () => {
    const req = makeRequest();
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-1",
    });

    await withdrawGuardianRequestCards({
      request: req,
      status: "approved",
      originChannel: "cadet",
    });

    // The acting client's optimistic completion is in-memory only, so the
    // terminal state still has to reach history or a re-entry re-renders the
    // undecided button group (LUM-2919).
    expect(markSurfaceCompleted).toHaveBeenCalledTimes(1);
    expect(markSurfaceCompleted).toHaveBeenCalledWith(
      { conversationId: "conv-1" },
      `access-request-${req.id}`,
      "Approved",
    );
    // No broadcast: it would replace the resolver's reply text already on
    // screen with the canonical status label.
    expect(completeSurfaceAndNotify).not.toHaveBeenCalled();
  });

  test("persists a park decided in-app under its neutral label", async () => {
    const req = makeRequest();
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-1",
    });

    await withdrawGuardianRequestCards({
      request: req,
      status: "denied",
      originChannel: "cadet",
      decidedAction: "leave_unverified",
    });

    expect(markSurfaceCompleted).toHaveBeenCalledWith(
      { conversationId: "conv-1" },
      `access-request-${req.id}`,
      "Left unverified",
    );
  });

  test("withdraws the Slack card with decider and decision time", async () => {
    const req = makeRequest({ decidedByExternalUserId: "U-guardian" });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "slack",
      destinationChatId: "C123",
      destinationMessageId: "1700000000.0001",
    });

    await withdrawGuardianRequestCards({
      request: req,
      status: "denied",
      originChannel: "cadet",
    });

    expect(requests("/chat.update")).toHaveLength(1);
    expect(requests("/chat.update")[0]?.body).toMatchObject({
      channel: "C123",
      ts: "1700000000.0001",
      text: expect.stringMatching(/Denied.*<@U-guardian>.*<!date/),
    });
  });

  test("skips the Slack edit when no channel message id was captured", async () => {
    const req = makeRequest();
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "slack",
      destinationChatId: "C123",
    });

    await withdrawGuardianRequestCards({ request: req, status: "approved" });

    expect(requests("/chat.update")).toHaveLength(0);
  });

  test("withdraws every surface (including in-app broadcast) when no origin channel", async () => {
    const req = makeRequest();
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-1",
    });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "slack",
      destinationChatId: "C1",
      destinationMessageId: "1.0",
    });

    await withdrawGuardianRequestCards({ request: req, status: "expired" });

    expect(completeSurfaceAndNotify).toHaveBeenCalledWith(
      "conv-1",
      `access-request-${req.id}`,
      "Expired",
    );
    expect(requests("/chat.update")).toHaveLength(1);
  });

  test("withdraws the Telegram card with a status reply when resolved from another surface", async () => {
    const req = makeRequest({ sourceChannel: "telegram" });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "telegram",
      destinationChatId: "T1",
      destinationMessageId: "9",
    });

    await withdrawGuardianRequestCards({
      request: req,
      status: "approved",
      originChannel: "cadet",
    });

    expect(requests("/chat.update")).toHaveLength(0);
    expect(requests("/editMessageReplyMarkup")).toHaveLength(1);
    expect(requests("/editMessageReplyMarkup")[0]?.body).toMatchObject({
      chat_id: "T1",
      message_id: 9,
    });
    expect(requests("/sendMessage")[0]?.body).toMatchObject({
      chat_id: "T1",
      text: expect.stringContaining("Approved"),
    });
  });

  test("withdraws the Discord card by rewriting it to the outcome", async () => {
    const req = makeRequest({ sourceChannel: "discord" });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "discord",
      destinationChatId: "111222333444555666",
      destinationMessageId: "2001",
    });

    await withdrawGuardianRequestCards({
      request: req,
      status: "approved",
      originChannel: "cadet",
    });

    expect(requests("/editMessageReplyMarkup")).toHaveLength(0);
    expect(requests("/users/@me/channels")[0]?.body).toMatchObject({
      recipient_id: "111222333444555666",
    });
    expect(
      requests("/channels/123456789012345678/messages/2001")[0],
    ).toMatchObject({
      method: "PATCH",
      body: { content: expect.stringContaining("Approved"), components: [] },
    });
  });

  test("suppresses the Telegram status reply only when the origin flow replies to the guardian", async () => {
    const req = makeRequest({ sourceChannel: "telegram" });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "telegram",
      destinationChatId: "T1",
      destinationMessageId: "9",
    });

    await withdrawGuardianRequestCards({
      request: req,
      status: "denied",
      originChannel: "telegram",
      decidedAction: "reject",
      hasOriginGuardianReply: true,
    });

    // The resolver's guardian-facing reply is being delivered in that chat;
    // withdrawal only drops the keyboard.
    expect(requests("/editMessageReplyMarkup")[0]?.body).toMatchObject({
      chat_id: "T1",
      message_id: 9,
    });
    expect(requests("/sendMessage")).toHaveLength(0);
  });

  test("posts the Telegram status reply for origin decisions without a guardian-facing resolver reply", async () => {
    const req = makeRequest({ sourceChannel: "telegram" });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "telegram",
      destinationChatId: "T1",
      destinationMessageId: "9",
    });

    // Most resolvers (tool grants, tool approvals, questions) reply to the
    // requester only, so the quoted status reply is the guardian's only
    // durable outcome even for a decision made on Telegram itself.
    await withdrawGuardianRequestCards({
      request: req,
      status: "approved",
      originChannel: "telegram",
      decidedAction: "approve_once",
      hasOriginGuardianReply: false,
    });

    expect(requests("/editMessageReplyMarkup")[0]?.body).toMatchObject({
      chat_id: "T1",
      message_id: 9,
    });
    expect(requests("/sendMessage")[0]?.body).toMatchObject({
      chat_id: "T1",
      text: expect.stringContaining("Approved"),
    });
  });

  test("skips the Telegram edit when no channel message id was captured", async () => {
    const req = makeRequest({ sourceChannel: "telegram" });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "telegram",
      destinationChatId: "T1",
    });

    await withdrawGuardianRequestCards({ request: req, status: "approved" });

    expect(requests("/editMessageReplyMarkup")).toHaveLength(0);
  });

  test("is best-effort: a failing surface never blocks the others or throws", async () => {
    mockHttp().on("chat.update", () =>
      Response.json({ ok: false, error: "channel_not_found" }),
    );
    const req = makeRequest();
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "slack",
      destinationChatId: "C1",
      destinationMessageId: "1.0",
    });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-1",
    });

    await expect(
      withdrawGuardianRequestCards({
        request: req,
        status: "approved",
        originChannel: "telegram",
      }),
    ).resolves.toEqual({ complete: false });

    // The in-app card was still withdrawn despite the Slack failure.
    expect(completeSurfaceAndNotify).toHaveBeenCalledTimes(1);
  });

  test("completes the in-app projection of a channel card's paired conversation", async () => {
    // A channel delivery is paired with a conversation whose in-app rendering
    // carries the same actionable card; the channel edit alone leaves that
    // projection clickable after the decision (LUM-3489).
    const req = makeRequest({ kind: "tool_approval", toolName: "shell" });
    const slack = bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "slack",
      destinationChatId: "C1",
      destinationMessageId: "1.0",
      destinationConversationId: "conv-dm",
    });

    await withdrawGuardianRequestCards({
      request: req,
      status: "approved",
      originChannel: "slack",
    });

    expect(requests("/chat.update")).toHaveLength(1);
    expect(completeSurfaceAndNotify).toHaveBeenCalledWith(
      "conv-dm",
      `tool-approval-${req.id}`,
      "Approved",
    );
    const byId = new Map(deliveriesFor(req.id).map((d) => [d.id, d.status]));
    expect(byId.get(slack.id)).toBe("withdrawn");
  });

  test("suppresses only the acting conversation's broadcast for an in-app decision", async () => {
    // Same request, two in-app projections: the cadet card and a channel
    // card's paired conversation. The acting client's optimistic completion
    // covers only the conversation it acted in; the sibling still needs its
    // live ui_surface_complete.
    const req = makeRequest({ kind: "tool_approval", toolName: "shell" });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-acting",
    });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "slack",
      destinationChatId: "C1",
      destinationMessageId: "1.0",
      destinationConversationId: "conv-sibling",
    });

    await withdrawGuardianRequestCards({
      request: req,
      status: "approved",
      originChannel: "cadet",
      originConversationId: "conv-acting",
    });

    expect(markSurfaceCompleted).toHaveBeenCalledWith(
      { conversationId: "conv-acting" },
      `tool-approval-${req.id}`,
      "Approved",
    );
    expect(completeSurfaceAndNotify).toHaveBeenCalledWith(
      "conv-sibling",
      `tool-approval-${req.id}`,
      "Approved",
    );
    expect(completeSurfaceAndNotify).toHaveBeenCalledTimes(1);
  });

  test("a failed in-app persist on a channel-paired projection holds the receipt back", async () => {
    const req = makeRequest({ kind: "tool_approval", toolName: "shell" });
    const slack = bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "slack",
      destinationChatId: "C1",
      destinationMessageId: "1.0",
      destinationConversationId: "conv-dm",
    });
    completeSurfaceAndNotify.mockReturnValueOnce(false);

    const result = await withdrawGuardianRequestCards({
      request: req,
      status: "approved",
      originChannel: "telegram",
    });

    // The Slack edit landed, but the paired conversation's block would revert
    // to a clickable card on reload, so the surface stays unreceipted.
    expect(result.complete).toBe(false);
    const byId = new Map(deliveriesFor(req.id).map((d) => [d.id, d.status]));
    expect(byId.get(slack.id)).not.toBe("withdrawn");
  });

  test("tool-approval cards resolve to the tool-approval surface id", async () => {
    const req = makeRequest({ kind: "tool_approval", toolName: "shell" });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-1",
    });

    await withdrawGuardianRequestCards({
      request: req,
      status: "approved",
      originChannel: "telegram",
    });

    expect(completeSurfaceAndNotify).toHaveBeenCalledWith(
      "conv-1",
      `tool-approval-${req.id}`,
      "Approved",
    );
  });

  test("renders a leave-unverified park neutrally in-app and forwards the action to Slack", async () => {
    const req = makeRequest({ decidedByExternalUserId: "U-guardian" });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-1",
    });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "slack",
      destinationChatId: "C1",
      destinationMessageId: "1.0",
    });

    await withdrawGuardianRequestCards({
      request: req,
      status: "denied",
      originChannel: "slack",
      decidedAction: "leave_unverified",
    });

    // In-app card reads the neutral park label, not "Denied".
    expect(completeSurfaceAndNotify).toHaveBeenCalledWith(
      "conv-1",
      `access-request-${req.id}`,
      "Left unverified",
    );
    // The park action is forwarded so the Slack surface renders it neutrally too.
    expect(requests("/chat.update")[0]?.body).toMatchObject({
      text: expect.stringContaining("Left unverified"),
    });
  });

  test("a block deny still reads 'Denied' on the in-app card", async () => {
    const req = makeRequest();
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-1",
    });

    await withdrawGuardianRequestCards({
      request: req,
      status: "denied",
      originChannel: "slack",
      decidedAction: "block",
    });

    expect(completeSurfaceAndNotify).toHaveBeenCalledWith(
      "conv-1",
      `access-request-${req.id}`,
      "Denied",
    );
  });

  test("a Telegram keyboard that stayed live holds the completeness back", async () => {
    // The nested boolean is the whole receipt: clearInlineKeyboard already
    // reports the failed edit, and dropping it once made the sweep confirm
    // an expiry while the card's buttons stayed actionable.
    const req = makeRequest({ sourceChannel: "telegram" });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "telegram",
      destinationChatId: "T1",
      destinationMessageId: "9",
    });
    rejectKeyboardEdit();

    const result = await withdrawGuardianRequestCards({
      request: req,
      status: "expired",
    });

    expect(result.complete).toBe(false);
  });

  test("a failed in-app persistence write holds the completeness back", async () => {
    // markSurfaceCompleted's false means the persisted block reverts to a
    // pending, clickable card on the next reload; the broadcast still goes
    // out, but the caller's receipt must wait for a durable write.
    const req = makeRequest();
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-1",
    });
    completeSurfaceAndNotify.mockReturnValueOnce(false);

    const result = await withdrawGuardianRequestCards({
      request: req,
      status: "expired",
    });

    expect(result.complete).toBe(false);
  });

  test("a surface that succeeded on retry reports complete", async () => {
    const req = makeRequest({ sourceChannel: "telegram" });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "telegram",
      destinationChatId: "T1",
      destinationMessageId: "9",
    });

    const result = await withdrawGuardianRequestCards({
      request: req,
      status: "expired",
    });

    expect(result.complete).toBe(true);
  });

  test("each durably withdrawn surface marks its delivery row as the receipt", async () => {
    const req = makeRequest();
    const slack = bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "slack",
      destinationChatId: "C1",
      destinationMessageId: "1.0",
    });
    const cadet = bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-1",
    });

    const result = await withdrawGuardianRequestCards({
      request: req,
      status: "expired",
    });

    expect(result.complete).toBe(true);
    const byId = new Map(deliveriesFor(req.id).map((d) => [d.id, d.status]));
    expect(byId.get(slack.id)).toBe("withdrawn");
    expect(byId.get(cadet.id)).toBe("withdrawn");
  });

  test("a retry skips rows already withdrawn: no re-edits, no re-broadcasts", async () => {
    // The delivery row is the per-surface receipt. When one surface fails,
    // the next round must retry only that surface; re-editing the others
    // would re-broadcast in-app completions and re-run channel edits that
    // already landed.
    const req = makeRequest({ sourceChannel: "telegram" });
    const slack = bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "slack",
      destinationChatId: "C1",
      destinationMessageId: "1.0",
    });
    const telegram = bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "telegram",
      destinationChatId: "T1",
      destinationMessageId: "9",
    });
    rejectKeyboardEdit();

    const first = await withdrawGuardianRequestCards({
      request: req,
      status: "expired",
    });
    expect(first.complete).toBe(false);
    let byId = new Map(deliveriesFor(req.id).map((d) => [d.id, d.status]));
    expect(byId.get(slack.id)).toBe("withdrawn");
    expect(byId.get(telegram.id)).not.toBe("withdrawn");

    const second = await withdrawGuardianRequestCards({
      request: req,
      status: "expired",
    });
    expect(second.complete).toBe(true);
    byId = new Map(deliveriesFor(req.id).map((d) => [d.id, d.status]));
    expect(byId.get(telegram.id)).toBe("withdrawn");
    // The already-receipted Slack surface was not re-edited.
    expect(requests("/chat.update")).toHaveLength(1);
    expect(requests("/editMessageReplyMarkup")).toHaveLength(3);
  });
});
describe("recordApprovalCardDelivery", () => {
  beforeEach(() => {
    bridgeState.reset();
  });

  test("records a channel card with its addressing and status", async () => {
    const req = makeRequest();
    const delivery = await recordApprovalCardDelivery({
      requestId: req.id,
      channel: "slack",
      chatId: "C1",
      messageId: "1700000000.0001",
      status: "sent",
    });
    expect(delivery?.destinationChannel).toBe("slack");
    expect(delivery?.destinationChatId).toBe("C1");
    expect(delivery?.destinationMessageId).toBe("1700000000.0001");
    expect(delivery?.status).toBe("sent");
  });

  test("records a cadet card addressed by conversation id, defaulting to pending", async () => {
    const req = makeRequest();
    const delivery = await recordApprovalCardDelivery({
      requestId: req.id,
      channel: "cadet",
      conversationId: "conv-x",
    });
    expect(delivery?.destinationConversationId).toBe("conv-x");
    expect(delivery?.destinationChatId).toBeNull();
    expect(delivery?.status).toBe("pending");
  });
});

describe("recordGuardianRequestDeliveries", () => {
  beforeEach(() => {
    bridgeState.reset();
  });

  test("records each delivery with addressing + status and returns the cadet id", async () => {
    const req = makeRequest();
    const cadetId = await recordGuardianRequestDeliveries({
      requestId: req.id,
      deliveryResults: [
        {
          channel: "cadet",
          destination: "",
          status: "sent",
          conversationId: "conv-1",
        },
        {
          channel: "slack",
          destination: "C999",
          status: "sent",
          messageId: "1700000000.1234",
        },
      ],
    });

    const deliveries = deliveriesFor(req.id);
    expect(deliveries).toHaveLength(2);
    const cadet = deliveries.find((d) => d.destinationChannel === "cadet");
    const slack = deliveries.find((d) => d.destinationChannel === "slack");
    expect(cadetId).toBe(cadet?.id);
    expect(cadet?.destinationConversationId).toBe("conv-1");
    expect(cadet?.status).toBe("sent");
    expect(slack?.destinationChatId).toBe("C999");
    expect(slack?.destinationMessageId).toBe("1700000000.1234");
    expect(slack?.status).toBe("sent");
  });

  test("reuses a pre-created cadet row instead of creating a second", async () => {
    const req = makeRequest();
    const pre = await recordApprovalCardDelivery({
      requestId: req.id,
      channel: "cadet",
      conversationId: "conv-1",
    });

    const cadetId = await recordGuardianRequestDeliveries({
      requestId: req.id,
      deliveryResults: [
        {
          channel: "cadet",
          destination: "",
          status: "sent",
          conversationId: "conv-1",
        },
      ],
      cadetDeliveryId: pre?.id,
    });

    expect(cadetId).toBe(pre?.id);
    const deliveries = deliveriesFor(req.id);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].status).toBe("sent");
  });

  test("marks a non-sent delivery result as failed (status now tracked for all producers)", async () => {
    const req = makeRequest();
    await recordGuardianRequestDeliveries({
      requestId: req.id,
      deliveryResults: [
        { channel: "slack", destination: "C1", status: "failed" },
      ],
    });
    const [delivery] = deliveriesFor(req.id);
    expect(delivery.status).toBe("failed");
  });

  test("omits chat id when the channel destination is empty", async () => {
    const req = makeRequest();
    await recordGuardianRequestDeliveries({
      requestId: req.id,
      deliveryResults: [{ channel: "slack", destination: "", status: "sent" }],
    });
    const [delivery] = deliveriesFor(req.id);
    expect(delivery.destinationChatId).toBeNull();
  });

  test("re-runs withdrawal when the request resolved before its rows were recorded", async () => {
    // Recording happens after the notification pipeline settles, so a
    // guardian acting the moment the card lands can resolve the request
    // before any delivery row exists; that decision's withdrawal pass finds
    // nothing. The recorder reconciles by withdrawing what it just recorded.
    const req = makeRequest({
      kind: "tool_approval",
      toolName: "shell",
      status: "approved",
    });

    await recordGuardianRequestDeliveries({
      requestId: req.id,
      deliveryResults: [
        {
          channel: "slack",
          destination: "C999",
          status: "sent",
          messageId: "1700000000.1234",
          conversationId: "conv-dm",
        },
      ],
    });

    expect(requests("/chat.update")).toHaveLength(1);
    const [delivery] = deliveriesFor(req.id);
    expect(delivery.status).toBe("withdrawn");
  });

  test("leaves rows of a still-pending request alone after recording", async () => {
    const req = makeRequest({ kind: "tool_approval", toolName: "shell" });
    await recordGuardianRequestDeliveries({
      requestId: req.id,
      deliveryResults: [
        {
          channel: "slack",
          destination: "C999",
          status: "sent",
          messageId: "1700000000.1234",
        },
      ],
    });

    expect(requests("/chat.update")).toHaveLength(0);
    const [delivery] = deliveriesFor(req.id);
    expect(delivery.status).toBe("sent");
  });

  test("a late status patch cannot resurrect a withdrawn cadet row", async () => {
    // The pre-created cadet row can be withdrawn by a fast decision while
    // the broadcast is still settling; the recorder's sent patch must not
    // overwrite that receipt (mirrors the gateway store's sticky rule).
    const req = makeRequest({ status: "approved" });
    const pre = await recordApprovalCardDelivery({
      requestId: req.id,
      channel: "cadet",
      conversationId: "conv-1",
    });
    await bridgeState.updateGuardianRequestDelivery(pre!.id, {
      status: "withdrawn",
    });

    await recordGuardianRequestDeliveries({
      requestId: req.id,
      deliveryResults: [
        {
          channel: "cadet",
          destination: "",
          status: "sent",
          conversationId: "conv-1",
        },
      ],
      cadetDeliveryId: pre?.id,
    });

    const [delivery] = deliveriesFor(req.id);
    expect(delivery.status).toBe("withdrawn");
  });

  test("records a Slack delivery the withdrawal path can then edit in place", async () => {
    const req = makeRequest();
    await recordGuardianRequestDeliveries({
      requestId: req.id,
      deliveryResults: [
        {
          channel: "slack",
          destination: "C999",
          status: "sent",
          messageId: "1700000000.1234",
        },
      ],
    });

    await withdrawGuardianRequestCards({
      request: req,
      status: "approved",
      originChannel: "cadet",
    });
    const params = requests("/chat.update")[0]?.body;
    expect(params).toHaveProperty("ts", "1700000000.1234");
  });
});

/**
 * Rehydration coverage for in-app guardian decision cards (LUM-2919).
 *
 * Selecting Trust / Leave unverified / Block on a message-reaction card resolves
 * the request server-side and the acting client completes its own card
 * optimistically. That optimistic completion is in-memory only, so the terminal
 * state must also reach the conversation's persisted `ui_surface` block, or
 * re-entering the conversation rebuilds history from a card that still looks
 * undecided and re-renders the raw button group.
 *
 * This exercises the real withdrawal → `markSurfaceCompleted` → history-render
 * chain, asserting on what a returning client actually reads back.
 */

const broadcasts: AssistantEvent[] = [];
setBroadcastOverrideForTesting((msg: AssistantEvent) => {
  broadcasts.push(msg);
});

// Stand in for the messages table: `markSurfaceCompleted` scans it for the
// block carrying the surface id and writes the patched content back.
let rows: Array<{
  id: string;
  conversationId: string;
  role: string;
  content: unknown;
  createdAt: number;
  metadata: string | null;
}> = [];

const realCrud = await import("../persistence/conversation-crud.js");
mock.module("../persistence/conversation-crud.js", () => ({
  ...realCrud,
  getMessages: (conversationId: string) =>
    rows.filter((r) => r.conversationId === conversationId),
  updateMessageContent: (id: string, content: string) => {
    const row = rows.find((r) => r.id === id);
    if (row) {
      row.content = JSON.parse(content);
    }
  },
}));

const { renderHistoryContent } = await import("../daemon/handlers/shared.js");

const CONVERSATION_ID = "conv-rehydration-1";

/** The three-button trust decision card as it is first persisted. */
function seedUndecidedCard(requestId: string): void {
  rows = [
    {
      id: "msg-card",
      conversationId: CONVERSATION_ID,
      role: "assistant",
      content: [
        {
          type: "ui_surface",
          surfaceId: `access-request-${requestId}`,
          surfaceType: "card",
          title: "Access Request",
          data: {
            title: "Alice",
            subtitle: "Requesting access to the assistant",
            body: "",
          },
          actions: [
            { id: `apr:${requestId}:trust`, label: "Trust", style: "primary" },
            {
              id: `apr:${requestId}:leave_unverified`,
              label: "Leave unverified",
            },
            {
              id: `apr:${requestId}:block`,
              label: "Block",
              style: "destructive",
            },
          ],
        },
      ],
      createdAt: 0,
      metadata: null,
    },
  ];
}

/** The surface a returning client reads off the rehydrated history row. */
function rehydratedSurface() {
  const row = rows.find((r) => r.id === "msg-card")!;
  return renderHistoryContent(row.content).surfaces[0];
}

/** A pending access request whose in-app card sits in the conversation. */
function seedPendingRequest(): SimGuardianRequest {
  const request = bridgeState.seedRequest({
    kind: "access_request",
    sourceType: "channel",
    sourceChannel: "slack",
    guardianPrincipalId: "rehydration-test-principal",
  });
  bridgeState.seedDelivery({
    requestId: request.id,
    destinationChannel: "cadet",
    destinationConversationId: CONVERSATION_ID,
  });
  seedUndecidedCard(request.id);
  return request;
}

describe("in-app trust decision rehydration", () => {
  beforeEach(() => {
    bridgeState.reset();
    broadcasts.length = 0;
  });

  test("an undecided card still carries its action buttons", () => {
    seedPendingRequest();

    const surface = rehydratedSurface();
    expect(surface?.completed).toBeUndefined();
    expect(surface?.actions).toHaveLength(3);
  });

  test("a decision made in-app rehydrates as completed, not as the button group", async () => {
    const request = seedPendingRequest();

    await withdrawGuardianRequestCards({
      request,
      status: "denied",
      originChannel: "cadet",
      decidedAction: "leave_unverified",
    });

    const surface = rehydratedSurface();
    expect(surface?.completed).toBe(true);
    // The neutral park label, not "Denied": the client infers the completion
    // tone from this string.
    expect(surface?.completionSummary).toBe("Left unverified");
    // The card keeps its content for the audit trail; only the live
    // affordances stop rendering, which the client drives off `completed`.
    expect(surface?.data).toMatchObject({ title: "Alice" });
  });

  test("a trust decision made in-app rehydrates as approved", async () => {
    const request = seedPendingRequest();

    await withdrawGuardianRequestCards({
      request,
      status: "approved",
      originChannel: "cadet",
      decidedAction: "trust",
    });

    const surface = rehydratedSurface();
    expect(surface?.completed).toBe(true);
    expect(surface?.completionSummary).toBe("Approved");
  });

  test("an in-app decision does not re-broadcast over the acting client's own summary", async () => {
    const request = seedPendingRequest();

    await withdrawGuardianRequestCards({
      request,
      status: "approved",
      originChannel: "cadet",
      decidedAction: "trust",
    });

    expect(
      broadcasts.filter((m) => m.type === "ui_surface_complete"),
    ).toHaveLength(0);
  });

  test("a decision made on another surface both persists and broadcasts", async () => {
    const request = seedPendingRequest();

    await withdrawGuardianRequestCards({
      request,
      status: "denied",
      originChannel: "slack",
      decidedAction: "block",
    });

    expect(rehydratedSurface()?.completionSummary).toBe("Denied");
    expect(
      broadcasts.filter((m) => m.type === "ui_surface_complete"),
    ).toHaveLength(1);
  });
});
