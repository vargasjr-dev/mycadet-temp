/** In-memory guardian requests and deliveries for the gateway IPC transport.
 * Tests seed rows and inject read or decision failures via the returned state.
 */
import { randomUUID } from "node:crypto";
import { beforeEach } from "bun:test";

import {
  CreateGuardianRequestDeliveryIpcParamsSchema,
  CreateGuardianRequestIpcParamsSchema,
  type DecideGuardianRequestIpcParams,
  DecideGuardianRequestIpcParamsSchema,
  type DecideGuardianRequestIpcResponse,
  DELIVERY_STATUS,
  deriveGuardianRequestSourceType,
  ExpireGuardianRequestIpcParamsSchema,
  GetGuardianRequestByCallSessionIpcParamsSchema,
  GetGuardianRequestByCodeIpcParamsSchema,
  GetGuardianRequestByPendingQuestionIpcParamsSchema,
  GetGuardianRequestIpcParamsSchema,
  GUARDIAN_REQUESTS_IPC_METHODS as methods,
  type GuardianRequestDeliveryWire,
  GuardianRequestInScopeIpcParamsSchema,
  type GuardianRequestWire,
  INTERACTION_BOUND_KINDS,
  isGuardianRequestExpired,
  ListExpiredPendingGuardianRequestsIpcParamsSchema,
  ListGuardianRequestDeliveriesByChatIpcParamsSchema,
  ListGuardianRequestDeliveriesIpcParamsSchema,
  ListGuardianRequestsIpcParamsSchema,
  ListPendingGuardianRequestsByDestinationIpcParamsSchema,
  ListPendingGuardianRequestsByScopeIpcParamsSchema,
  UpdateGuardianRequestDeliveryIpcParamsSchema,
  UpdateGuardianRequestIpcParamsSchema,
} from "@mycadet/gateway-client";

import { useGatewayRequests } from "./requests-mock.js";

export type SimGuardianRequest = GuardianRequestWire;
export type SimGuardianDelivery = GuardianRequestDeliveryWire;

type SeedRequestParams = Partial<SimGuardianRequest> & { kind: string };

type SeedDeliveryParams = Partial<SimGuardianDelivery> & {
  requestId: string;
  destinationChannel: string;
};

export interface DecideParams {
  id: string;
  expectedStatus: "pending";
  status: "approved" | "denied";
  decidedByExternalUserId?: string;
  decidedByPrincipalId?: string;
  answerText?: string;
  aclOutcome?: Record<string, unknown> & { type: string };
}

export interface MintedSession {
  sessionId: string;
  secret: string;
  challengeHash: string;
  expiresAt: number;
  ttlSeconds: number;
}

let codeCounter = 0;
function generateCode(): string {
  codeCounter += 1;
  return (0xa00000 + codeCounter).toString(16).toUpperCase().slice(0, 6);
}

export function createGuardianGatewaySim() {
  const requests = new Map<string, SimGuardianRequest>();
  const deliveries: SimGuardianDelivery[] = [];

  const state: {
    decideError: Error | null;
    outcomeError: Error | null;
    readError: Error | null;
    beforeDecide: (() => void) | null;
    decideCalls: DecideParams[];
    appliedOutcomes: Array<Record<string, unknown> & { type: string }>;
    mintedSecret: string;
  } = {
    decideError: null,
    outcomeError: null,
    readError: null,
    /** Runs at the top of every decide — races a concurrent writer. */
    beforeDecide: null,
    decideCalls: [],
    /** ACL outcomes committed by successful decides, in order. */
    appliedOutcomes: [],
    mintedSecret: "424242",
  };

  function reset(): void {
    requests.clear();
    deliveries.length = 0;
    state.decideError = null;
    state.outcomeError = null;
    state.readError = null;
    state.beforeDecide = null;
    state.decideCalls = [];
    state.appliedOutcomes = [];
  }

  function seedRequest(params: SeedRequestParams): SimGuardianRequest {
    const now = Date.now();
    const row: SimGuardianRequest = {
      id: params.id ?? randomUUID(),
      kind: params.kind,
      sourceChannel: params.sourceChannel ?? null,
      sourceType:
        params.sourceType ??
        deriveGuardianRequestSourceType(params.sourceChannel ?? null),
      sourceConversationId: params.sourceConversationId ?? null,
      requesterExternalUserId: params.requesterExternalUserId ?? null,
      requesterChatId: params.requesterChatId ?? null,
      guardianExternalUserId: params.guardianExternalUserId ?? null,
      guardianPrincipalId: params.guardianPrincipalId ?? null,
      callSessionId: params.callSessionId ?? null,
      pendingQuestionId: params.pendingQuestionId ?? null,
      questionText: params.questionText ?? null,
      requestCode: params.requestCode ?? generateCode(),
      toolName: params.toolName ?? null,
      inputDigest: params.inputDigest ?? null,
      commandPreview: params.commandPreview ?? null,
      riskLevel: params.riskLevel ?? null,
      activityText: params.activityText ?? null,
      executionTarget: params.executionTarget ?? null,
      requesterSignals: params.requesterSignals ?? null,
      requestTrigger: params.requestTrigger ?? null,
      status: params.status ?? "pending",
      answerText: params.answerText ?? null,
      decidedByExternalUserId: params.decidedByExternalUserId ?? null,
      decidedByPrincipalId: params.decidedByPrincipalId ?? null,
      followupState: params.followupState ?? null,
      expiresAt: params.expiresAt ?? null,
      createdAt: params.createdAt ?? now,
      updatedAt: params.updatedAt ?? now,
    };
    requests.set(row.id, row);
    return row;
  }

  function seedDelivery(params: SeedDeliveryParams): SimGuardianDelivery {
    const now = Date.now();
    const row: SimGuardianDelivery = {
      id: params.id ?? randomUUID(),
      requestId: params.requestId,
      destinationChannel: params.destinationChannel,
      destinationConversationId: params.destinationConversationId ?? null,
      destinationChatId: params.destinationChatId ?? null,
      destinationMessageId: params.destinationMessageId ?? null,
      status: params.status ?? DELIVERY_STATUS.pending,
      createdAt: params.createdAt ?? now,
      updatedAt: params.updatedAt ?? now,
    };
    deliveries.push(row);
    return row;
  }

  function getRequest(id: string): SimGuardianRequest | null {
    const row = requests.get(id);
    return row ? { ...row } : null;
  }

  function throwIfReadError(): void {
    if (state.readError) {
      throw state.readError;
    }
  }

  // Gateway operations

  async function getGuardianRequest(
    id: string,
  ): Promise<SimGuardianRequest | null> {
    throwIfReadError();
    return getRequest(id);
  }

  async function getGuardianRequestByCode(
    code: string,
  ): Promise<SimGuardianRequest | null> {
    throwIfReadError();
    for (const row of requests.values()) {
      if (row.requestCode === code && row.status === "pending") {
        return { ...row };
      }
    }
    return null;
  }

  async function listGuardianRequests(
    filters: Partial<{
      status: string;
      guardianExternalUserId: string;
      guardianPrincipalId: string;
      requesterExternalUserId: string;
      sourceConversationId: string;
      sourceType: string;
      sourceChannel: string;
      kind: string;
      toolName: string;
    }> = {},
  ): Promise<SimGuardianRequest[]> {
    throwIfReadError();
    return [...requests.values()]
      .filter(
        (row) =>
          (!filters.status || row.status === filters.status) &&
          (!filters.guardianExternalUserId ||
            row.guardianExternalUserId === filters.guardianExternalUserId) &&
          (!filters.guardianPrincipalId ||
            row.guardianPrincipalId === filters.guardianPrincipalId) &&
          (!filters.requesterExternalUserId ||
            row.requesterExternalUserId === filters.requesterExternalUserId) &&
          (!filters.sourceConversationId ||
            row.sourceConversationId === filters.sourceConversationId) &&
          (!filters.sourceType || row.sourceType === filters.sourceType) &&
          (!filters.sourceChannel ||
            row.sourceChannel === filters.sourceChannel) &&
          (!filters.kind || row.kind === filters.kind) &&
          (!filters.toolName || row.toolName === filters.toolName),
      )
      .map((row) => ({ ...row }));
  }

  async function updateGuardianRequest(
    id: string,
    patch: Partial<
      Pick<
        SimGuardianRequest,
        | "status"
        | "answerText"
        | "decidedByExternalUserId"
        | "decidedByPrincipalId"
        | "followupState"
        | "expiresAt"
      >
    >,
  ): Promise<void> {
    const row = requests.get(id);
    if (!row) {
      throw new Error(`sim: request ${id} not found`);
    }
    Object.assign(row, patch, { updatedAt: Date.now() });
  }

  async function decideGuardianRequest(params: DecideParams): Promise<
    | {
        applied: true;
        request: SimGuardianRequest;
        mintedSession?: MintedSession;
      }
    | { applied: false; reason: "status_conflict" }
  > {
    state.beforeDecide?.();
    state.decideCalls.push(params);
    if (state.decideError) {
      throw state.decideError;
    }
    const row = requests.get(params.id);
    if (!row || row.status !== params.expectedStatus) {
      return { applied: false, reason: "status_conflict" };
    }
    // Mirrors the gateway decide CAS: the deadline is part of the
    // arbitration, so a decision arriving past expiresAt loses atomically.
    if (isGuardianRequestExpired(row, Date.now())) {
      return { applied: false, reason: "status_conflict" };
    }
    if (state.outcomeError && params.aclOutcome) {
      // Gateway transaction rollback: the CAS never lands.
      throw state.outcomeError;
    }
    row.status = params.status;
    if (params.answerText !== undefined) {
      row.answerText = params.answerText;
    }
    if (params.decidedByExternalUserId !== undefined) {
      row.decidedByExternalUserId = params.decidedByExternalUserId;
    }
    if (params.decidedByPrincipalId !== undefined) {
      row.decidedByPrincipalId = params.decidedByPrincipalId;
    }
    row.updatedAt = Date.now();
    if (params.aclOutcome) {
      state.appliedOutcomes.push(params.aclOutcome);
    }

    let mintedSession: MintedSession | undefined;
    if (params.aclOutcome?.type === "mint_outbound_session") {
      mintedSession = {
        sessionId: `sim-session-${row.id}`,
        secret: state.mintedSecret,
        challengeHash: "sim-challenge-hash",
        expiresAt: Date.now() + 600_000,
        ttlSeconds: 600,
      };
    }
    return {
      applied: true,
      request: { ...row },
      ...(mintedSession ? { mintedSession } : {}),
    };
  }

  /**
   * Test-internal terminal → pending CAS (not part of the client-module
   * surface): the store bridge uses it to mirror the gateway decide
   * transaction's rollback after a failed ACL outcome.
   */
  function reopenRequest(
    id: string,
    fromStatus: SimGuardianRequest["status"],
  ): void {
    const row = requests.get(id);
    if (!row || row.status !== fromStatus) {
      throw new Error(`sim: reopen CAS miss for ${id}`);
    }
    row.status = "pending";
    row.updatedAt = Date.now();
  }

  async function expireGuardianRequest(id: string): Promise<void> {
    // Mirrors the gateway: deliveries expire only when the request CAS
    // applies, so a decided request's rows are never restamped.
    const row = requests.get(id);
    if (row?.status !== "pending") {
      return;
    }
    row.status = "expired";
    row.updatedAt = Date.now();
    for (const delivery of deliveries) {
      // A withdrawn row is the daemon's per-surface receipt; the gateway
      // preserves it through the bulk flip.
      if (
        delivery.requestId === id &&
        delivery.status !== DELIVERY_STATUS.withdrawn
      ) {
        delivery.status = DELIVERY_STATUS.expired;
        delivery.updatedAt = Date.now();
      }
    }
  }

  async function listExpiredPendingGuardianRequests(
    limit = 50,
    assistantStartedAt = 0,
  ): Promise<SimGuardianRequest[]> {
    const cutoff = Date.now();
    const stale: SimGuardianRequest[] = [];
    for (const row of requests.values()) {
      if (
        row.status === "pending" &&
        (isGuardianRequestExpired(row, cutoff) ||
          (INTERACTION_BOUND_KINDS.some((kind) => kind === row.kind) &&
            row.createdAt < assistantStartedAt))
      ) {
        stale.push({ ...row });
      }
    }
    stale.sort((a, b) => (a.expiresAt ?? 0) - (b.expiresAt ?? 0));
    return stale.slice(0, limit);
  }

  async function createGuardianRequestDelivery(
    params: SeedDeliveryParams,
  ): Promise<SimGuardianDelivery> {
    return seedDelivery(params);
  }

  async function updateGuardianRequestDelivery(
    id: string,
    patch: Partial<
      Pick<SimGuardianDelivery, "status" | "destinationMessageId">
    >,
  ): Promise<void> {
    const row = deliveries.find((d) => d.id === id);
    if (!row) {
      throw new Error(`sim: delivery ${id} not found`);
    }
    // Mirrors the gateway store: `withdrawn` is a terminal per-surface
    // receipt a later status patch never overwrites.
    const effectivePatch =
      row.status === "withdrawn" && patch.status !== undefined
        ? { ...patch, status: row.status }
        : patch;
    Object.assign(row, effectivePatch, { updatedAt: Date.now() });
  }

  async function listGuardianRequestDeliveries(
    requestId: string,
  ): Promise<SimGuardianDelivery[]> {
    throwIfReadError();
    return deliveries
      .filter((d) => d.requestId === requestId)
      .map((d) => ({ ...d }));
  }

  async function listGuardianRequestDeliveriesByChat(
    channel: string,
    chatId: string,
  ): Promise<SimGuardianDelivery[]> {
    throwIfReadError();
    return deliveries
      .filter(
        (d) =>
          d.destinationChannel === channel && d.destinationChatId === chatId,
      )
      .map((d) => ({ ...d }));
  }

  async function listPendingRequestsByDestination(params: {
    channel?: string;
    chatId?: string;
    conversationId?: string;
  }): Promise<SimGuardianRequest[]> {
    throwIfReadError();
    const matched = deliveries.filter((d) => {
      if (params.conversationId) {
        return (
          d.destinationConversationId === params.conversationId &&
          (!params.channel || d.destinationChannel === params.channel)
        );
      }
      return (
        d.destinationChannel === params.channel &&
        d.destinationChatId === params.chatId
      );
    });
    const seen = new Set<string>();
    const result: SimGuardianRequest[] = [];
    for (const delivery of matched) {
      if (seen.has(delivery.requestId)) {
        continue;
      }
      seen.add(delivery.requestId);
      const request = requests.get(delivery.requestId);
      if (request?.status === "pending") {
        result.push({ ...request });
      }
    }
    return result;
  }

  async function listPendingRequestsByScope(
    conversationId: string,
    channel?: string,
  ): Promise<SimGuardianRequest[]> {
    throwIfReadError();
    const now = Date.now();
    const seen = new Set<string>();
    const result: SimGuardianRequest[] = [];
    for (const row of requests.values()) {
      if (
        row.status === "pending" &&
        row.sourceConversationId === conversationId &&
        !isGuardianRequestExpired(row, now)
      ) {
        seen.add(row.id);
        result.push({ ...row });
      }
    }
    const byDestination = await listPendingRequestsByDestination({
      conversationId,
      ...(channel ? { channel } : {}),
    });
    for (const row of byDestination) {
      if (!seen.has(row.id) && !isGuardianRequestExpired(row, now)) {
        seen.add(row.id);
        result.push(row);
      }
    }
    return result;
  }

  async function isGuardianRequestInScope(
    requestId: string,
    conversationId: string,
  ): Promise<boolean> {
    throwIfReadError();
    const request = requests.get(requestId);
    if (!request) {
      return false;
    }
    if (request.sourceConversationId === conversationId) {
      return true;
    }
    return deliveries.some(
      (d) =>
        d.requestId === requestId &&
        d.destinationConversationId === conversationId,
    );
  }

  async function getPendingRequestByCallSession(
    callSessionId: string,
  ): Promise<SimGuardianRequest | null> {
    throwIfReadError();
    const rows = [...requests.values()]
      .filter(
        (r) => r.callSessionId === callSessionId && r.status === "pending",
      )
      .sort((a, b) => b.createdAt - a.createdAt);
    return rows[0] ? { ...rows[0] } : null;
  }

  async function getRequestByPendingQuestion(
    pendingQuestionId: string,
  ): Promise<SimGuardianRequest | null> {
    throwIfReadError();
    for (const row of requests.values()) {
      if (row.pendingQuestionId === pendingQuestionId) {
        return { ...row };
      }
    }
    return null;
  }

  async function createGuardianRequest(
    params: SeedRequestParams & { id: string; guardianPrincipalId: string },
  ): Promise<SimGuardianRequest> {
    // The gateway insert is strict on the primary key; a silent overwrite
    // here would hide a caller minting the same id twice.
    if (requests.has(params.id)) {
      throw new Error("UNIQUE constraint failed: guardian_requests.id");
    }
    return seedRequest(params);
  }

  return {
    requests,
    deliveries,
    state,
    reset,
    seedRequest,
    seedDelivery,
    getRequest,
    reopenRequest,
    createGuardianRequest,
    getGuardianRequest,
    getGuardianRequestByCode,
    listGuardianRequests,
    updateGuardianRequest,
    decideGuardianRequest,
    expireGuardianRequest,
    listExpiredPendingGuardianRequests,
    createGuardianRequestDelivery,
    updateGuardianRequestDelivery,
    listGuardianRequestDeliveries,
    listGuardianRequestDeliveriesByChat,
    listPendingRequestsByDestination,
    listPendingRequestsByScope,
    isGuardianRequestInScope,
    getPendingRequestByCallSession,
    getRequestByPendingQuestion,
  };
}

export type GuardianGatewaySim = ReturnType<typeof createGuardianGatewaySim>;

/** Serve gateway IPC requests so the real client handles response validation and read fallbacks. */
export function useGuardianRequests(
  sim = createGuardianGatewaySim(),
  decide: (
    params: DecideGuardianRequestIpcParams,
  ) => Promise<DecideGuardianRequestIpcResponse> = sim.decideGuardianRequest,
) {
  const gateway = useGatewayRequests();
  beforeEach(() => {
    sim.reset();
    gateway.on(methods.create, ({ params }) => {
      const input = CreateGuardianRequestIpcParamsSchema.parse(params);
      return sim.createGuardianRequest(input);
    });
    gateway.on(methods.get, ({ params }) => {
      const { id } = GetGuardianRequestIpcParamsSchema.parse(params);
      return sim.getGuardianRequest(id);
    });
    gateway.on(methods.getByCode, ({ params }) => {
      const { code } = GetGuardianRequestByCodeIpcParamsSchema.parse(params);
      return sim.getGuardianRequestByCode(code);
    });
    gateway.on(methods.list, ({ params }) => {
      const input = ListGuardianRequestsIpcParamsSchema.parse(params);
      return sim.listGuardianRequests(input);
    });
    gateway.on(methods.update, async ({ params }) => {
      const { id, patch } = UpdateGuardianRequestIpcParamsSchema.parse(params);
      await sim.updateGuardianRequest(id, patch);
      return { ok: true };
    });
    gateway.on(methods.decide, ({ params }) => {
      const input = DecideGuardianRequestIpcParamsSchema.parse(params);
      return decide(input);
    });
    gateway.on(methods.expire, async ({ params }) => {
      const { id } = ExpireGuardianRequestIpcParamsSchema.parse(params);
      await sim.expireGuardianRequest(id);
      return { ok: true };
    });
    gateway.on(methods.listExpiredPending, ({ params }) => {
      const { limit, assistantStartedAt } =
        ListExpiredPendingGuardianRequestsIpcParamsSchema.parse(params);
      return sim.listExpiredPendingGuardianRequests(limit, assistantStartedAt);
    });
    gateway.on(methods.createDelivery, ({ params }) => {
      const input = CreateGuardianRequestDeliveryIpcParamsSchema.parse(params);
      return sim.createGuardianRequestDelivery(input);
    });
    gateway.on(methods.updateDelivery, async ({ params }) => {
      const { id, patch } =
        UpdateGuardianRequestDeliveryIpcParamsSchema.parse(params);
      await sim.updateGuardianRequestDelivery(id, patch);
      return { ok: true };
    });
    gateway.on(methods.listDeliveries, ({ params }) => {
      const { requestId } =
        ListGuardianRequestDeliveriesIpcParamsSchema.parse(params);
      return sim.listGuardianRequestDeliveries(requestId);
    });
    gateway.on(methods.listDeliveriesByChat, ({ params }) => {
      const { channel, chatId } =
        ListGuardianRequestDeliveriesByChatIpcParamsSchema.parse(params);
      return sim.listGuardianRequestDeliveriesByChat(channel, chatId);
    });
    gateway.on(methods.listPendingByDestination, ({ params }) => {
      const input =
        ListPendingGuardianRequestsByDestinationIpcParamsSchema.parse(params);
      return sim.listPendingRequestsByDestination(input);
    });
    gateway.on(methods.listPendingByScope, ({ params }) => {
      const { conversationId, channel } =
        ListPendingGuardianRequestsByScopeIpcParamsSchema.parse(params);
      return sim.listPendingRequestsByScope(conversationId, channel);
    });
    gateway.on(methods.inScope, async ({ params }) => {
      const { requestId, conversationId } =
        GuardianRequestInScopeIpcParamsSchema.parse(params);
      return {
        inScope: await sim.isGuardianRequestInScope(requestId, conversationId),
      };
    });
    gateway.on(methods.getByCallSession, ({ params }) => {
      const { callSessionId } =
        GetGuardianRequestByCallSessionIpcParamsSchema.parse(params);
      return sim.getPendingRequestByCallSession(callSessionId);
    });
    gateway.on(methods.getByPendingQuestion, ({ params }) => {
      const { pendingQuestionId } =
        GetGuardianRequestByPendingQuestionIpcParamsSchema.parse(params);
      return sim.getRequestByPendingQuestion(pendingQuestionId);
    });
  });
  return sim;
}
