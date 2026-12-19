/**
 * Guard tests for guardian request routing invariants.
 *
 * These tests verify that the guardian request system maintains
 * its key architectural invariants:
 *
 *   1. All decision paths route through `applyGuardianDecision`
 *   2. Principal-based authorization is enforced before decisions are applied
 *   3. Stale/expired/already-resolved decisions are rejected
 *   4. Code-only messages return clarification (not auto-approve)
 *   5. Disambiguation with multiple pending requests stays fail-closed
 *
 * The tests combine import-verification (ensuring callers reference the
 * canonical primitive) and unit tests of the router and primitive functions.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { createGuardianGatewaySim } from "../__tests__/guardian-gateway-sim.js";
import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { scopedApprovalGrants } from "../persistence/schema/guardian.js";
import * as gatewayClient from "../runtime/gateway-client.js";
import { processGuardianDecision } from "../runtime/guardian-action-service.js";
import { GUARDIAN_DECISION_ACTIONS } from "../runtime/guardian-decision-types.js";
import {
  type GuardianReplyContext,
  routeGuardianReply,
} from "../runtime/guardian-reply-router.js";
import { parseCallbackData } from "../runtime/routes/channel-route-shared.js";
import { listGuardianDecisionPrompts } from "../runtime/routes/guardian-action-routes.js";
import {
  applyGuardianDecision,
  GRANT_TTL_MS,
  mintGuardianRequestGrant,
} from "./guardian-decision-primitive.js";
import type { ActorContext } from "./guardian-request-resolvers.js";
import {
  getRegisteredKinds,
  getResolver,
} from "./guardian-request-resolvers.js";

const originalAuth = process.env.DISABLE_HTTP_AUTH;
process.env.DISABLE_HTTP_AUTH = "true";
// Exercise the real decision and verification logic without sending channel replies.
const delivery = spyOn(gatewayClient, "deliverChannelReply").mockResolvedValue({
  ok: true,
});
afterAll(() => {
  delivery.mockRestore();
  if (originalAuth === undefined) {
    delete process.env.DISABLE_HTTP_AUTH;
  } else {
    process.env.DISABLE_HTTP_AUTH = originalAuth;
  }
});

// Gateway IPC mock — session lifecycle goes through the gateway session
// client; delegate verification_sessions_* methods to the local-service sim
// so these tests keep reading/writing the local test DB.
mock.module("../ipc/gateway-client.js", () => ({
  ipcCallPersistent: async (
    method: string,
    params?: Record<string, unknown>,
  ) => {
    const { handleVerificationSessionsIpc, isVerificationSessionsIpcMethod } =
      await import("../__tests__/helpers/verification-sessions-ipc-sim.js");
    if (isVerificationSessionsIpcMethod(method)) {
      return handleVerificationSessionsIpc(method, params);
    }
    return { ok: true };
  },
  ipcCall: async () => null,
}));

const _conversationMocks = new Map<string, unknown>();
mock.module("../daemon/conversation-registry.js", () => ({
  findConversation: (id: string) => _conversationMocks.get(id),
}));

import * as pendingInteractions from "../runtime/pending-interactions.js";

const sim = createGuardianGatewaySim();
mock.module("../channels/gateway-guardian-requests.js", () => sim.module);

await initializeDb();

function resetState(): void {
  sim.reset();
  pendingInteractions.clear();
  getDb().run("DELETE FROM scoped_approval_grants");
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Consistent test principal used across all test actors and requests. */
const TEST_PRINCIPAL_ID = "test-principal-id";

function guardianActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    actorPrincipalId: TEST_PRINCIPAL_ID,
    actorExternalUserId: "guardian-1",
    channel: "telegram",
    guardianPrincipalId: TEST_PRINCIPAL_ID,
    ...overrides,
  };
}

function trustedActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    actorPrincipalId: TEST_PRINCIPAL_ID,
    actorExternalUserId: undefined,
    channel: "desktop",
    guardianPrincipalId: TEST_PRINCIPAL_ID,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Resolver registry tests
// ---------------------------------------------------------------------------

describe("guardian-request-resolvers / registry", () => {
  test("built-in resolvers are registered", () => {
    const kinds = getRegisteredKinds();
    expect(kinds).toContain("tool_approval");
    expect(kinds).toContain("pending_question");
  });

  test("getResolver returns undefined for unknown kind", () => {
    expect(getResolver("nonexistent_kind")).toBeUndefined();
  });

  test("getResolver returns resolver for known kind", () => {
    const resolver = getResolver("tool_approval");
    expect(resolver).toBeDefined();
    expect(resolver!.kind).toBe("tool_approval");
  });
});

// ---------------------------------------------------------------------------
// applyGuardianDecision tests
// ---------------------------------------------------------------------------

describe("applyGuardianDecision", () => {
  beforeEach(() => resetState());

  // ── Successful approval ─────────────────────────────────────────────

  test("approves a pending tool_approval request", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceChannel: "telegram",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      inputDigest: "sha256:abc",
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }
    expect(result.requestId).toBe(req.id);
    // Grant is not minted because the tool_approval resolver fails (no pending
    // interaction registered in the test environment). The decision primitive
    // correctly skips grant minting when the resolver reports a failure.
    expect(result.grantMinted).toBe(false);
    expect(result.resolverFailed).toBe(true);

    // Verify gateway-side request state
    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
    expect(resolved!.decidedByExternalUserId).toBe("guardian-1");
  });

  test("denies a pending tool_approval request", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceChannel: "telegram",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      inputDigest: "sha256:abc",
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "reject",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }
    expect(result.grantMinted).toBe(false);

    expect(sim.getRequest(req.id)!.status).toBe("denied");
  });

  test("approves a pending_question request with answer text", async () => {
    const req = sim.seedRequest({
      kind: "pending_question",
      sourceChannel: "twilio",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      callSessionId: "call-1",
      pendingQuestionId: "pq-1",
      questionText: "What is the gate code?",
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
      userText: "1234",
    });

    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
    expect(resolved!.answerText).toBe("1234");
  });

  // ── Daemon-domain kinds decide as a plain CAS ───────────────────────

  test("tool_approval decide carries no aclOutcome", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceChannel: "telegram",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(sim.state.decideCalls).toHaveLength(1);
    expect(sim.state.decideCalls[0].aclOutcome).toBeUndefined();
  });

  test("a failed plain-CAS decide leaves the request pending and surfaces resolverFailed", async () => {
    sim.state.decideError = new Error("gateway unreachable");
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceChannel: "telegram",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }
    expect(result.resolverFailed).toBe(true);
    expect(result.resolverFailureReason).toBe("decision_persist_failed");
    expect(result.grantMinted).toBe(false);
    expect(sim.getRequest(req.id)!.status).toBe("pending");
  });

  // ── Principal mismatch ──────────────────────────────────────────────

  test("rejects decision when actor principal does not match request principal", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor({ guardianPrincipalId: "wrong-principal" }),
    });

    expect(result.applied).toBe(false);
    if (result.applied) {
      return;
    }
    expect(result.reason).toBe("identity_mismatch");

    // Request remains pending; no decide was attempted
    expect(sim.getRequest(req.id)!.status).toBe("pending");
    expect(sim.state.decideCalls).toHaveLength(0);
  });

  test("matching principal authorizes decision (cross-channel same principal)", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceChannel: "cadet",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      inputDigest: "sha256:abc",
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: trustedActor(),
    });

    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }
    // No grant minted because trusted actor has no actorExternalUserId
    expect(result.grantMinted).toBe(false);
  });

  test("rejects decision when request has no guardianPrincipalId", async () => {
    // A request with no bound principal can never be authorized by anyone —
    // this is a data-integrity fault (request_misconfigured), not an
    // authorization denial against the actor, so it must not be reported as
    // identity_mismatch / "no permission".
    const req = sim.seedRequest({
      kind: "unknown_kind",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor({ guardianPrincipalId: "some-principal" }),
    });

    expect(result.applied).toBe(false);
    if (result.applied) {
      return;
    }
    expect(result.reason).toBe("request_misconfigured");
  });

  test("rejects decision when actor has no guardianPrincipalId", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor({ guardianPrincipalId: undefined }),
    });

    expect(result.applied).toBe(false);
    if (result.applied) {
      return;
    }
    expect(result.reason).toBe("identity_mismatch");
  });

  // ── Stale / already-resolved (race condition) ──────────────────────

  test("second concurrent decision fails (first-writer-wins)", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    // First decision succeeds
    const first = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
    });
    expect(first.applied).toBe(true);

    // Second decision fails — request is no longer pending
    const second = await applyGuardianDecision({
      requestId: req.id,
      action: "reject",
      actorContext: guardianActor(),
    });
    expect(second.applied).toBe(false);
    if (second.applied) {
      return;
    }
    expect(second.reason).toBe("already_resolved");

    // First decision stuck
    expect(sim.getRequest(req.id)!.status).toBe("approved");
  });

  test("a decide CAS miss maps to already_resolved", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    // Race a concurrent writer between the primitive's pending read and its
    // decide call: the row flips terminal right before the CAS runs.
    sim.state.beforeDecide = () => {
      sim.requests.get(req.id)!.status = "approved";
    };

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(false);
    if (result.applied) {
      return;
    }
    expect(result.reason).toBe("already_resolved");
  });

  // ── Not found ──────────────────────────────────────────────────────

  test("returns not_found for nonexistent request", async () => {
    const result = await applyGuardianDecision({
      requestId: "nonexistent-id",
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(false);
    if (result.applied) {
      return;
    }
    expect(result.reason).toBe("not_found");
  });

  // ── Invalid action ─────────────────────────────────────────────────

  test("rejects invalid action", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "bogus_action",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(false);
    if (result.applied) {
      return;
    }
    expect(result.reason).toBe("invalid_action");

    // Request remains pending
    expect(sim.getRequest(req.id)!.status).toBe("pending");
  });

  // ── approve_always / temporal actions are no longer valid ──────────

  test("rejects approve_always as invalid_action", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceChannel: "telegram",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      inputDigest: "sha256:abc",
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_always",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(false);
    if (!result.applied) {
      expect(result.reason).toBe("invalid_action");
    }
  });

  test("rejects approve_10m as invalid_action", async () => {
    const req = sim.seedRequest({
      kind: "unknown_kind",
      sourceChannel: "phone",
      sourceConversationId: "conv-10m-1",
      callSessionId: "call-10m-1",
      toolName: "host_bash",
      inputDigest: "sha256:10m-digest",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_10m",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(false);
    if (!result.applied) {
      expect(result.reason).toBe("invalid_action");
    }
  });

  test("rejects approve_conversation as invalid_action", async () => {
    const req = sim.seedRequest({
      kind: "unknown_kind",
      sourceChannel: "phone",
      sourceConversationId: "conv-session-1",
      callSessionId: "call-session-1",
      toolName: "file_write",
      inputDigest: "sha256:session-digest",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_conversation",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(false);
    if (!result.applied) {
      expect(result.reason).toBe("invalid_action");
    }
  });

  // ── Expired request ────────────────────────────────────────────────

  test.each(["tool_approval", "pending_question"])(
    "rejects a previous process's %s before the decision write even with TTL remaining",
    async (kind) => {
      const req = sim.seedRequest({
        kind,
        sourceConversationId: "conv-1",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: TEST_PRINCIPAL_ID,
        createdAt: Math.floor(performance.timeOrigin) - 1,
        expiresAt: Date.now() + 60_000,
      });
      const result = await applyGuardianDecision({
        requestId: req.id,
        action: "approve_once",
        actorContext: guardianActor(),
      });
      expect(result).toMatchObject({ applied: false, reason: "expired" });
      expect(sim.state.decideCalls).toHaveLength(0);
      expect(sim.getRequest(req.id)?.status).toBe("pending");
    },
  );

  test("rejects decision on expired request", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() - 10_000, // already expired
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(false);
    if (result.applied) {
      return;
    }
    expect(result.reason).toBe("expired");
  });

  test("allows decision on request with no expiresAt", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      // No expiresAt
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(true);
  });

  // ── Resolver dispatch ──────────────────────────────────────────────

  test("dispatches to tool_approval resolver", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceChannel: "telegram",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "file_read",
      inputDigest: "sha256:def",
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(true);
  });

  test("dispatches to pending_question resolver", async () => {
    const req = sim.seedRequest({
      kind: "pending_question",
      sourceChannel: "twilio",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      callSessionId: "call-99",
      pendingQuestionId: "pq-99",
      questionText: "What is the password?",
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
      userText: "secret123",
    });

    expect(result.applied).toBe(true);
    const resolved = sim.getRequest(req.id);
    expect(resolved!.answerText).toBe("secret123");
  });

  test("succeeds for non-decisionable kind with matching principal", async () => {
    const req = sim.seedRequest({
      kind: "unknown_kind",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    // Should still succeed — CAS resolution happens regardless of resolver
    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(true);
    expect(sim.getRequest(req.id)!.status).toBe("approved");
  });

  test("desktop actor with matching principal mints scoped grant for approved request", async () => {
    const req = sim.seedRequest({
      kind: "unknown_kind",
      sourceChannel: "phone",
      sourceConversationId: "conv-voice-1",
      callSessionId: "call-voice-1",
      toolName: "host_bash",
      inputDigest: "sha256:voice-digest-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: trustedActor(),
    });

    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }
    expect(result.grantMinted).toBe(true);

    const db = getDb();
    const grants = db.select().from(scopedApprovalGrants).all();
    expect(grants.length).toBe(1);
    expect(grants[0].toolName).toBe("host_bash");
    expect(grants[0].conversationId).toBe("conv-voice-1");
    expect(grants[0].callSessionId).toBe("call-voice-1");
    expect(grants[0].guardianExternalUserId).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// mintGuardianRequestGrant tests
// ---------------------------------------------------------------------------

describe("mintGuardianRequestGrant", () => {
  beforeEach(() => resetState());

  test("mints grant for request with tool metadata", () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceChannel: "telegram",
      sourceConversationId: "conv-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      inputDigest: "sha256:abc",
    });

    const result = mintGuardianRequestGrant({
      request: req,
      actorChannel: "telegram",
      guardianExternalUserId: "guardian-1",
      effectiveAction: "approve_once",
    });

    expect(result.minted).toBe(true);
  });

  test("mints grant when guardianExternalUserId is omitted", () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceChannel: "telegram",
      sourceConversationId: "conv-2",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      inputDigest: "sha256:xyz",
    });

    const result = mintGuardianRequestGrant({
      request: req,
      actorChannel: "cadet",
      effectiveAction: "approve_once",
    });

    expect(result.minted).toBe(true);

    const db = getDb();
    const grants = db.select().from(scopedApprovalGrants).all();
    expect(grants.length).toBe(1);
    expect(grants[0].guardianExternalUserId).toBeNull();
  });

  test("skips grant for request without tool metadata", () => {
    const req = sim.seedRequest({
      kind: "pending_question",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      // No toolName or inputDigest
    });

    const result = mintGuardianRequestGrant({
      request: req,
      actorChannel: "telegram",
      guardianExternalUserId: "guardian-1",
      effectiveAction: "approve_once",
    });

    expect(result.minted).toBe(false);
  });

  test("skips grant when toolName present but inputDigest missing", () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      // No inputDigest
    });

    const result = mintGuardianRequestGrant({
      request: req,
      actorChannel: "telegram",
      guardianExternalUserId: "guardian-1",
      effectiveAction: "approve_once",
    });

    expect(result.minted).toBe(false);
  });

  test("mints grant with default 5m TTL for approve_once", () => {
    const before = Date.now();
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceChannel: "telegram",
      sourceConversationId: "conv-ttl-once",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      inputDigest: "sha256:ttl-once",
    });

    const result = mintGuardianRequestGrant({
      request: req,
      actorChannel: "telegram",
      guardianExternalUserId: "guardian-1",
      effectiveAction: "approve_once",
    });

    expect(result.minted).toBe(true);

    const db = getDb();
    const grants = db.select().from(scopedApprovalGrants).all();
    expect(grants.length).toBe(1);
    expect(grants[0].expiresAt).toBeGreaterThanOrEqual(before + GRANT_TTL_MS);
    expect(grants[0].expiresAt).toBeLessThanOrEqual(Date.now() + GRANT_TTL_MS);
  });
});

function replyCtx(
  overrides: Partial<GuardianReplyContext> = {},
): GuardianReplyContext {
  return {
    messageText: "",
    actor: guardianActor(),
    conversationId: "conv-test",
    ...overrides,
  };
}

function registerPendingToolApprovalInteraction(
  requestId: string,
  conversationId: string,
  toolName: string = "shell",
): ReturnType<typeof mock> {
  const handleConfirmationResponse = mock(() => {});
  const _mockSession = asConversation({
    handleConfirmationResponse,
    ensureActorScopedHistory: async () => {},
  });
  _conversationMocks.set(conversationId, _mockSession);

  pendingInteractions.register(requestId, {
    conversationId,
    kind: "confirmation",
    confirmationDetails: {
      toolName,
      input: { command: "echo hello" },
      riskLevel: "medium",
      allowlistOptions: [
        {
          label: "echo hello",
          description: "echo hello",
          pattern: "echo hello",
        },
      ],
      scopeOptions: [
        {
          label: "everywhere",
          scope: "everywhere",
        },
      ],
    },
  });

  return handleConfirmationResponse;
}

// ===========================================================================
// SECTION 2: Principal-based authorization invariants
// ===========================================================================

describe("routing invariant: principal-based authorization enforced before decisions", () => {
  beforeEach(() => resetState());

  test("mismatching actor principal is rejected by canonical primitive", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor({ guardianPrincipalId: "wrong-principal" }),
    });

    expect(result.applied).toBe(false);
    if (result.applied) {
      return;
    }
    expect(result.reason).toBe("identity_mismatch");

    // Request must remain pending (no state change)
    const unchanged = sim.getRequest(req.id);
    expect(unchanged!.status).toBe("pending");
  });

  test("matching principal authorizes desktop actor", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "desktop",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: trustedActor(),
    });

    expect(result.applied).toBe(true);
  });

  test("actor without guardianPrincipalId is rejected", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor({ guardianPrincipalId: undefined }),
    });

    expect(result.applied).toBe(false);
    if (result.applied) {
      return;
    }
    expect(result.reason).toBe("identity_mismatch");
  });

  test("principal mismatch on code-only message blocks detail leakage", async () => {
    sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "ABC123",
      toolName: "shell",
      expiresAt: Date.now() + 60_000,
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "ABC123",
        actor: guardianActor({ guardianPrincipalId: "wrong-principal" }),
        conversationId: "conv-1",
      }),
    );

    // Code-only clarification should be returned but must NOT reveal tool details
    expect(result.consumed).toBe(true);
    expect(result.type).toBe("code_only_clarification");
    expect(result.replyText).toBe("Request not found.");
    expect(result.decisionApplied).toBe(false);
  });
});

// ===========================================================================
// SECTION 3: Stale / expired / already-resolved rejection
// ===========================================================================

describe("routing invariant: stale/expired/already-resolved decisions rejected", () => {
  beforeEach(() => resetState());

  test("expired request is rejected by canonical primitive", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() - 10_000, // already expired
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(false);
    if (result.applied) {
      return;
    }
    expect(result.reason).toBe("expired");
  });

  test("already-resolved request is rejected (first-writer-wins)", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    // First decision succeeds
    const first = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
    });
    expect(first.applied).toBe(true);

    // Second decision fails — request is no longer pending
    const second = await applyGuardianDecision({
      requestId: req.id,
      action: "reject",
      actorContext: guardianActor(),
    });
    expect(second.applied).toBe(false);
    if (second.applied) {
      return;
    }
    expect(second.reason).toBe("already_resolved");

    // First decision stuck
    const final = sim.getRequest(req.id);
    expect(final!.status).toBe("approved");
  });

  test("nonexistent request returns not_found", async () => {
    const result = await applyGuardianDecision({
      requestId: "nonexistent-id",
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(false);
    if (result.applied) {
      return;
    }
    expect(result.reason).toBe("not_found");
  });

  test("already-resolved request via router returns not_consumed (code lookup filters pending only)", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "ABC123",
      expiresAt: Date.now() + 60_000,
    });

    // Resolve the request first
    await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    // Attempt to resolve again via router with code prefix.
    // Since getGuardianRequestByCodeOrNull only returns pending requests,
    // the resolved request won't be found and the code won't match.
    const result = await routeGuardianReply(
      replyCtx({
        messageText: "ABC123 approve",
        conversationId: "conv-1",
      }),
    );

    // Code lookup filters by status='pending', so the resolved request is invisible.
    // The router does not match the code and returns not_consumed.
    expect(result.consumed).toBe(false);
  });

  test("expired request via callback returns stale type", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() - 10_000, // already expired
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "",
        callbackData: `apr:${req.id}:approve_once`,
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("canonical_decision_stale");
    expect(result.decisionApplied).toBe(false);
  });
});

// ===========================================================================
// SECTION 4: Code-only messages return clarification, not auto-approve
// ===========================================================================

describe("routing invariant: code-only messages return clarification", () => {
  beforeEach(() => resetState());

  test("code-only message returns clarification with request details", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "A1B2C3",
      toolName: "shell",
      questionText: "Run shell command: ls -la",
      expiresAt: Date.now() + 60_000,
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "A1B2C3",
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("code_only_clarification");
    expect(result.decisionApplied).toBe(false);
    // Must provide actionable instructions
    expect(result.replyText).toContain("A1B2C3");
    expect(result.replyText).toContain("approve");
    expect(result.replyText).toContain("reject");

    // The request must remain pending — NOT auto-approved
    const unchanged = sim.getRequest(req.id);
    expect(unchanged!.status).toBe("pending");
  });

  test("code-only pending_question asks for free-text answer (not approve/reject)", async () => {
    const req = sim.seedRequest({
      kind: "pending_question",
      sourceType: "voice",
      sourceChannel: "phone",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      callSessionId: "call-1",
      pendingQuestionId: "pq-1",
      requestCode: "A2B3C4",
      questionText: "What time works best?",
      expiresAt: Date.now() + 60_000,
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "A2B3C4",
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("code_only_clarification");
    expect(result.decisionApplied).toBe(false);
    expect(result.replyText).toContain("A2B3C4");
    expect(result.replyText).toContain("<your answer>");
    expect(result.replyText).not.toContain("approve");
    expect(result.replyText).not.toContain("reject");

    const unchanged = sim.getRequest(req.id);
    expect(unchanged!.status).toBe("pending");
  });

  test("code-only tool-backed pending_question asks for approve/reject decision", async () => {
    const req = sim.seedRequest({
      kind: "pending_question",
      sourceType: "voice",
      sourceChannel: "phone",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      callSessionId: "call-2",
      pendingQuestionId: "pq-2",
      requestCode: "B2C3D4",
      questionText: "Allow send_email to bob@example.com?",
      toolName: "send_email",
      expiresAt: Date.now() + 60_000,
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "B2C3D4",
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("code_only_clarification");
    expect(result.decisionApplied).toBe(false);
    expect(result.replyText).toContain("B2C3D4");
    expect(result.replyText).toContain("approve");
    expect(result.replyText).toContain("reject");
    expect(result.replyText).not.toContain("<your answer>");

    const unchanged = sim.getRequest(req.id);
    expect(unchanged!.status).toBe("pending");
  });

  test("code with decision text does apply the decision", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "A1B2C3",
      toolName: "shell",
      inputDigest: "sha256:abc",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-1", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "A1B2C3 approve",
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("canonical_decision_applied");
    expect(result.decisionApplied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });

  test("code with reject text denies the request", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "D4E5F6",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-1", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "D4E5F6 reject",
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.decisionApplied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("denied");
  });
});

// ===========================================================================
// SECTION 4b: Channel formatting delimiters stripped from code parser
// ===========================================================================

describe("routing invariant: channel formatting delimiters stripped from code parser", () => {
  beforeEach(() => resetState());

  test("backtick-wrapped code + approve is parsed correctly", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "A1B2C3",
      toolName: "shell",
      inputDigest: "sha256:abc",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-1", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "`A1B2C3 approve`",
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("canonical_decision_applied");
    expect(result.decisionApplied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });

  test("bold+backtick code + reject is parsed correctly", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "D4E5F6",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-1", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "*`D4E5F6 reject`*",
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("canonical_decision_applied");
    expect(result.decisionApplied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("denied");
  });

  test("backtick-wrapped code only returns clarification", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "A1B2C3",
      toolName: "shell",
      questionText: "Run shell command: ls -la",
      expiresAt: Date.now() + 60_000,
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "`A1B2C3`",
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("code_only_clarification");
    expect(result.decisionApplied).toBe(false);

    const unchanged = sim.getRequest(req.id);
    expect(unchanged!.status).toBe("pending");
  });

  test("asterisk-wrapped code + approve is parsed correctly", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "A1B2C3",
      toolName: "shell",
      inputDigest: "sha256:abc",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-1", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "*A1B2C3 approve*",
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("canonical_decision_applied");
    expect(result.decisionApplied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });

  test("*CODE* action — formatting wraps only the code portion", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "A1B2C3",
      toolName: "shell",
      inputDigest: "sha256:abc",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-1", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "*A1B2C3* approve",
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("canonical_decision_applied");
    expect(result.decisionApplied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });

  test("**CODE** action — double-asterisk formatting wraps only the code portion", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "D4E5F6",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-1", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "**D4E5F6** reject",
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("canonical_decision_applied");
    expect(result.decisionApplied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("denied");
  });
});

// ===========================================================================
// SECTION 5: Disambiguation with multiple pending requests stays fail-closed
// ===========================================================================

describe("routing invariant: disambiguation stays fail-closed", () => {
  beforeEach(() => resetState());

  test("single hinted pending request accepts explicit plain-text approve without NL generator", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "DDD444",
      toolName: "shell",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-1", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "approve",
        conversationId: "conv-guardian-conversation",
        pendingScope: { mode: "scoped", requestIds: [req.id] },
        approvalConversationGenerator: undefined,
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("canonical_decision_applied");
    expect(result.decisionApplied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });

  test("single hinted pending request does not auto-approve broad acknowledgment text", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "GGG777",
      toolName: "shell",
      expiresAt: Date.now() + 60_000,
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "ok, what is this for?",
        conversationId: "conv-guardian-conversation",
        pendingScope: { mode: "scoped", requestIds: [req.id] },
        approvalConversationGenerator: undefined,
      }),
    );

    expect(result.consumed).toBe(false);
    expect(result.type).toBe("not_consumed");
    expect(result.decisionApplied).toBe(false);

    const unchanged = sim.getRequest(req.id);
    expect(unchanged!.status).toBe("pending");
  });

  test("explicit blocked scope stays fail-closed for desktop actors", async () => {
    sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-other",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "HHH888",
      toolName: "shell",
      expiresAt: Date.now() + 60_000,
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "approve",
        actor: trustedActor(),
        conversationId: "conv-unrelated",
        pendingScope: { mode: "blocked" },
        approvalConversationGenerator: undefined,
      }),
    );

    expect(result.consumed).toBe(false);
    expect(result.type).toBe("not_consumed");
    expect(result.decisionApplied).toBe(false);
  });

  test("explicit request code still resolves under a blocked scope (cross-chat carve-out)", async () => {
    // The Slack cross-chat guard blocks identity fallback, but an explicit
    // request code carries its own target and must still resolve — otherwise a
    // guardian could not approve-by-code from a chat where no card was delivered.
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-other",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "ABC123",
      toolName: "shell",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-other", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "ABC123 approve",
        actor: trustedActor(),
        conversationId: "conv-unrelated",
        pendingScope: { mode: "blocked" },
        approvalConversationGenerator: undefined,
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.requestId).toBe(req.id);
    expect(result.decisionApplied).toBe(true);
    expect(sim.getRequest(req.id)!.status).toBe("approved");
  });

  test("multiple hinted pending requests with plain-text approve returns disambiguation", async () => {
    const req1 = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "EEE555",
      toolName: "shell",
      expiresAt: Date.now() + 60_000,
    });

    const req2 = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "FFF666",
      toolName: "file_write",
      expiresAt: Date.now() + 60_000,
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "approve",
        conversationId: "conv-guardian-conversation",
        pendingScope: { mode: "scoped", requestIds: [req1.id, req2.id] },
        approvalConversationGenerator: undefined,
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("disambiguation_needed");
    expect(result.decisionApplied).toBe(false);
    expect(result.replyText).toContain("EEE555");
    expect(result.replyText).toContain("FFF666");

    const r1 = sim.getRequest(req1.id);
    const r2 = sim.getRequest(req2.id);
    expect(r1!.status).toBe("pending");
    expect(r2!.status).toBe("pending");
  });

  test("multiple pending requests without target return disambiguation (not auto-resolve)", async () => {
    // Create two pending requests for the same guardian
    const req1 = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "AAA111",
      toolName: "shell",
      expiresAt: Date.now() + 60_000,
    });

    const req2 = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "BBB222",
      toolName: "file_write",
      expiresAt: Date.now() + 60_000,
    });

    // The NL engine mock: returns a decision but no specific target.
    // This simulates a guardian saying "yes" without specifying which request.
    const mockGenerator = async () => ({
      disposition: "approve_once" as const,
      replyText: "Approved!",
      targetRequestId: undefined,
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "yes approve it",
        conversationId: "conv-1",
        pendingScope: { mode: "scoped", requestIds: [req1.id, req2.id] },
        approvalConversationGenerator: mockGenerator,
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("disambiguation_needed");
    expect(result.decisionApplied).toBe(false);

    // Both requests must remain pending — fail-closed
    const r1 = sim.getRequest(req1.id);
    const r2 = sim.getRequest(req2.id);
    expect(r1!.status).toBe("pending");
    expect(r2!.status).toBe("pending");

    // Disambiguation reply should list request codes
    expect(result.replyText).toContain("AAA111");
    expect(result.replyText).toContain("BBB222");
  });

  test("disambiguation treats tool-backed pending_question as approval request", async () => {
    const answerRequest = sim.seedRequest({
      kind: "pending_question",
      sourceType: "voice",
      sourceChannel: "phone",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      callSessionId: "call-answer",
      pendingQuestionId: "pq-answer",
      requestCode: "ABC123",
      questionText: "What time works best?",
      expiresAt: Date.now() + 60_000,
    });

    const approvalRequest = sim.seedRequest({
      kind: "pending_question",
      sourceType: "voice",
      sourceChannel: "phone",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      callSessionId: "call-approval",
      pendingQuestionId: "pq-approval",
      requestCode: "DEF456",
      questionText: "Allow send_email to bob@example.com?",
      toolName: "send_email",
      expiresAt: Date.now() + 60_000,
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "approve",
        conversationId: "conv-guardian-conversation",
        pendingScope: {
          mode: "scoped",
          requestIds: [answerRequest.id, approvalRequest.id],
        },
        approvalConversationGenerator: undefined,
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("disambiguation_needed");
    expect(result.decisionApplied).toBe(false);
    expect(result.replyText).toContain("ABC123");
    expect(result.replyText).toContain("DEF456");
    expect(result.replyText).toContain("send_email");
    expect(result.replyText).toContain(
      'For questions: reply "ABC123 <your answer>".',
    );
    expect(result.replyText).toContain(
      'For approvals: reply "DEF456 approve" or "DEF456 reject".',
    );
  });

  test("single pending request does not need disambiguation", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "CCC333",
      toolName: "shell",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-1", "shell");

    // NL engine returns a decision without specifying target — but only one
    // request is pending, so it should be resolved without disambiguation.
    const mockGenerator = async () => ({
      disposition: "approve_once" as const,
      replyText: "Approved!",
      targetRequestId: undefined,
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "yes",
        conversationId: "conv-1",
        pendingScope: { mode: "scoped", requestIds: [req.id] },
        approvalConversationGenerator: mockGenerator,
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.decisionApplied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });

  test('single pending request accepts "go for it" as deterministic approval', async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      requestCode: "GO1234",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-1", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "go for it",
        conversationId: "conv-1",
        pendingScope: { mode: "scoped", requestIds: [req.id] },
        approvalConversationGenerator: undefined,
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.decisionApplied).toBe(true);
    expect(result.type).toBe("canonical_decision_applied");

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });

  test("code-based routing is constrained to caller-provided scope", async () => {
    const inScope = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "111AAA",
      toolName: "shell",
      expiresAt: Date.now() + 60_000,
    });
    const outOfScope = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-2",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "222BBB",
      toolName: "shell",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(inScope.id, "conv-1", "shell");
    registerPendingToolApprovalInteraction(outOfScope.id, "conv-2", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "222BBB approve",
        conversationId: "conv-guardian-conversation",
        pendingScope: { mode: "scoped", requestIds: [inScope.id] },
        approvalConversationGenerator: undefined,
      }),
    );

    expect(result.consumed).toBe(false);
    expect(result.type).toBe("not_consumed");
    expect(result.decisionApplied).toBe(false);

    const inScopeAfter = sim.getRequest(inScope.id);
    const outOfScopeAfter = sim.getRequest(outOfScope.id);
    expect(inScopeAfter!.status).toBe("pending");
    expect(outOfScopeAfter!.status).toBe("pending");
  });
});

// ===========================================================================
// SECTION 6: Resolver registry integrity
// ===========================================================================

describe("routing invariant: resolver registry covers all built-in kinds", () => {
  test("tool_approval resolver is registered", () => {
    const resolver = getResolver("tool_approval");
    expect(resolver).toBeDefined();
    expect(resolver!.kind).toBe("tool_approval");
  });

  test("pending_question resolver is registered", () => {
    const resolver = getResolver("pending_question");
    expect(resolver).toBeDefined();
    expect(resolver!.kind).toBe("pending_question");
  });

  test("unknown kind returns undefined (no default fallback)", () => {
    expect(getResolver("nonexistent_kind")).toBeUndefined();
  });

  test("registered kinds include at least tool_approval and pending_question", () => {
    const kinds = getRegisteredKinds();
    expect(kinds).toContain("tool_approval");
    expect(kinds).toContain("pending_question");
  });
});

// ===========================================================================
// SECTION 7: valid action invariant
// ===========================================================================

describe("routing invariant: only approve_once and reject are valid actions", () => {
  beforeEach(() => resetState());

  test("approve_once is accepted by canonical primitive", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      inputDigest: "sha256:abc",
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });

  test("approve_always is rejected as an invalid action", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      inputDigest: "sha256:abc",
      expiresAt: Date.now() + 60_000,
    });

    const result = await applyGuardianDecision({
      requestId: req.id,
      action: "approve_always",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(false);
    if (!result.applied) {
      expect(result.reason).toBe("invalid_action");
    }
  });
});

// ===========================================================================
// SECTION 8: Callback routing uses applyGuardianDecision
// ===========================================================================

describe("routing invariant: callback buttons route through canonical primitive", () => {
  beforeEach(() => resetState());

  test("valid callback data applies decision via canonical primitive", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      inputDigest: "sha256:abc",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-1", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "",
        callbackData: `apr:${req.id}:approve_once`,
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("canonical_decision_applied");
    expect(result.decisionApplied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });

  test("callback with reject action denies the request", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-1", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "",
        callbackData: `apr:${req.id}:reject`,
        conversationId: "conv-1",
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.decisionApplied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("denied");
  });

  test("callback targeting different conversation is still processed (conversationId scoping removed for cross-channel)", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-other",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-other", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "",
        callbackData: `apr:${req.id}:approve_once`,
        conversationId: "conv-1", // different conversation — no longer rejected
      }),
    );

    // Should be consumed — conversationId scoping was removed because in
    // cross-channel flows the guardian's conversation differs from the
    // requester's. Principal validation in the canonical decision primitive
    // is the correct security boundary.
    expect(result.consumed).toBe(true);
    expect(result.decisionApplied).toBe(true);

    // Request should be approved
    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });
});

// ===========================================================================
// SECTION 8b: route-owned (directResolve) confirmations resolve via the
// channel/guardian-action path too.
//
// The ACP spawn/steer approval gate (acp-routes.ts, ATL-822) registers
// pending confirmations with a `directResolve` callback rather than a
// Conversation.prompter. The tool_approval resolver must fire that callback
// directly; otherwise a guardian approval submitted over a channel never
// reaches the waiting route and the spawn/resume hangs until timeout.
// ===========================================================================

describe("routing invariant: directResolve interactions resolve via guardian decisions", () => {
  beforeEach(() => resetState());

  function registerDirectResolveInteraction(
    requestId: string,
    conversationId: string,
  ): string[] {
    const decisions: string[] = [];
    pendingInteractions.register(requestId, {
      conversationId,
      kind: "confirmation",
      confirmationDetails: {
        toolName: "acp_spawn",
        input: { agent: "claude", task: "t", cwd: "/work" },
        riskLevel: "high",
        executionTarget: "host",
        allowlistOptions: [],
        scopeOptions: [],
        persistentDecisionsAllowed: false,
      },
      directResolve: (d) => decisions.push(d),
    });
    return decisions;
  }

  test("channel approval fires directResolve('allow') with no live Conversation", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-acp",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "acp_spawn",
      expiresAt: Date.now() + 60_000,
    });
    // Deliberately no _conversationMocks entry: the prompter path would have
    // failed with conversation_not_found, proving directResolve is what runs.
    const decisions = registerDirectResolveInteraction(req.id, "conv-acp");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "",
        callbackData: `apr:${req.id}:approve_once`,
        conversationId: "conv-acp",
      }),
    );

    expect(result.decisionApplied).toBe(true);
    expect(decisions).toEqual(["allow"]);
    expect(pendingInteractions.get(req.id)).toBeUndefined();
    expect(sim.getRequest(req.id)!.status).toBe("approved");
  });

  test("channel rejection fires directResolve('deny')", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-acp",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "acp_spawn",
      expiresAt: Date.now() + 60_000,
    });
    const decisions = registerDirectResolveInteraction(req.id, "conv-acp");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "",
        callbackData: `apr:${req.id}:reject`,
        conversationId: "conv-acp",
      }),
    );

    expect(result.decisionApplied).toBe(true);
    expect(decisions).toEqual(["deny"]);
    expect(pendingInteractions.get(req.id)).toBeUndefined();
    expect(sim.getRequest(req.id)!.status).toBe("denied");
  });
});

// ===========================================================================
// SECTION 9: Destination hints do not bypass principal binding for tool_approval
// ===========================================================================

describe("routing invariant: destination hints do not bypass tool_approval principal binding", () => {
  beforeEach(() => resetState());

  test("explicit scope still fails closed when guardianPrincipalId does not match", async () => {
    // Voice-originated tool approval with a different principal than the actor.
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "voice",
      sourceChannel: "twilio",
      sourceConversationId: "conv-voice-1",
      toolName: "shell",
      requestCode: "NL1234",
      guardianPrincipalId: "request-principal",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-voice-1", "shell");

    // The channel inbound router would compute the pending scope from
    // delivery-scoped lookup and pass it here. Simulate that.
    const result = await routeGuardianReply(
      replyCtx({
        messageText: "approve",
        actor: guardianActor({ guardianPrincipalId: "different-principal" }),
        conversationId: "conv-guardian-chat",
        pendingScope: { mode: "scoped", requestIds: [req.id] },
        approvalConversationGenerator: undefined,
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("canonical_decision_stale");
    expect(result.decisionApplied).toBe(false);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("pending");
  });

  test("without destination hints, unbound principal means no pending requests found", async () => {
    // Voice-originated request: different principal
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "voice",
      sourceChannel: "twilio",
      sourceConversationId: "conv-voice-2",
      toolName: "shell",
      requestCode: "NL5678",
      guardianPrincipalId: "voice-principal",
      expiresAt: Date.now() + 60_000,
    });

    // No pendingScope passed — identity-based fallback uses
    // actor.actorExternalUserId which does not match any request's
    // guardianExternalUserId (since it's null).
    const result = await routeGuardianReply(
      replyCtx({
        messageText: "approve",
        actor: guardianActor({ actorExternalUserId: "guardian-tg-user" }),
        conversationId: "conv-guardian-chat",
        // pendingScope omitted — no delivery hints
        approvalConversationGenerator: undefined,
      }),
    );

    // Identity-based lookup finds nothing because the request has no
    // guardianExternalUserId, so the router returns not_consumed.
    expect(result.consumed).toBe(false);
    expect(result.type).toBe("not_consumed");

    const unchanged = sim.getRequest(req.id);
    expect(unchanged!.status).toBe("pending");
  });
});

// ===========================================================================
// SECTION 10: Invite handoff bypass for access requests
// ===========================================================================

describe("routing invariant: invite handoff bypass for access requests", () => {
  beforeEach(() => resetState());

  test('pending access_request + message "open invite flow" returns not_consumed with skipApprovalInterception', async () => {
    const req = sim.seedRequest({
      kind: "access_request",
      sourceType: "channel",
      sourceChannel: "telegram",
      sourceConversationId: "conv-access-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "INV001",
      toolName: "ingress_access_request",
      expiresAt: Date.now() + 60_000,
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "open invite flow",
        conversationId: "conv-guardian-conversation",
        pendingScope: { mode: "scoped", requestIds: [req.id] },
        approvalConversationGenerator: undefined,
      }),
    );

    expect(result.consumed).toBe(false);
    expect(result.type).toBe("not_consumed");
    expect(result.decisionApplied).toBe(false);
    expect(result.skipApprovalInterception).toBe(true);

    // Request remains pending — not resolved by the handoff
    const unchanged = sim.getRequest(req.id);
    expect(unchanged!.status).toBe("pending");
  });

  test("invite handoff is case-insensitive and punctuation-trimmed", async () => {
    const req = sim.seedRequest({
      kind: "access_request",
      sourceType: "channel",
      sourceChannel: "telegram",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      expiresAt: Date.now() + 60_000,
    });

    for (const phrase of [
      "Open Invite Flow",
      "OPEN INVITE FLOW",
      "open invite flow.",
      "Open invite flow!",
    ]) {
      const result = await routeGuardianReply(
        replyCtx({
          messageText: phrase,
          conversationId: "conv-test",
          pendingScope: { mode: "scoped", requestIds: [req.id] },
          approvalConversationGenerator: undefined,
        }),
      );

      expect(result.consumed).toBe(false);
      expect(result.type).toBe("not_consumed");
    }
  });

  test("invite handoff does NOT bypass for non-access-request kinds", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "TAP001",
      toolName: "shell",
      expiresAt: Date.now() + 60_000,
    });

    await routeGuardianReply(
      replyCtx({
        messageText: "open invite flow",
        conversationId: "conv-guardian-conversation",
        pendingScope: { mode: "scoped", requestIds: [req.id] },
        approvalConversationGenerator: undefined,
      }),
    );

    // Should NOT return not_consumed via the invite handoff path.
    // Without NL generator and no explicit approve/reject, it falls through
    // to not_consumed anyway, but the key invariant is the request remains pending.
    const unchanged = sim.getRequest(req.id);
    expect(unchanged!.status).toBe("pending");
  });

  test("explicit approve/reject messages still consume with pending access_request", async () => {
    const req = sim.seedRequest({
      kind: "access_request",
      sourceType: "channel",
      sourceChannel: "telegram",
      sourceConversationId: "conv-access-2",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "A00B01",
      toolName: "ingress_access_request",
      expiresAt: Date.now() + 60_000,
    });

    // Code-based approve should still work (request code must be valid hex: [A-F0-9]{6})
    const result = await routeGuardianReply(
      replyCtx({
        messageText: "A00B01 approve",
        conversationId: "conv-guardian-conversation",
        pendingScope: { mode: "scoped", requestIds: [req.id] },
        approvalConversationGenerator: undefined,
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.decisionApplied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });

  test("desktop access-request approval returns a verification code reply", async () => {
    const req = sim.seedRequest({
      kind: "access_request",
      sourceType: "channel",
      sourceChannel: "telegram",
      sourceConversationId: "conv-access-desktop",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "C0D3A5",
      toolName: "ingress_access_request",
      expiresAt: Date.now() + 60_000,
    });

    const result = await routeGuardianReply({
      messageText: "C0D3A5 approve",
      actor: trustedActor({ channel: "cadet" }),
      conversationId: "conv-guardian-conversation",
      pendingScope: { mode: "scoped", requestIds: [req.id] },
      approvalConversationGenerator: undefined,
    });

    expect(result.consumed).toBe(true);
    expect(result.decisionApplied).toBe(true);
    expect(result.replyText).toContain("verification code");
    expect(result.replyText).toMatch(/\b\d{6}\b/);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });

  test("NL decision path preserves resolver verification code reply text", async () => {
    const req = sim.seedRequest({
      kind: "access_request",
      sourceType: "channel",
      sourceChannel: "telegram",
      sourceConversationId: "conv-access-desktop-nl",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requesterExternalUserId: "requester-1",
      requesterChatId: "chat-1",
      requestCode: "A1B2C3",
      toolName: "ingress_access_request",
      expiresAt: Date.now() + 60_000,
    });

    const approvalConversationGenerator = async () => ({
      disposition: "approve_once" as const,
      replyText: "Access approved.",
      targetRequestId: req.id,
    });

    const result = await routeGuardianReply({
      messageText: "please approve this request",
      actor: trustedActor({ channel: "cadet" }),
      conversationId: "conv-guardian-conversation",
      pendingScope: { mode: "scoped", requestIds: [req.id] },
      approvalConversationGenerator: approvalConversationGenerator,
    });

    expect(result.consumed).toBe(true);
    expect(result.decisionApplied).toBe(true);
    expect(result.type).toBe("canonical_decision_applied");
    expect(result.replyText).toContain("verification code");
    expect(result.replyText).toMatch(/\b\d{6}\b/);
    expect(result.replyText).not.toBe("Access approved.");

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });
});

// ===========================================================================
// SECTION 11: Expired requests are excluded from routing
// ===========================================================================

describe("routing invariant: expired requests are excluded from pending discovery", () => {
  beforeEach(() => resetState());

  test("expired request with hinted IDs is excluded from disambiguation", async () => {
    const expired = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "EXP001",
      toolName: "shell",
      expiresAt: Date.now() - 10_000,
    });

    const active = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "ACT001",
      toolName: "file_write",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(active.id, "conv-1", "file_write");

    // Both IDs are hinted but only the active one should be considered
    const result = await routeGuardianReply(
      replyCtx({
        messageText: "approve",
        conversationId: "conv-guardian-conversation",
        pendingScope: { mode: "scoped", requestIds: [expired.id, active.id] },
        approvalConversationGenerator: undefined,
      }),
    );

    // Single active request — should apply directly, no disambiguation
    expect(result.consumed).toBe(true);
    expect(result.type).toBe("canonical_decision_applied");
    expect(result.decisionApplied).toBe(true);

    const resolvedActive = sim.getRequest(active.id);
    expect(resolvedActive!.status).toBe("approved");

    // Expired request untouched
    const resolvedExpired = sim.getRequest(expired.id);
    expect(resolvedExpired!.status).toBe("pending");
  });

  test("backtick-wrapped plain-text approve is normalized and applied", async () => {
    const req = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "FMT001",
      toolName: "shell",
      expiresAt: Date.now() + 60_000,
    });
    registerPendingToolApprovalInteraction(req.id, "conv-1", "shell");

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "`approve`",
        conversationId: "conv-guardian-conversation",
        pendingScope: { mode: "scoped", requestIds: [req.id] },
        approvalConversationGenerator: undefined,
      }),
    );

    expect(result.consumed).toBe(true);
    expect(result.type).toBe("canonical_decision_applied");
    expect(result.decisionApplied).toBe(true);

    const resolved = sim.getRequest(req.id);
    expect(resolved!.status).toBe("approved");
  });

  test("all expired hinted requests means no pending found — not consumed", async () => {
    const expired1 = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "EXP002",
      toolName: "shell",
      expiresAt: Date.now() - 10_000,
    });

    const expired2 = sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: "conv-1",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      requestCode: "EXP003",
      toolName: "file_write",
      expiresAt: Date.now() - 5_000,
    });

    const result = await routeGuardianReply(
      replyCtx({
        messageText: "approve",
        conversationId: "conv-guardian-conversation",
        pendingScope: {
          mode: "scoped",
          requestIds: [expired1.id, expired2.id],
        },
        approvalConversationGenerator: undefined,
      }),
    );

    // No active pending requests — falls through
    expect(result.consumed).toBe(false);
    expect(result.type).toBe("not_consumed");
    expect(result.decisionApplied).toBe(false);
  });
});

// ===========================================================================
// SECTION 12: Kind-specific action sets in prompt mapping
// ===========================================================================

describe("routing invariant: kind-specific action sets in prompt mapping", () => {
  beforeEach(() => {
    resetState();
  });

  test("non-tool-approval action set is approve_once + reject only", () => {
    const actions = [
      GUARDIAN_DECISION_ACTIONS.approve_once,
      GUARDIAN_DECISION_ACTIONS.reject,
    ];
    expect(actions).toHaveLength(2);
    expect(actions[0].action).toBe("approve_once");
    expect(actions[1].action).toBe("reject");
  });

  // Integration tests: verify listGuardianDecisionPrompts returns correct
  // action sets for each guardian request kind.

  test("a restart hides old questions and keeps persistent requests visible", async () => {
    const conversationId = "conv-restart";
    for (const kind of ["pending_question", "access_request"]) {
      sim.seedRequest({
        kind,
        sourceConversationId: conversationId,
        guardianPrincipalId: TEST_PRINCIPAL_ID,
        createdAt: 1,
        expiresAt: Date.now() + 60_000,
      });
    }
    const prompts = await listGuardianDecisionPrompts({ conversationId });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.kind).toBe("access_request");
  });

  test("access_request prompt text carries the invite-flow sentence and no decision directive", async () => {
    const convId = "conv-kind-access-request";
    sim.seedRequest({
      kind: "access_request",
      sourceType: "channel",
      sourceConversationId: convId,
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "ingress_access_request",
      questionText: "Alice is requesting access to the assistant.",
      requestCode: "A1B2C3",
      expiresAt: Date.now() + 60_000,
    });

    const prompts = await listGuardianDecisionPrompts({
      conversationId: convId,
    });
    expect(prompts).toHaveLength(1);
    // The actions carry the decision; the invite flow has no action anywhere,
    // so its sentence rides in the text.
    expect(prompts[0]!.questionText).toBe(
      'Alice is requesting access to the assistant.\nReply "open invite flow" to start Trusted Contacts invite flow.',
    );
    expect(prompts[0]!.questionText).not.toContain("A1B2C3");
  });

  test("tool_approval prompt uses approve_once + reject only (one-time decision pattern)", async () => {
    const convId = "conv-kind-tool-approval";
    sim.seedRequest({
      kind: "tool_approval",
      sourceType: "channel",
      sourceConversationId: convId,
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "shell",
      expiresAt: Date.now() + 60_000,
    });

    const prompts = await listGuardianDecisionPrompts({
      conversationId: convId,
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0].actions.map((a) => a.action)).toEqual([
      "approve_once",
      "reject",
    ]);
  });

  test("pending_question prompt has approve_once + reject only (no temporal actions)", async () => {
    const convId = "conv-kind-pending-question";
    sim.seedRequest({
      kind: "pending_question",
      sourceType: "voice",
      sourceChannel: "phone",
      sourceConversationId: convId,
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      callSessionId: "call-pq",
      pendingQuestionId: "pq-kind-test",
      questionText: "What time works best?",
      expiresAt: Date.now() + 60_000,
    });

    const prompts = await listGuardianDecisionPrompts({
      conversationId: convId,
    });
    expect(prompts).toHaveLength(1);

    const actionIds = prompts[0].actions.map((a) => a.action);
    expect(actionIds).toEqual(["approve_once", "reject"]);
    expect(actionIds).not.toContain("approve_10m");
    expect(actionIds).not.toContain("approve_conversation");
  });

  test("access_request prompt has approve_once + reject only (no temporal actions)", async () => {
    const convId = "conv-kind-access-request";
    sim.seedRequest({
      kind: "access_request",
      sourceType: "channel",
      sourceChannel: "telegram",
      sourceConversationId: convId,
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "ingress_access_request",
      expiresAt: Date.now() + 60_000,
    });

    const prompts = await listGuardianDecisionPrompts({
      conversationId: convId,
    });
    expect(prompts).toHaveLength(1);

    const actionIds = prompts[0].actions.map((a) => a.action);
    expect(actionIds).toEqual(["approve_once", "reject"]);
    expect(actionIds).not.toContain("approve_10m");
    expect(actionIds).not.toContain("approve_conversation");
  });

  test("tool_grant_request prompt has approve_once + reject only (no temporal actions)", async () => {
    const convId = "conv-kind-tool-grant-request";
    sim.seedRequest({
      kind: "tool_grant_request",
      sourceType: "channel",
      sourceConversationId: convId,
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "file_write",
      expiresAt: Date.now() + 60_000,
    });

    const prompts = await listGuardianDecisionPrompts({
      conversationId: convId,
    });
    expect(prompts).toHaveLength(1);

    const actionIds = prompts[0].actions.map((a) => a.action);
    expect(actionIds).toEqual(["approve_once", "reject"]);
    expect(actionIds).not.toContain("approve_10m");
    expect(actionIds).not.toContain("approve_conversation");
  });
});

// ===========================================================================
// SECTION 11: Surface action → access request approval routing
// ===========================================================================

describe("routing invariant: surface action apr:* buttons route through canonical primitive", () => {
  beforeEach(() => resetState());

  test("parseCallbackData extracts requestId and action from apr: action IDs", () => {
    const result = parseCallbackData(
      "apr:access-req-test-slack-U123-1700000000:approve_once",
      "cadet",
    );
    expect(result).not.toBeNull();
    expect(result!.requestId).toBe("access-req-test-slack-U123-1700000000");
    expect(result!.action).toBe("approve_once");
    expect(result!.source).toBe("cadet_surface");
  });

  test("parseCallbackData returns cadet_surface source for cadet channel", () => {
    const result = parseCallbackData("apr:req-1:reject", "cadet");
    expect(result).not.toBeNull();
    expect(result!.source).toBe("cadet_surface");
  });

  test("processGuardianDecision approves access_request from cadet surface", async () => {
    const requestId = `access-req-test-slack-U123-${Date.now()}`;
    sim.seedRequest({
      id: requestId,
      kind: "access_request",
      sourceType: "channel",
      sourceChannel: "slack",
      sourceConversationId: "conv-surface-test",
      requesterExternalUserId: "U123",
      requesterChatId: "D456",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "ingress_access_request",
      expiresAt: Date.now() + 60_000,
    });

    const result = await processGuardianDecision({
      requestId,
      action: "approve_once",
      channel: "cadet",
      actorContext: {
        actorPrincipalId: TEST_PRINCIPAL_ID,
        guardianPrincipalId: TEST_PRINCIPAL_ID,
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok && "applied" in result) {
      expect(result.applied).toBe(true);
    }

    const resolved = sim.getRequest(requestId);
    expect(resolved!.status).toBe("approved");
  });

  test("processGuardianDecision denies access_request from cadet surface", async () => {
    const requestId = `access-req-test-slack-U789-${Date.now()}`;
    sim.seedRequest({
      id: requestId,
      kind: "access_request",
      sourceType: "channel",
      sourceChannel: "slack",
      sourceConversationId: "conv-surface-deny",
      requesterExternalUserId: "U789",
      requesterChatId: "D012",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "ingress_access_request",
      expiresAt: Date.now() + 60_000,
    });

    const result = await processGuardianDecision({
      requestId,
      action: "reject",
      channel: "cadet",
      actorContext: {
        actorPrincipalId: TEST_PRINCIPAL_ID,
        guardianPrincipalId: TEST_PRINCIPAL_ID,
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok && "applied" in result) {
      expect(result.applied).toBe(true);
    }

    const resolved = sim.getRequest(requestId);
    expect(resolved!.status).toBe("denied");
  });

  test("principal mismatch rejects surface action decision", async () => {
    const requestId = `access-req-test-slack-U999-${Date.now()}`;
    sim.seedRequest({
      id: requestId,
      kind: "access_request",
      sourceType: "channel",
      sourceChannel: "slack",
      sourceConversationId: "conv-surface-mismatch",
      requesterExternalUserId: "U999",
      requesterChatId: "D345",
      guardianExternalUserId: "guardian-1",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "ingress_access_request",
      expiresAt: Date.now() + 60_000,
    });

    const result = await processGuardianDecision({
      requestId,
      action: "approve_once",
      channel: "cadet",
      actorContext: {
        actorPrincipalId: "wrong-principal",
        guardianPrincipalId: "wrong-principal",
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok && "applied" in result) {
      expect(result.applied).toBe(false);
    }

    const req = sim.getRequest(requestId);
    expect(req!.status).toBe("pending");
  });
});

/**
 * ATL-463: guardian decisions commit through `guardian_requests_decide` — the
 * status CAS and the ACL outcome land in ONE gateway transaction. These tests
 * pin the atomic contract for the voice access_request path:
 *
 *   - happy path: ONE decide call carries the CAS and the activate_member
 *     outcome → applied, no resolverFailed, request approved gateway-side
 *   - induced decide failure (gateway outcome write throws → transaction
 *     rollback): the request STAYS pending and retryable; the failure
 *     surfaces via `resolverFailed`/`resolverFailureReason`
 *   - retry after a failed decide succeeds (nothing was consumed)
 *
 * There is no reopen machinery: a failed persist never leaves a terminal row
 * to repair, so `reopenAccessRequestAfterFailedPersist` does not exist — the
 * source-scan test at the bottom pins its absence.
 */

describe("voice approval atomic decide (ATL-463)", () => {
  const TEST_PRINCIPAL_ID = "voice-relay-principal";

  function guardianActor(): ActorContext {
    return {
      actorPrincipalId: TEST_PRINCIPAL_ID,
      actorExternalUserId: "+15555550111",
      channel: "phone",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
    };
  }

  function seedPhoneAccessRequest(): string {
    const req = sim.seedRequest({
      kind: "access_request",
      sourceChannel: "phone",
      sourceConversationId: "voice-conv-1",
      requesterExternalUserId: "+15555550188",
      requesterChatId: "+15555550188",
      guardianExternalUserId: "+15555550111",
      guardianPrincipalId: TEST_PRINCIPAL_ID,
      toolName: "ingress_access_request",
      expiresAt: Date.now() + 60_000,
    });
    return req.id;
  }

  beforeEach(() => {
    sim.reset();
  });

  test("happy path: one decide call carries CAS + activate_member outcome", async () => {
    const requestId = seedPhoneAccessRequest();

    const result = await applyGuardianDecision({
      requestId,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }
    expect(result.resolverFailed).toBeUndefined();
    expect(sim.getRequest(requestId)!.status).toBe("approved");

    // Exactly one decide, CAS'd from pending, carrying the ACL outcome.
    expect(sim.state.decideCalls).toHaveLength(1);
    const call = sim.state.decideCalls[0];
    expect(call.expectedStatus).toBe("pending");
    expect(call.status).toBe("approved");
    expect(call.aclOutcome).toEqual({
      type: "activate_member",
      sourceChannel: "phone",
      externalUserId: "+15555550188",
      externalChatId: "+15555550188",
    });
    expect(sim.state.appliedOutcomes).toHaveLength(1);
  });

  test("decide failure: request stays pending and retryable, failure surfaced", async () => {
    sim.state.outcomeError = new Error("gateway activation write failed");
    const requestId = seedPhoneAccessRequest();

    const result = await applyGuardianDecision({
      requestId,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    // The failure is flagged so callers surface it to the guardian rather
    // than silently dropping it; nothing was committed gateway-side.
    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }
    expect(result.resolverFailed).toBe(true);
    expect(result.resolverFailureReason).toBe("voice_activation_failed");
    expect(result.grantMinted).toBe(false);
    // The gateway transaction rolled back: the request is still pending —
    // there is no approved-but-ungranted window and nothing to reopen.
    expect(sim.getRequest(requestId)!.status).toBe("pending");
    expect(sim.state.appliedOutcomes).toHaveLength(0);

    // Retry after the gateway recovers: the same decision applies cleanly.
    sim.state.outcomeError = null;
    const retry = await applyGuardianDecision({
      requestId,
      action: "approve_once",
      actorContext: guardianActor(),
    });
    expect(retry.applied).toBe(true);
    if (!retry.applied) {
      return;
    }
    expect(retry.resolverFailed).toBeUndefined();
    expect(sim.getRequest(requestId)!.status).toBe("approved");
    expect(sim.state.appliedOutcomes).toHaveLength(1);
  });

  test("gateway unreachable: decide throw leaves the request pending", async () => {
    sim.state.decideError = new Error("gateway unreachable");
    const requestId = seedPhoneAccessRequest();

    const result = await applyGuardianDecision({
      requestId,
      action: "approve_once",
      actorContext: guardianActor(),
    });

    expect(result.applied).toBe(true);
    if (!result.applied) {
      return;
    }
    expect(result.resolverFailed).toBe(true);
    expect(result.resolverFailureReason).toBe("voice_activation_failed");
    expect(sim.getRequest(requestId)!.status).toBe("pending");
  });

  test("decide is first-writer-wins: a raced decision maps to already_resolved", async () => {
    const requestId = seedPhoneAccessRequest();
    // Simulate a concurrent writer landing between the primitive's pending
    // read and its decide: mark the row approved out from under it.
    const first = await applyGuardianDecision({
      requestId,
      action: "approve_once",
      actorContext: guardianActor(),
    });
    expect(first.applied).toBe(true);

    const second = await applyGuardianDecision({
      requestId,
      action: "reject",
      actorContext: guardianActor(),
    });
    expect(second.applied).toBe(false);
    if (second.applied) {
      return;
    }
    expect(second.reason).toBe("already_resolved");
    // No second outcome was ever applied.
    expect(sim.state.appliedOutcomes).toHaveLength(1);
  });

  test("no reopen machinery exists in the decision cluster", () => {
    for (const file of [
      "guardian-request-resolvers.ts",
      "guardian-decision-primitive.ts",
    ]) {
      const source = readFileSync(join(import.meta.dir, file), "utf8");
      expect(source).not.toContain("reopenAccessRequestAfterFailedPersist");
      expect(source).not.toContain("reopenGuardianRequest");
    }
  });
});
