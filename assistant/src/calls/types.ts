import type {
  callEvents,
  callPendingQuestions,
  callSessions,
} from "../persistence/schema/calls.js";

export type CallStatus = NonNullable<
  (typeof callSessions.$inferSelect)["status"]
>;
export type CallEventType = NonNullable<
  (typeof callEvents.$inferSelect)["eventType"]
>;
export type PendingQuestionStatus = NonNullable<
  (typeof callPendingQuestions.$inferSelect)["status"]
>;

/**
 * Explicit call mode written at session creation time. The media-stream
 * server's setup router uses this as the primary signal for deterministic
 * flow selection, with Twilio custom parameters as a secondary/observability
 * signal.
 */
export type CallMode = NonNullable<
  (typeof callSessions.$inferSelect)["callMode"]
>;

export interface CallSession {
  id: string;
  conversationId: string;
  provider: string;
  providerCallSid: string | null;
  fromNumber: string;
  toNumber: string;
  task: string | null;
  status: CallStatus;
  callMode: CallMode | null;
  verificationSessionId: string | null;
  inviteFriendName: string | null;
  inviteGuardianName: string | null;
  callerIdentityMode: string | null;
  callerIdentitySource: string | null;
  skipDisclosure: boolean;
  initiatedFromConversationId?: string | null;
  startedAt: number | null;
  endedAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CallEvent {
  id: string;
  callSessionId: string;
  eventType: CallEventType;
  payloadJson: string;
  createdAt: number;
}

export interface CallPendingQuestion {
  id: string;
  callSessionId: string;
  questionText: string;
  status: PendingQuestionStatus;
  askedAt: number;
  answeredAt: number | null;
  answerText: string | null;
}
