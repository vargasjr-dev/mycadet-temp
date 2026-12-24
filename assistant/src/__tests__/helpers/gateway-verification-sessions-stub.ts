import { VERIFICATION_SESSIONS_IPC_METHODS as methods } from "@mycadet/gateway-client";

import { useGatewayRequests } from "../requests-mock.js";

/** Supply a complete wire record so the real gateway client validates each lookup. */
function session(record: SessionRecord) {
  if (!record) {
    return null;
  }
  return {
    channel: "telegram",
    challengeHash: "test",
    expiresAt: Date.now() + 60000,
    status: "pending",
    sourceConversationId: null,
    consumedByExternalUserId: null,
    consumedByChatId: null,
    expectedExternalUserId: null,
    expectedChatId: null,
    expectedPhoneE164: null,
    identityBindingStatus: null,
    destinationAddress: null,
    lastSentAt: null,
    sendCount: 0,
    nextResendAt: null,
    codeDigits: 6,
    maxAttempts: 3,
    verificationPurpose: "guardian",
    bootstrapTokenHash: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...record,
  };
}

export interface GatewaySessionMintResult {
  sessionId: string;
  secret: string;
  challengeHash: string;
  expiresAt: number;
  ttlSeconds: number;
}

type StubMethod =
  | "resolveBootstrapToken"
  | "bindSessionIdentity"
  | "updateSessionStatus"
  | "createOutboundSessionConditional"
  | "updateSessionDelivery"
  | "findActiveSession"
  | "getPendingSession";

type SessionRecord = Record<string, unknown> | null;

export interface GatewayVerificationSessionsStub {
  /** Throw toggles: `unreachable.all` or a single method by name. */
  unreachable: { all: boolean } & Record<StubMethod, boolean>;
  calls: {
    resolveBootstrapToken: unknown[][];
    bindSessionIdentity: unknown[][];
    updateSessionStatus: unknown[][];
    /** Params from both mint variants (plain + conditional). */
    create: unknown[];
    updateSessionDelivery: unknown[][];
    /** Method names of verification-read IPC calls, in order. */
    sessionReads: string[];
  };
  state: {
    bootstrapSession: SessionRecord;
    activeSession: SessionRecord;
    pendingSession: SessionRecord;
    mintResult: GatewaySessionMintResult;
    /** When set, the conditional create returns `{ conflict: true, reason }`. */
    conflictReason: string | null;
  };
  /** Clears recorders/toggles/sessions and re-mints the default result. */
  reset(): void;
}

export function createGatewayVerificationSessionsStub(options: {
  mintResult: () => GatewaySessionMintResult;
}): GatewayVerificationSessionsStub {
  const reachableDefaults = {
    all: false,
    resolveBootstrapToken: false,
    bindSessionIdentity: false,
    updateSessionStatus: false,

    createOutboundSessionConditional: false,
    updateSessionDelivery: false,
    findActiveSession: false,
    getPendingSession: false,
  };

  const unreachable = { ...reachableDefaults };

  const calls: GatewayVerificationSessionsStub["calls"] = {
    resolveBootstrapToken: [],
    bindSessionIdentity: [],
    updateSessionStatus: [],
    create: [],
    updateSessionDelivery: [],
    sessionReads: [],
  };

  const state: GatewayVerificationSessionsStub["state"] = {
    bootstrapSession: null,
    activeSession: null,
    pendingSession: null,
    mintResult: options.mintResult(),
    conflictReason: null,
  };

  function throwIfUnreachable(method: StubMethod): void {
    if (unreachable.all || unreachable[method]) {
      throw new Error("gateway unreachable");
    }
  }

  const gateway = useGatewayRequests();
  function reset(): void {
    gateway.on(methods.resolveBootstrap, ({ params: p = {} }) => {
      throwIfUnreachable("resolveBootstrapToken");
      calls.resolveBootstrapToken.push([p.channel, p.token]);
      return session(state.bootstrapSession);
    });
    gateway.on(methods.bindIdentity, ({ params: p = {} }) => {
      throwIfUnreachable("bindSessionIdentity");
      calls.bindSessionIdentity.push([p.sessionId, p.externalUserId, p.chatId]);
      return { ok: true };
    });
    gateway.on(methods.updateStatus, ({ params: p = {} }) => {
      throwIfUnreachable("updateSessionStatus");
      calls.updateSessionStatus.push([p.sessionId, p.status]);
      return { ok: true };
    });
    gateway.on(methods.createOutbound, ({ params }) => {
      throwIfUnreachable("createOutboundSessionConditional");
      calls.create.push(params);
      return state.conflictReason === null
        ? state.mintResult
        : { conflict: true, reason: state.conflictReason };
    });
    gateway.on(methods.updateDelivery, ({ params: p = {} }) => {
      throwIfUnreachable("updateSessionDelivery");
      calls.updateSessionDelivery.push([
        p.sessionId,
        p.lastSentAt,
        p.sendCount,
        p.nextResendAt,
      ]);
      return { ok: true };
    });
    gateway.on(methods.findActive, ({ params: p = {} }) => {
      calls.sessionReads.push("findActiveSession");
      throwIfUnreachable("findActiveSession");
      if (
        p.expectedExternalUserId !== undefined &&
        p.expectedExternalUserId !== state.activeSession?.expectedExternalUserId
      ) {
        return null;
      }
      return session(state.activeSession);
    });
    gateway.on(methods.getPending, () => {
      calls.sessionReads.push("getPendingSession");
      throwIfUnreachable("getPendingSession");
      return session(state.pendingSession);
    });

    Object.assign(unreachable, reachableDefaults);
    for (const recorder of Object.values(calls)) {
      recorder.length = 0;
    }
    state.bootstrapSession = null;
    state.activeSession = null;
    state.pendingSession = null;
    state.mintResult = options.mintResult();
    state.conflictReason = null;
  }

  return { unreachable, calls, state, reset };
}
