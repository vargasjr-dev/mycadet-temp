import { useGuardianDeliveryRequests } from "../__tests__/helpers/guardian-delivery-requests.js";
import {
  clearSignals,
  recordedSignals,
} from "../__tests__/helpers/notifications.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
useWorkspaceDatabase();
useGuardianDeliveryRequests(() => [
  {
    channelType: "telegram",
    contactId: "binding-1",
    address: "tg-guardian-1",
    externalChatId: "guardian-chat",
    principalId: "principal-1",
    status: "active",
  },
]);
/**
 * Tests for the confirmation to guardian-request promotion, including the
 * in-flight race (a confirmation resolved while the fire-and-forget gateway
 * create is still pending must not strand a pending tool_approval row) and
 * the deadline, which is derived from the approval-window resolver rather
 * than restated as a constant.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { useGuardianRequests } from "../__tests__/guardian-gateway-sim.js";
import { useConversationRegistry } from "../__tests__/helpers/conversation-registry.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { useGatewayRequests } from "../__tests__/requests-mock.js";
import type { AssistantEvent } from "../api/index.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import { createGuardianRequestForConfirmation } from "./confirmation-guardian-request.js";

const gateway = useGatewayRequests();
useGuardianRequests();

let confirmationPending = true;

const registry = useConversationRegistry();

// Deliberately not 300_000, the resolver's default. A fixture on the default
// passes whether the deadline is read from the resolver or restated as a
// constant beside it; this value only matches if it is read.
const APPROVAL_WINDOW_MS = 900_000;

const MSG = {
  type: "confirmation_request",
  requestId: "req-conf-1",
  toolName: "Bash",
  input: { command: "ls" },
  riskLevel: "medium",
  allowlistOptions: [],
  scopeOptions: [],
} satisfies Extract<AssistantEvent, { type: "confirmation_request" }>;

describe("createGuardianRequestForConfirmation", () => {
  beforeEach(() => {
    registry.register("conv-1", {
      assistantId: "self",
      trustContext: {
        trustClass: "trusted_contact",
        sourceChannel: "telegram",
        requesterExternalUserId: "tg-user-1",
        requesterChatId: "tg-chat-1",
        guardianExternalUserId: "tg-guardian-1",
        guardianPrincipalId: "principal-1",
      } satisfies TrustContext,
      hasPendingConfirmation: () => confirmationPending,
    });
    setConfig("timeouts", { permissionTimeoutSec: APPROVAL_WINDOW_MS / 1000 });
    clearSignals();
    confirmationPending = true;
  });

  test("creates the gateway row and bridges while the confirmation is pending", async () => {
    await createGuardianRequestForConfirmation(MSG, "conv-1");

    expect(gateway.callCount("guardian_requests_create")).toBe(1);
    expect(gateway.lastCall("guardian_requests_create")!.params).toMatchObject({
      id: "req-conf-1",
      kind: "tool_approval",
      guardianPrincipalId: "principal-1",
    });
    expect(gateway.callCount("guardian_requests_expire")).toBe(0);
    expect(recordedSignals("guardian.question")).toHaveLength(1);
  });

  test("takes the row deadline from the approval-window resolver", async () => {
    const before = Date.now();
    await createGuardianRequestForConfirmation(MSG, "conv-1");
    const after = Date.now();

    expect(gateway.callCount("guardian_requests_create")).toBe(1);
    const expiresAt = z
      .number()
      .parse(gateway.lastCall("guardian_requests_create")!.params?.expiresAt);

    // Bracketed against the clock either side of the call rather than compared
    // to a single Date.now(), so the assertion cannot flake on a slow tick.
    expect(expiresAt).toBeGreaterThanOrEqual(before + APPROVAL_WINDOW_MS);
    expect(expiresAt).toBeLessThanOrEqual(after + APPROVAL_WINDOW_MS);
  });

  test("describes the request by the status sentence, never a tool's own reason argument", async () => {
    await createGuardianRequestForConfirmation(
      { ...MSG, input: { reason: "Task complete" } },
      "conv-1",
    );
    await createGuardianRequestForConfirmation(
      {
        ...MSG,
        requestId: "req-conf-2",
        input: { activity: "Stopping the app" },
      },
      "conv-1",
    );

    expect(
      gateway
        .calls("guardian_requests_create")
        .map((call) => call.params?.activityText),
    ).toEqual([undefined, "Stopping the app"]);
  });

  test("expires the row and skips the bridge when the confirmation resolved mid-create", async () => {
    confirmationPending = false;

    await createGuardianRequestForConfirmation(MSG, "conv-1");

    expect(gateway.callCount("guardian_requests_create")).toBe(1);
    expect(
      gateway.calls("guardian_requests_expire").map((call) => call.params),
    ).toEqual([{ id: "req-conf-1" }]);
    expect(recordedSignals("guardian.question")).toHaveLength(0);
  });
});
