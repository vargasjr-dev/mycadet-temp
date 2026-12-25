import { beforeEach, describe, expect, test } from "bun:test";

import { seedHistory } from "../__tests__/helpers/conversation-history.js";
import { getMessageById } from "../persistence/conversation-crud.js";
function card(conversationId: string) {
  return getMessageById(conversationId + "-card")?.content;
}
import { useApprovalCardRequests } from "../__tests__/helpers/approval-card-requests.js";
const requests = useApprovalCardRequests();

import {
  bridgeState,
  useGuardianRequestStore,
} from "../__tests__/helpers/gateway-guardian-requests-store-bridge.js";

useGuardianRequestStore();

import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import { syncTerminalGuardianRequestStatus } from "./guardian-request-status-sync.js";

useWorkspaceDatabase();

const PRINCIPAL_ID = "status-sync-test-principal";

function makeRequest(overrides: Record<string, unknown> = {}) {
  const request = bridgeState.seedRequest({
    kind: "tool_approval",
    sourceType: "channel",
    sourceChannel: "slack",
    toolName: "shell",
    guardianPrincipalId: PRINCIPAL_ID,
    ...overrides,
  });
  for (const id of ["conv-thread", "conv-dm"]) {
    seedHistory(id, [
      {
        id: id + "-card",
        role: "assistant",
        content: [
          {
            type: "ui_surface",
            surfaceType: "card",
            surfaceId: "tool-approval-" + request.id,
            title: "Approval",
            data: { title: "Allow?" },
          },
        ],
      },
    ]);
  }
  return request;
}

function deliveriesFor(requestId: string) {
  return bridgeState.deliveries.filter((d) => d.requestId === requestId);
}

describe("syncTerminalGuardianRequestStatus", () => {
  beforeEach(() => {
    bridgeState.reset();
  });

  test("a landed CAS withdraws every delivered projection", async () => {
    const req = makeRequest();
    const cadet = bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-thread",
    });
    const slack = bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "slack",
      destinationChatId: "C1",
      destinationMessageId: "1.0",
      destinationConversationId: "conv-dm",
    });

    await syncTerminalGuardianRequestStatus({
      requestId: req.id,
      status: "approved",
      syncContext: "test",
    });

    expect(bridgeState.requests.get(req.id)?.status).toBe("approved");
    // Both in-app projections converge live (no origin channel: the acting
    // surface was the confirmation prompt, never the card).
    expect(card("conv-thread")).toMatchObject([
      { completed: true, completionSummary: "Approved" },
    ]);
    expect(card("conv-dm")).toMatchObject([
      { completed: true, completionSummary: "Approved" },
    ]);
    expect(requests("/chat.update")).toHaveLength(1);
    const byId = new Map(deliveriesFor(req.id).map((d) => [d.id, d.status]));
    expect(byId.get(cadet.id)).toBe("withdrawn");
    expect(byId.get(slack.id)).toBe("withdrawn");
  });

  test("a denial renders Denied on the withdrawn cards", async () => {
    const req = makeRequest();
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-thread",
    });

    await syncTerminalGuardianRequestStatus({
      requestId: req.id,
      status: "denied",
      syncContext: "test",
    });

    expect(bridgeState.requests.get(req.id)?.status).toBe("denied");
    expect(card("conv-thread")).toMatchObject([
      { completed: true, completionSummary: "Denied" },
    ]);
  });

  test("a CAS miss leaves withdrawal to the path that resolved the request", async () => {
    const req = makeRequest({ status: "approved" });
    bridgeState.seedDelivery({
      requestId: req.id,
      destinationChannel: "cadet",
      destinationConversationId: "conv-thread",
    });

    await syncTerminalGuardianRequestStatus({
      requestId: req.id,
      status: "approved",
      syncContext: "test",
    });

    expect(card("conv-thread")).toMatchObject([{ surfaceType: "card" }]);
    expect(card("conv-thread")).not.toMatchObject([{ completed: true }]);
    expect(requests("/chat.update")).toHaveLength(0);
  });

  test("never throws when the gateway is unreachable", async () => {
    const req = makeRequest();
    bridgeState.state.decideError = new Error("gateway down");
    await expect(
      syncTerminalGuardianRequestStatus({
        requestId: req.id,
        status: "approved",
        syncContext: "test",
      }),
    ).resolves.toBeUndefined();
    bridgeState.state.decideError = null;
    expect(card("conv-thread")).toMatchObject([{ surfaceType: "card" }]);
    expect(card("conv-thread")).not.toMatchObject([{ completed: true }]);
  });
});
