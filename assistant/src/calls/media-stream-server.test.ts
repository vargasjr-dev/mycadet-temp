import { useGuardianDeliveryRequests } from "../__tests__/helpers/guardian-delivery-requests.js";
import {
  clearSignals,
  recordedSignals,
} from "../__tests__/helpers/notifications.js";
import { waitFor } from "../__tests__/helpers/wait-for.js";
useGuardianDeliveryRequests(() => [
  {
    contactId: "guardian",
    channelType: "cadet",
    status: "active",
    address: "guardian",
    principalId: "guardian",
    displayName: "Alex",
  },
]);
import { eq } from "drizzle-orm";

import { _internal as grants } from "../approvals/scoped-approval-grants.js";
import { getDb } from "../persistence/db-connection.js";
import { scopedApprovalGrants } from "../persistence/schema/guardian.js";
function seedGrant(
  context: { callSessionId: string } | { conversationId: string },
) {
  const grant = grants.createScopedApprovalGrant({
    ...context,
    scopeMode: "request_id",
    requestChannel: "voice",
    decisionChannel: "cadet",
    expiresAt: Date.now() + 60000,
  });
  return () =>
    getDb()
      .select()
      .from(scopedApprovalGrants)
      .where(eq(scopedApprovalGrants.id, grant.id))
      .get()?.status;
}
import { seedHistory } from "../__tests__/helpers/conversation-history.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
useMemorySecureKeys({ "credential/deepgram/api_key": "test" });
import { getMessages } from "../persistence/conversation-crud.js";
useWorkspaceDatabase();
const completions: string[][] = [];
const transcripts: string[][] = [];
function seedSession(id: string, row: Record<string, unknown>) {
  seededSessions.set(id, row);
  const conv = row.conversationId;
  if (typeof conv === "string") {
    seedHistory(conv, []);
    getDb()
      .insert(callSessions)
      .values({
        provider: "twilio",
        fromNumber: "+15555550100",
        toNumber: "+15555550200",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        ...row,
        id,
        conversationId: conv,
      })
      .run();
    registerCallCompletionNotifier(conv, (call) =>
      completions.push([call, conv]),
    );
    registerCallTranscriptNotifier(conv, (...args) =>
      transcripts.push([conv, ...args]),
    );
  }
  if (
    typeof row.initiatedFromConversationId === "string" &&
    row.initiatedFromConversationId !== conv
  ) {
    seedHistory(row.initiatedFromConversationId, []);
  }
}
function posted(id: string) {
  return JSON.stringify(getMessages(id).map((row) => row.content));
}
afterEach(() => {
  for (const [id, row] of seededSessions) {
    unregisterCallController(id);
    if (typeof row.conversationId === "string") {
      unregisterCallCompletionNotifier(row.conversationId);
      unregisterCallTranscriptNotifier(row.conversationId);
    }
  }
});
import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";

import type { TrustVerdict } from "@mycadet/gateway-client";

import { useGuardianRequests } from "../__tests__/guardian-gateway-sim.js";
import { useGatewayRequests } from "../__tests__/requests-mock.js";

// ---------------------------------------------------------------------------
// Persisted call sessions and transport fixtures
// ---------------------------------------------------------------------------

const seededSessions = new Map<string, Record<string, unknown>>();
import { callSessions } from "../persistence/schema/calls.js";
import {
  getCallEvents,
  getCallSession,
  updateCallSession,
} from "./call-store.js";
function events() {
  return [...seededSessions.keys()].flatMap((id) =>
    getCallEvents(id).map((e) => ({ ...e, data: JSON.parse(e.payloadJson) })),
  );
}
const mockStartInitialGreeting = jest.fn(async () => {});
const mockStartPostVerificationGreeting = jest.fn(async () => {});
const mockMarkNextCallerTurnAsOpeningAck = jest.fn();
const mockHandleCallerUtterance = jest.fn(async () => {});
const mockHandleCallerPartial = jest.fn();
const mockHandleInterrupt = jest.fn();
const mockDestroy = jest.fn();

// Mirrors CallController.handleBargeIn: invokes onAccepted only when the
// barge-in passes the controller's gate.
const mockHandleBargeIn = jest.fn((_onAccepted?: () => void) => false);
// What the mocked controller reports as its state; the media-stream
// session arms the barge-in guard only while a turn is in flight.
let mockControllerState: "idle" | "processing" | "speaking" = "idle";

import { CallController } from "./call-controller.js";
const controllerOptions: ConstructorParameters<typeof CallController>[3][] = [];
class TestController extends CallController {
  constructor(...args: ConstructorParameters<typeof CallController>) {
    super(...args);
    controllerOptions.push(args[3]);
  }
  override startInitialGreeting = mockStartInitialGreeting;
  override startPostVerificationGreeting = mockStartPostVerificationGreeting;
  override markNextCallerTurnAsOpeningAck = mockMarkNextCallerTurnAsOpeningAck;
  override handleCallerUtterance = mockHandleCallerUtterance;
  override handleCallerPartial = mockHandleCallerPartial;
  override handleInterrupt = mockHandleInterrupt;
  override handleBargeIn = mockHandleBargeIn;
  override destroy() {
    mockDestroy();
    super.destroy();
  }
  override getState() {
    return mockControllerState;
  }
}
// Mock the relay setup router so handleStart() doesn't query the database.
// Default returns normal_call; individual tests can override via
// `mockRouteSetupResult` to exercise deny and unsupported-flow branches.
let mockRouteSetupResult: {
  outcome: SetupOutcome;
  resolved: {
    assistantId: string;
    isInbound: boolean;
    otherPartyNumber: string;
    actorTrust: {
      trustClass: SetupResolved["actorTrust"]["trustClass"];
      memberRecord: null;
    };
  };
} = {
  outcome: { action: "normal_call" as const, isInbound: true },
  resolved: {
    assistantId: "self",
    isInbound: true,
    otherPartyNumber: "+15551234567",
    actorTrust: {
      trustClass: "guardian" as const,
      memberRecord: null,
    },
  },
};

// When set, routeSetup rejects instead — exercising the setup-failure
// teardown (e.g. the outbound unusable-verdict abort).
let mockRouteSetupError: Error | null = null;

const mockRouteSetup = jest.fn(async () => {
  if (mockRouteSetupError) {
    throw mockRouteSetupError;
  }
  const { resolved } = mockRouteSetupResult;
  return {
    ...mockRouteSetupResult,
    resolved: {
      ...resolved,
      actorTrust: {
        ...unresolvedActorTrust(resolved.otherPartyNumber),
        ...resolved.actorTrust,
      },
    },
  };
});

// handleStart awaits the combined
// verdict + admission-policy read (one gateway round-trip) and threads both
// into routeSetup so the media-stream transport enforces the gateway ACL and
// the admission floor. Tests override mockInboundVerdict /
// mockAdmissionPolicy, or set mockTrustReadUnavailable to exercise the
// fail-closed deny ({ ok: false } when the gateway is unreachable).
// Returning a resolved promise introduces a microtask hop, so tests await
// session.whenSetupSettled() after sending the start frame.
//
// The default verdict carries the guardian label the gateway stamps for the
// phone channel; setup-flow copy reads it via the primed displayName.
const defaultInboundVerdict = (): TrustVerdict => ({
  trustClass: "unknown",
  canonicalSenderId: null,
  guardianDisplayName: "Alex",
});
let mockAdmissionPolicy: unknown = null;
let mockTrustReadUnavailable = false;
// Optional gate: when set, the trust read awaits this promise before
// resolving, letting a test dispose the session mid-read (simulating a WS
// close while the gateway IPC read is pending) or deliver frames during the
// setup-routing window.
let mockTrustReadGate: Promise<void> | null = null;
// The verdict gate lets a test hold mid-setup trust RE-resolution open (the
// setup flow's default resolver reads the verdict) so it can deliver
// transcripts during the deferral window.
let mockInboundVerdict: TrustVerdict = defaultInboundVerdict();
let mockVerdictGate: Promise<void> | null = null;
const gateway = useGatewayRequests();
beforeEach(() => {
  gateway.on("resolve_inbound_trust", async () => {
    if (mockTrustReadGate) {
      await mockTrustReadGate;
    }
    if (mockTrustReadUnavailable) {
      return undefined;
    }
    if (mockVerdictGate) {
      await mockVerdictGate;
    }
    return {
      verdict: mockInboundVerdict,
      admissionPolicy: mockAdmissionPolicy,
    };
  });
});

// Capture system copy at the synthesis boundary, including prompts that span a hangup.
import {
  _resetTtsProviderOverridesForTests,
  _setTtsProviderForTests,
} from "../tts/provider-catalog.js";
const spoken: string[] = [];
let speechGate: Promise<void> | undefined;
beforeEach(() => {
  spoken.length = 0;
  speechGate = undefined;
  setConfig("ingress", { publicBaseUrl: "https://calls.example.com" });
  setConfig("services", { tts: { provider: "deepgram" } });
  _setTtsProviderForTests({
    id: "deepgram",
    capabilities: { supportsStreaming: false, supportedFormats: ["pcm"] },
    async synthesize({ text }) {
      spoken.push(text);
      await speechGate;
      return { audio: Buffer.alloc(320), contentType: "audio/pcm" };
    },
  });
});
afterEach(_resetTtsProviderOverridesForTests);

// ── Setup flow ─────────────────────────────────────────
// MediaStreamCallSession drives every routeSetup outcome through a real
// CallSetupFlow (and, for name capture, a real GuardianWaitController).
import { setConfig } from "../__tests__/helpers/set-config.js";
const verify = "verification_sessions_validate_consume";
// Gateway guardian-request client polled by the guardian wait controller.
const guardianRequests = useGuardianRequests();
function decideAccessRequest(status: "approved" | "denied") {
  const [request] = guardianRequests.requests.values();
  expect(request.status).toBe("pending");
  guardianRequests.seedRequest({ ...request, status });
}
// ---------------------------------------------------------------------------
// Now import the module under test.
// ---------------------------------------------------------------------------

import { GATEWAY_TUNNEL_LOST_WS_CLOSE_CODE } from "@mycadet/service-contracts/ingress";

import { getWorkspacePromptPath } from "../util/layout.js";
import { getObjectProperty } from "../util/object.js";
import type { SetupOutcome, SetupResolved } from "./call-setup-router.js";
import {
  getCallController,
  registerCallCompletionNotifier,
  registerCallTranscriptNotifier,
  unregisterCallCompletionNotifier,
  unregisterCallController,
  unregisterCallTranscriptNotifier,
} from "./call-state.js";
import {
  activeMediaStreamSessions,
  MediaStreamCallSession as Session,
} from "./media-stream-server.js";
import { unresolvedActorTrust } from "./unresolved-caller-trust.js";
class MediaStreamCallSession extends Session {
  constructor(
    ws: ConstructorParameters<typeof Session>[0],
    id: string,
    config?: ConstructorParameters<typeof Session>[2],
  ) {
    super(ws, id, config, {
      CallController: TestController,
      routeSetup: mockRouteSetup,
    });
  }
}

writeFileSync(getWorkspacePromptPath("IDENTITY.md"), "**Name:** Aria\n");

// ---------------------------------------------------------------------------
// Mock WebSocket factory
// ---------------------------------------------------------------------------

function createMockWs() {
  const sent: string[] = [];
  let closed = false;
  let closeCode: number | undefined;
  let closeReason: string | undefined;

  return {
    ws: {
      send(data: string) {
        if (closed) {
          throw new Error("WebSocket is closed");
        }
        sent.push(data);
      },
      close(code?: number, reason?: string) {
        closed = true;
        closeCode = code;
        closeReason = reason;
      },
    },
    get sent() {
      return sent;
    },
    get closed() {
      return closed;
    },
    get closeCode() {
      return closeCode;
    },
    get closeReason() {
      return closeReason;
    },
  };
}

// ---------------------------------------------------------------------------
// Fixture factories
// ---------------------------------------------------------------------------

function makeStartMessage(overrides?: {
  callSid?: string;
  streamSid?: string;
}): string {
  return JSON.stringify({
    event: "start",
    sequenceNumber: "1",
    streamSid: overrides?.streamSid ?? "MZ00000000000000000000000000000000",
    start: {
      accountSid: "AC00000000000000000000000000000000",
      streamSid: overrides?.streamSid ?? "MZ00000000000000000000000000000000",
      callSid: overrides?.callSid ?? "CA00000000000000000000000000000000",
      tracks: ["inbound"],
      customParameters: {},
      mediaFormat: {
        encoding: "audio/x-mulaw",
        sampleRate: 8000,
        channels: 1,
      },
    },
  });
}

function makeMediaMessage(payload: string, chunk: string = "1"): string {
  return JSON.stringify({
    event: "media",
    sequenceNumber: "2",
    streamSid: "MZ00000000000000000000000000000000",
    media: {
      track: "inbound",
      chunk,
      timestamp: "100",
      payload,
    },
  });
}

function makeStopMessage(): string {
  return JSON.stringify({
    event: "stop",
    sequenceNumber: "99",
    streamSid: "MZ00000000000000000000000000000000",
    stop: {
      accountSid: "AC00000000000000000000000000000000",
      callSid: "CA00000000000000000000000000000000",
    },
  });
}

function makeMarkMessage(name: string): string {
  return JSON.stringify({
    event: "mark",
    sequenceNumber: "50",
    streamSid: "MZ00000000000000000000000000000000",
    mark: { name },
  });
}

function makeDtmfMessage(digit: string): string {
  return JSON.stringify({
    event: "dtmf",
    sequenceNumber: "60",
    streamSid: "MZ00000000000000000000000000000000",
    dtmf: { digit },
  });
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  jest.useFakeTimers();
  getDb().delete(callSessions).run();
  seededSessions.clear();

  completions.length = 0;
  transcripts.length = 0;
  activeMediaStreamSessions.clear();
  mockStartInitialGreeting.mockClear();
  mockStartPostVerificationGreeting.mockClear();
  mockMarkNextCallerTurnAsOpeningAck.mockClear();
  mockHandleCallerUtterance.mockClear();
  mockHandleCallerPartial.mockClear();
  mockHandleInterrupt.mockClear();
  mockHandleBargeIn.mockClear();
  mockHandleBargeIn.mockReturnValue(false);
  mockControllerState = "idle";
  mockDestroy.mockClear();
  controllerOptions.length = 0;

  mockRouteSetup.mockClear();
  mockRouteSetupError = null;

  mockAdmissionPolicy = null;
  mockTrustReadUnavailable = false;
  mockTrustReadGate = null;

  mockInboundVerdict = defaultInboundVerdict();
  mockVerdictGate = null;

  gateway.on(verify, { success: true, verificationType: "guardian" });
  gateway.on("redeem_voice_invite", {
    ok: true,
    outcome: {
      inviteId: "invite-1",
      contactId: "member-1",
      sourceChannel: "phone",
      memberExternalUserId: "+15551234567",
      memberExternalChatId: "+15551234567",
      displayName: "Friend",
      result: "redeemed",
    },
  });
  clearSignals();
  setConfig("calls", {
    userConsultTimeoutSeconds: 1,
    accessRequestPollIntervalMs: 50,
    ttsPlaybackDelayMs: 5,
  });
  // Reset routeSetup to default normal_call
  mockRouteSetupResult = {
    outcome: { action: "normal_call" as const, isInbound: true },
    resolved: {
      assistantId: "self",
      isInbound: true,
      otherPartyNumber: "+15551234567",
      actorTrust: {
        trustClass: "guardian" as const,
        memberRecord: null,
      },
    },
  };
});

afterEach(() => {
  jest.useRealTimers();
  activeMediaStreamSessions.clear();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("MediaStreamCallSession", () => {
  test("creates a session and exposes output adapter", () => {
    const { ws } = createMockWs();
    const session = new MediaStreamCallSession(ws, "call-1");
    expect(session.callSessionId).toBe("call-1");
    expect(session.getOutput()).toBeDefined();
  });

  describe("start event handling", () => {
    test("start event registers a controller and records call_connected", async () => {
      const mock = createMockWs();
      // Set up a call session in SQLite
      seedSession("call-1", {
        id: "call-1",
        conversationId: "conv-1",
        status: "initiated",
        task: "Test task",
        startedAt: null,
        toNumber: "+15551234567",
      });

      const session = new MediaStreamCallSession(mock.ws, "call-1");
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // Controller should have been registered
      expect(getCallController("call-1")).toBeDefined();

      // call_connected event should have been recorded
      expect(events()).toContainEqual(
        expect.objectContaining({
          callSessionId: "call-1",
          eventType: "call_connected",
          data: expect.objectContaining({
            callSid: "CA00000000000000000000000000000000",
            transport: "media-stream",
          }),
        }),
      );

      // Call session should have been updated
      expect(getCallSession("call-1")).toMatchObject({
        providerCallSid: "CA00000000000000000000000000000000",
        status: "in_progress",
      });

      // Initial greeting should have been fired
      expect(mockStartInitialGreeting).toHaveBeenCalled();
    });

    test("start event updates streamSid on the output adapter", () => {
      const mock = createMockWs();
      seedSession("call-1", {
        id: "call-1",
        conversationId: "conv-1",
        status: "initiated",
        task: null,
        startedAt: null,
        toNumber: "+15551234567",
      });

      const session = new MediaStreamCallSession(mock.ws, "call-1");
      session.handleMessage(makeStartMessage({ streamSid: "MZ-custom-sid" }));

      expect(session.getOutput().getStreamSid()).toBe("MZ-custom-sid");
    });
  });

  describe("transport close handling", () => {
    test("normal close (1000) marks session as completed and writes the completed pointer", () => {
      const mock = createMockWs();
      seedSession("call-1", {
        id: "call-1",
        conversationId: "conv-1",
        status: "in_progress",
        startedAt: Date.now() - 60000,
        toNumber: "+15551234567",
        initiatedFromConversationId: "conv-origin",
      });

      const session = new MediaStreamCallSession(mock.ws, "call-1");
      session.handleTransportClosed(1000, "normal-close");

      expect(getCallSession("call-1")).toMatchObject({ status: "completed" });
      expect(completions).toContainEqual(["call-1", "conv-1"]);
      expect(posted("conv-origin")).toContain("+15551234567");
      expect(posted("conv-origin")).toContain("completed (");
    });

    test("abnormal close marks session as failed and writes the failed pointer", () => {
      const mock = createMockWs();
      seedSession("call-1", {
        id: "call-1",
        conversationId: "conv-1",
        status: "in_progress",
        startedAt: Date.now() - 60000,
        toNumber: "+15551234567",
        initiatedFromConversationId: "conv-origin",
      });

      const session = new MediaStreamCallSession(mock.ws, "call-1");
      session.handleTransportClosed(1006, "abnormal-close");

      expect(getCallSession("call-1")).toMatchObject({
        status: "failed",
        lastError: expect.stringContaining("abnormal-close"),
      });
      expect(completions).toContainEqual(["call-1", "conv-1"]);
      expect(posted("conv-origin")).toContain("+15551234567");
      expect(posted("conv-origin")).toContain("failed:");
    });

    test("tunnel-lost close code decodes to a readable failure detail", () => {
      const mock = createMockWs();
      seedSession("call-1", {
        id: "call-1",
        conversationId: "conv-1",
        status: "in_progress",
        startedAt: Date.now() - 60000,
        toNumber: "+16175550142",
        initiatedFromConversationId: "conv-origin",
      });

      const session = new MediaStreamCallSession(mock.ws, "call-1");
      // The gateway's close reason is dropped in relay, so only the code
      // arrives; it must decode to something a human can act on.
      session.handleTransportClosed(GATEWAY_TUNNEL_LOST_WS_CLOSE_CODE);

      expect(getCallSession("call-1")).toMatchObject({
        status: "failed",
        lastError:
          "Media stream WebSocket closed unexpectedly: public ingress tunnel disconnected",
      });
      expect(posted("conv-origin")).toContain("+16175550142");
      expect(posted("conv-origin")).toContain(
        "failed: public ingress tunnel disconnected",
      );
    });

    test("close on already-terminal session is a no-op", () => {
      const mock = createMockWs();
      seedSession("call-1", {
        id: "call-1",
        conversationId: "conv-1",
        status: "completed",
        toNumber: "+15551234567",
      });

      const session = new MediaStreamCallSession(mock.ws, "call-1");
      session.handleTransportClosed(1000);

      // updateCallSession should NOT have been called because session
      // was already terminal
      expect(getCallSession("call-1")).toMatchObject({
        status: "completed",
        endedAt: null,
      });
    });
  });

  describe("destroy", () => {
    test("destroys the controller and marks output as closed", async () => {
      const mock = createMockWs();
      seedSession("call-1", {
        id: "call-1",
        conversationId: "conv-1",
        status: "initiated",
        task: null,
        startedAt: null,
        toNumber: "+15551234567",
      });

      const session = new MediaStreamCallSession(mock.ws, "call-1");
      // Trigger start to create a controller
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      session.destroy();
      expect(mockDestroy).toHaveBeenCalled();
    });

    test("destroy is idempotent", () => {
      const mock = createMockWs();
      const session = new MediaStreamCallSession(mock.ws, "call-1");
      session.destroy();
      session.destroy(); // Should not throw
    });

    test("messages after destroy are dropped", () => {
      const mock = createMockWs();
      const session = new MediaStreamCallSession(mock.ws, "call-1");
      session.destroy();

      // Should not throw or create side effects
      session.handleMessage(makeStartMessage());
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);
    });
  });

  describe("media event forwarding", () => {
    test("media events are forwarded to the STT session without errors", () => {
      const mock = createMockWs();
      seedSession("call-1", {
        id: "call-1",
        conversationId: "conv-1",
        status: "initiated",
        task: null,
        startedAt: null,
        toNumber: "+15551234567",
      });

      const session = new MediaStreamCallSession(mock.ws, "call-1");
      session.handleMessage(makeStartMessage());

      // Send media frames — should not throw
      const payload = Buffer.from("test-audio").toString("base64");
      session.handleMessage(makeMediaMessage(payload, "1"));
      session.handleMessage(makeMediaMessage(payload, "2"));
      session.handleMessage(makeMediaMessage(payload, "3"));
    });

    test("mark events are forwarded without errors", () => {
      const mock = createMockWs();
      const session = new MediaStreamCallSession(mock.ws, "call-1");

      // Mark events should be silently handled
      session.handleMessage(makeMarkMessage("end-of-turn"));
    });

    test("inbound mark echo is routed into the output drain tracker", () => {
      const mock = createMockWs();
      const session = new MediaStreamCallSession(mock.ws, "call-1");
      const noteEcho = jest.spyOn(session.getOutput(), "notePlaybackMarkEcho");

      session.handleMessage(makeMarkMessage("end-of-turn:3"));

      expect(noteEcho).toHaveBeenCalledWith("end-of-turn:3");
    });

    test("mark echo after disposal does not touch the output", () => {
      const mock = createMockWs();
      const session = new MediaStreamCallSession(mock.ws, "call-1");
      const noteEcho = jest.spyOn(session.getOutput(), "notePlaybackMarkEcho");

      session.destroy();
      session.handleMessage(makeMarkMessage("end-of-turn:3"));

      expect(noteEcho).not.toHaveBeenCalled();
    });

    test("stop events are forwarded to the STT session", () => {
      const mock = createMockWs();
      seedSession("call-1", {
        id: "call-1",
        conversationId: "conv-1",
        status: "initiated",
        task: null,
        startedAt: null,
        toNumber: "+15551234567",
      });

      const session = new MediaStreamCallSession(mock.ws, "call-1");
      session.handleMessage(makeStartMessage());
      session.handleMessage(makeStopMessage());

      // Stop is informational; the session continues until WebSocket closes
    });
  });

  describe("malformed messages", () => {
    test("invalid JSON is dropped silently", () => {
      const mock = createMockWs();
      const session = new MediaStreamCallSession(mock.ws, "call-1");
      // Should not throw
      session.handleMessage("not json {{{");
    });

    test("unknown event types are dropped silently", () => {
      const mock = createMockWs();
      const session = new MediaStreamCallSession(mock.ws, "call-1");
      session.handleMessage(JSON.stringify({ event: "unknown_type" }));
    });
  });
});

describe("media-stream output egress", () => {
  // These tests exercise the async playback queue which relies on real
  // timers (setTimeout / Bun.sleep). Override the global fake-timers
  // from the outer beforeEach for this block.
  beforeEach(() => {
    jest.useRealTimers();
  });

  test("sendTextToken with text produces outbound media frames", async () => {
    const mockWs = createMockWs();
    seedSession("call-out-1", {
      id: "call-out-1",
      conversationId: "conv-out-1",
      status: "initiated",
      task: "Outbound test",
      startedAt: null,
      toNumber: "+15551234567",
    });

    const session = new MediaStreamCallSession(mockWs.ws, "call-out-1");
    session.handleMessage(makeStartMessage());

    // Simulate the controller sending text to the output adapter
    const output = session.getOutput();
    output.sendTextToken("Hello caller", true);

    // Allow the async playback queue to drain
    await Bun.sleep(50);

    // The output should have sent at least an end-of-turn mark.
    // An unconfigured TTS provider still completes the turn.
    const markMessages = mockWs.sent.filter(
      (s) => JSON.parse(s).event === "mark",
    );
    expect(markMessages.length).toBeGreaterThan(0);

    const markParsed = JSON.parse(markMessages[0]);
    expect(markParsed.mark.name).toBe("end-of-turn:1");
  });

  test("empty sendTextToken (end-of-turn signal) sends only a mark, no media", async () => {
    const mockWs = createMockWs();
    seedSession("call-eot-1", {
      id: "call-eot-1",
      conversationId: "conv-eot-1",
      status: "initiated",
      task: null,
      startedAt: null,
      toNumber: "+15551234567",
    });

    const session = new MediaStreamCallSession(mockWs.ws, "call-eot-1");
    session.handleMessage(makeStartMessage());

    const output = session.getOutput();
    output.sendTextToken("", true);

    await Bun.sleep(50);

    // Should send a mark but no media frames
    const mediaMessages = mockWs.sent.filter(
      (s) => JSON.parse(s).event === "media",
    );
    const markMessages = mockWs.sent.filter(
      (s) => JSON.parse(s).event === "mark",
    );

    expect(mediaMessages).toHaveLength(0);
    expect(markMessages.length).toBeGreaterThan(0);
  });

  test("sendAudioPayload sends media frames to Twilio", () => {
    const mockWs = createMockWs();
    seedSession("call-audio-1", {
      id: "call-audio-1",
      conversationId: "conv-audio-1",
      status: "initiated",
      task: null,
      startedAt: null,
      toNumber: "+15551234567",
    });

    const session = new MediaStreamCallSession(mockWs.ws, "call-audio-1");
    session.handleMessage(makeStartMessage());

    const output = session.getOutput();
    const payload = Buffer.from("test-audio-data").toString("base64");
    output.sendAudioPayload(payload);

    const mediaMessages = mockWs.sent.filter(
      (s) => JSON.parse(s).event === "media",
    );
    expect(mediaMessages).toHaveLength(1);
    expect(JSON.parse(mediaMessages[0]).media.payload).toBe(payload);
  });

  test("clearAudio sends clear command and flushes playback queue", async () => {
    const mockWs = createMockWs();
    seedSession("call-barge-1", {
      id: "call-barge-1",
      conversationId: "conv-barge-1",
      status: "initiated",
      task: null,
      startedAt: null,
      toNumber: "+15551234567",
    });

    const session = new MediaStreamCallSession(mockWs.ws, "call-barge-1");
    session.handleMessage(makeStartMessage());

    const output = session.getOutput();

    // Queue some output
    output.sendTextToken("This will be interrupted", true);

    // Immediately barge-in
    output.clearAudio();

    await Bun.sleep(50);

    // Should have sent a clear command
    const clearMessages = mockWs.sent.filter(
      (s) => JSON.parse(s).event === "clear",
    );
    expect(clearMessages.length).toBeGreaterThanOrEqual(1);
  });

  test("barge-in via speech start clears audio and interrupts controller", async () => {
    const mockWs = createMockWs();
    seedSession("call-interrupt-1", {
      id: "call-interrupt-1",
      conversationId: "conv-interrupt-1",
      status: "initiated",
      task: "Test task",
      startedAt: null,
      toNumber: "+15551234567",
    });

    const session = new MediaStreamCallSession(mockWs.ws, "call-interrupt-1");
    session.handleMessage(makeStartMessage());
    await session.whenSetupSettled();

    // Verify the controller is created
    expect(session.getController()).not.toBeNull();

    // Simulate a caller starting to speak (barge-in) by sending media
    // while the assistant would be speaking. The handleSpeechStart callback
    // should clear audio and call handleInterrupt on the controller.
    // Note: In the real flow, the STT session detects speech start from
    // audio energy. Here we verify the wiring by checking that the
    // controller's handleInterrupt was called (if speech start fires).
    // The STT session is stubbed, so we verify the output adapter's
    // clearAudio works independently.
    const output = session.getOutput();
    output.clearAudio();

    const clearMessages = mockWs.sent.filter(
      (s) => JSON.parse(s).event === "clear",
    );
    expect(clearMessages.length).toBeGreaterThanOrEqual(1);
  });
});

describe("activeMediaStreamSessions registry", () => {
  test("sessions can be added and retrieved", () => {
    const mock = createMockWs();
    const session = new MediaStreamCallSession(mock.ws, "call-1");
    activeMediaStreamSessions.set("call-1", session);
    expect(activeMediaStreamSessions.get("call-1")).toBe(session);
    activeMediaStreamSessions.delete("call-1");
    expect(activeMediaStreamSessions.get("call-1")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Scenario-driven setup outcome coverage
// ---------------------------------------------------------------------------
// These tests exercise the deny and unsupported-action branches in
// MediaStreamCallSession.handleStart by overriding mockRouteSetupResult
// before sending a start message.

describe("media-stream setup outcome scenarios", () => {
  describe("deny outcome", () => {
    test("deny outcome records inbound_acl_denied event and sets status to failed", async () => {
      mockRouteSetupResult = {
        outcome: {
          action: "deny",
          message: "This number is not authorized.",
          logReason: "Inbound voice ACL: blocked caller",
        },
        resolved: {
          assistantId: "self",
          isInbound: true,
          otherPartyNumber: "+15559998888",
          actorTrust: { trustClass: "unknown", memberRecord: null },
        },
      };

      const mockWs = createMockWs();
      seedSession("call-deny-1", {
        id: "call-deny-1",
        conversationId: "conv-deny-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+15559998888",
        toNumber: "+15550001111",
      });

      const session = new MediaStreamCallSession(mockWs.ws, "call-deny-1");
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // Should record an inbound_acl_denied event
      expect(events()).toContainEqual(
        expect.objectContaining({
          callSessionId: "call-deny-1",
          eventType: "inbound_acl_denied",
          data: expect.objectContaining({
            from: "+15559998888",
          }),
        }),
      );

      // Should update session to failed
      expect(getCallSession("call-deny-1")).toMatchObject({
        status: "failed",
        lastError: "Inbound voice ACL: blocked caller",
      });

      // Should NOT register a controller (deny path skips it)
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);
    });

    test("deny outcome speaks the denial message", async () => {
      mockRouteSetupResult = {
        outcome: {
          action: "deny",
          message: "This number is not authorized to use this assistant.",
          logReason: "Inbound voice ACL: member policy deny",
        },
        resolved: {
          assistantId: "self",
          isInbound: true,
          otherPartyNumber: "+15559998888",
          actorTrust: { trustClass: "unknown", memberRecord: null },
        },
      };

      const mockWs = createMockWs();
      seedSession("call-deny-speak-1", {
        id: "call-deny-speak-1",
        conversationId: "conv-deny-speak-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+15559998888",
        toNumber: "+15550001111",
      });

      const session = new MediaStreamCallSession(
        mockWs.ws,
        "call-deny-speak-1",
      );
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // The denial should reach the synthesis provider.
      await waitFor(() =>
        spoken.includes("This number is not authorized to use this assistant."),
      );
      expect(spoken).toContainEqual(
        "This number is not authorized to use this assistant.",
      );
    });

    test("deny outcome runs finalization", async () => {
      mockRouteSetupResult = {
        outcome: {
          action: "deny",
          message: "Not authorized.",
          logReason: "ACL deny",
        },
        resolved: {
          assistantId: "self",
          isInbound: true,
          otherPartyNumber: "+15559998888",
          actorTrust: { trustClass: "unknown", memberRecord: null },
        },
      };

      const mockWs = createMockWs();
      seedSession("call-deny-finalize-1", {
        id: "call-deny-finalize-1",
        conversationId: "conv-deny-finalize-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+15559998888",
        toNumber: "+15550001111",
      });

      const session = new MediaStreamCallSession(
        mockWs.ws,
        "call-deny-finalize-1",
      );
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // finalizeCall should be called because early teardown runs it inline
      expect(completions).toContainEqual([
        "call-deny-finalize-1",
        "conv-deny-finalize-1",
      ]);
    });
  });

  describe("normal_call reset after deny", () => {
    test("normal_call after deny scenario still creates controller", async () => {
      // Verify that after a deny-scenario test, resetting to normal_call
      // properly creates a controller (no cross-test pollution).
      mockRouteSetupResult = {
        outcome: { action: "normal_call", isInbound: true },
        resolved: {
          assistantId: "self",
          isInbound: true,
          otherPartyNumber: "+15551234567",
          actorTrust: { trustClass: "guardian", memberRecord: null },
        },
      };

      const mockWs = createMockWs();
      seedSession("call-reset-1", {
        id: "call-reset-1",
        conversationId: "conv-reset-1",
        status: "initiated",
        task: "Test task",
        startedAt: null,
        toNumber: "+15551234567",
      });

      const session = new MediaStreamCallSession(mockWs.ws, "call-reset-1");
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // Controller should be registered for normal calls
      expect(getCallController("call-reset-1")).toBeDefined();

      // Initial greeting should fire
      expect(mockStartInitialGreeting).toHaveBeenCalled();
    });
  });

  // ── Barge-in regression ──────────────────────────────────────────

  describe("barge-in gating", () => {
    test("immediate inbound audio after stream start does not trigger handleInterrupt", async () => {
      const mockWs = createMockWs();
      seedSession("call-bargein-1", {
        id: "call-bargein-1",
        conversationId: "conv-bargein-1",
        status: "initiated",
        task: null,
        startedAt: null,
        toNumber: "+15551234567",
      });

      const session = new MediaStreamCallSession(mockWs.ws, "call-bargein-1");

      // Stream start bootstraps the controller
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();
      expect(mockStartInitialGreeting).toHaveBeenCalled();

      // Immediate inbound audio (speech-like payloads) before the assistant
      // has spoken. The controller is idle and nothing is playing, so there
      // is nothing to interrupt: the guard never arms, however long the
      // caller talks, and the controller is never consulted.
      const speechPayload = Buffer.alloc(160, 0x00).toString("base64");
      for (let i = 1; i <= 16; i++) {
        session.handleMessage(makeMediaMessage(speechPayload, String(i)));
      }
      expect(mockHandleBargeIn).not.toHaveBeenCalled();
      expect(mockHandleInterrupt).not.toHaveBeenCalled();

      // Nothing was audible, so nothing was cleared: the queued greeting
      // still plays.
      const clearCommands = mockWs.sent.filter(
        (s) => JSON.parse(s).event === "clear",
      );
      expect(clearCommands.length).toBe(0);

      expect(getCallSession("call-bargein-1")?.status).toBe("in_progress");

      session.destroy();
    });

    test("barge-in is accepted when controller is speaking", async () => {
      // Configure mock to indicate the controller is speaking; like the
      // real controller, it fires onAccepted before interrupting.
      mockHandleBargeIn.mockImplementation((onAccepted?: () => void) => {
        onAccepted?.();
        return true;
      });
      mockControllerState = "speaking";

      const mockWs = createMockWs();
      seedSession("call-bargein-2", {
        id: "call-bargein-2",
        conversationId: "conv-bargein-2",
        status: "in_progress",
        task: null,
        startedAt: Date.now() - 5000,
        toNumber: "+15551234567",
      });

      const session = new MediaStreamCallSession(mockWs.ws, "call-bargein-2");
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // Sustained inbound speech while the assistant is speaking. A
      // high-amplitude mu-law payload trips speech detection on every
      // 20 ms frame; the guard fires once 250 ms have accumulated.
      const speechPayload = Buffer.alloc(160, 0x00).toString("base64");
      for (let i = 1; i <= 13; i++) {
        session.handleMessage(makeMediaMessage(speechPayload, String(i)));
      }

      // handleBargeIn was called once (returning true), and the accepted
      // barge-in flushed outbound audio via the onAccepted hook.
      expect(mockHandleBargeIn).toHaveBeenCalledTimes(1);
      const clearCommands = mockWs.sent.filter(
        (s) => JSON.parse(s).event === "clear",
      );
      expect(clearCommands.length).toBe(1);

      session.destroy();
    });

    test("speech from the caller's own utterance does not carry into a turn that starts mid-utterance", async () => {
      mockHandleBargeIn.mockImplementation((onAccepted?: () => void) => {
        onAccepted?.();
        return true;
      });

      const mockWs = createMockWs();
      seedSession("call-bargein-4", {
        id: "call-bargein-4",
        conversationId: "conv-bargein-4",
        status: "in_progress",
        task: null,
        startedAt: Date.now() - 5000,
        toNumber: "+15555550198",
      });

      const session = new MediaStreamCallSession(mockWs.ws, "call-bargein-4");
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // 240 ms of the caller's own utterance while the controller is idle.
      const speechPayload = Buffer.alloc(160, 0x00).toString("base64");
      let chunk = 1;
      for (let i = 0; i < 12; i++) {
        session.handleMessage(makeMediaMessage(speechPayload, String(chunk++)));
      }
      // A streaming final starts the assistant turn before the local VAD
      // ends the utterance. One more speech frame must not cut it off.
      mockControllerState = "processing";
      session.handleMessage(makeMediaMessage(speechPayload, String(chunk++)));
      expect(mockHandleBargeIn).not.toHaveBeenCalled();

      // Sustained speech during the turn still does.
      for (let i = 0; i < 12; i++) {
        session.handleMessage(makeMediaMessage(speechPayload, String(chunk++)));
      }
      expect(mockHandleBargeIn).toHaveBeenCalledTimes(1);

      session.destroy();
    });

    test("speech that stops short of the guard never reaches the controller", async () => {
      mockHandleBargeIn.mockImplementation((onAccepted?: () => void) => {
        onAccepted?.();
        return true;
      });
      mockControllerState = "processing";

      const mockWs = createMockWs();
      seedSession("call-bargein-3", {
        id: "call-bargein-3",
        conversationId: "conv-bargein-3",
        status: "in_progress",
        task: null,
        startedAt: Date.now() - 5000,
        toNumber: "+15555550199",
      });

      const session = new MediaStreamCallSession(mockWs.ws, "call-bargein-3");
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // 100 ms of speech, then a silence gap past the tolerance: the run
      // resets, and another 100 ms of speech is still short of the guard.
      const speechPayload = Buffer.alloc(160, 0x00).toString("base64");
      const silencePayload = Buffer.alloc(160, 0xff).toString("base64");
      let chunk = 1;
      for (let i = 0; i < 5; i++) {
        session.handleMessage(makeMediaMessage(speechPayload, String(chunk++)));
      }
      for (let i = 0; i < 15; i++) {
        session.handleMessage(
          makeMediaMessage(silencePayload, String(chunk++)),
        );
      }
      for (let i = 0; i < 5; i++) {
        session.handleMessage(makeMediaMessage(speechPayload, String(chunk++)));
      }

      expect(mockHandleBargeIn).not.toHaveBeenCalled();
      expect(
        mockWs.sent.filter((s) => JSON.parse(s).event === "clear").length,
      ).toBe(0);

      session.destroy();
    });
  });

  // ── E2E regression scenario ──────────────────────────────────────

  describe("end-to-end regression: connected call that stays active", () => {
    test("stream connects, inbound audio starts, call remains active for a turn, controller only destroyed at stop/hangup", async () => {
      const mockWs = createMockWs();
      seedSession("call-e2e-1", {
        id: "call-e2e-1",
        conversationId: "conv-e2e-1",
        status: "initiated",
        task: null,
        startedAt: null,
        toNumber: "+15551234567",
      });

      const session = new MediaStreamCallSession(mockWs.ws, "call-e2e-1");

      // 1. Stream connects — start event arrives
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();
      expect(getCallController("call-e2e-1")).toBeDefined();
      expect(mockStartInitialGreeting).toHaveBeenCalled();

      // Verify session was updated to in_progress
      expect(getCallSession("call-e2e-1")).toMatchObject({
        status: "in_progress",
      });

      // 2. Inbound audio starts immediately (controller idle — barge-in ignored)
      const payload = Buffer.from("test-audio").toString("base64");
      for (let i = 1; i <= 5; i++) {
        session.handleMessage(makeMediaMessage(payload, String(i)));
      }

      // handleInterrupt should NOT have been called (gated barge-in)
      expect(mockHandleInterrupt).not.toHaveBeenCalled();

      // 3. Controller is NOT destroyed yet — still active
      expect(mockDestroy).not.toHaveBeenCalled();

      // 4. More media frames arrive (simulating ongoing call)
      for (let i = 6; i <= 10; i++) {
        session.handleMessage(makeMediaMessage(payload, String(i)));
      }

      // Controller still not destroyed
      expect(mockDestroy).not.toHaveBeenCalled();

      // 5. Stop event arrives — controller should be cleaned up
      //    only when the session is fully destroyed
      session.handleMessage(makeStopMessage());

      // WebSocket close triggers full teardown
      updateCallSession("call-e2e-1", {
        status: "in_progress",
        startedAt: Date.now() - 30000,
      });
      session.handleTransportClosed(1000, "normal-close");

      expect(getCallSession("call-e2e-1")).toMatchObject({
        status: "completed",
      });

      // Now destroy
      session.destroy();
      expect(mockDestroy).toHaveBeenCalled();
    });
  });

  // ── Admission floor enforcement on the media-stream transport ────────
  // The phone channel is no longer exempt from per-channel admission, so the
  // trust floor must be enforced on this transport too — not just the
  // gateway's no_one kill switch. handleStart resolves the phone admission
  // policy (riding the caller-trust verdict read — one gateway round-trip)
  // and threads it into routeSetup; a floor-denied caller (e.g. guardian_only
  // vs a trusted_contact) produces a `deny` outcome here, which speaks a
  // denial + tears down and never starts a normal call.

  describe("admission floor enforcement", () => {
    test("resolves the phone admission policy on the single trust read and threads it into routeSetup", async () => {
      mockAdmissionPolicy = "guardian_only";

      const mockWs = createMockWs();
      seedSession("call-floor-thread-1", {
        id: "call-floor-thread-1",
        conversationId: "conv-floor-thread-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+14155550000",
        toNumber: "+15550001111",
      });

      const session = new MediaStreamCallSession(
        mockWs.ws,
        "call-floor-thread-1",
      );
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // Exactly one gateway read on the setup path: the combined verdict +
      // admission-policy IPC. No separate guardian display-name prime or
      // delivery cache warm.
      expect(gateway.callCount("resolve_inbound_trust")).toBe(1);
      expect(gateway.lastCall("resolve_inbound_trust")?.params).toEqual({
        channelType: "phone",
        actorExternalId: "+14155550000",
      });
      expect(gateway.callCount("resolve_guardian_delivery")).toBe(0);

      expect(mockRouteSetup).toHaveBeenCalledWith(
        expect.objectContaining({
          callSessionId: "call-floor-thread-1",
          admissionPolicy: "guardian_only",
        }),
      );
    });

    test("guardian_only floor denies a trusted-contact caller — speaks denial, tears down, no controller", async () => {
      mockAdmissionPolicy = "guardian_only";
      // With the floor wired, the real router would return `deny` for a
      // below-floor (trusted_contact) caller; the mock reflects that outcome.
      mockRouteSetupResult = {
        outcome: {
          action: "deny",
          message:
            "This number is not authorized to reach the assistant right now.",
          logReason: "Inbound voice admission floor: guardian_only",
        },
        resolved: {
          assistantId: "self",
          isInbound: true,
          otherPartyNumber: "+14155550000",
          actorTrust: { trustClass: "trusted_contact", memberRecord: null },
        },
      };

      const mockWs = createMockWs();
      seedSession("call-floor-deny-1", {
        id: "call-floor-deny-1",
        conversationId: "conv-floor-deny-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+14155550000",
        toNumber: "+15550001111",
      });

      const session = new MediaStreamCallSession(
        mockWs.ws,
        "call-floor-deny-1",
      );
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // Policy was passed into routeSetup.
      expect(mockRouteSetup).toHaveBeenCalledWith(
        expect.objectContaining({ admissionPolicy: "guardian_only" }),
      );

      // Denial spoken, session failed, no controller, finalization ran.
      await waitFor(() =>
        spoken.includes(
          "This number is not authorized to reach the assistant right now.",
        ),
      );
      expect(spoken).toContainEqual(
        "This number is not authorized to reach the assistant right now.",
      );
      expect(getCallSession("call-floor-deny-1")).toMatchObject({
        status: "failed",
        lastError: "Inbound voice admission floor: guardian_only",
      });
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);
      expect(mockStartInitialGreeting).not.toHaveBeenCalled();
      expect(completions).toContainEqual([
        "call-floor-deny-1",
        "conv-floor-deny-1",
      ]);
    });

    test("null policy (no enforcement) leaves behavior unchanged — normal call proceeds", async () => {
      mockAdmissionPolicy = null;
      // routeSetup default is normal_call.

      const mockWs = createMockWs();
      seedSession("call-floor-null-1", {
        id: "call-floor-null-1",
        conversationId: "conv-floor-null-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+14155550000",
        toNumber: "+15550001111",
      });

      const session = new MediaStreamCallSession(
        mockWs.ws,
        "call-floor-null-1",
      );
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // Null policy is still threaded through (router skips the floor).
      expect(mockRouteSetup).toHaveBeenCalledWith(
        expect.objectContaining({ admissionPolicy: null }),
      );

      // Normal call proceeds: controller registered + greeting fired.
      expect(getCallController("call-floor-null-1")).toBeDefined();
      expect(mockStartInitialGreeting).toHaveBeenCalled();
    });

    test("unreachable gateway fails closed — inbound setup denied without routing", async () => {
      mockTrustReadUnavailable = true;

      const mockWs = createMockWs();
      seedSession("call-floor-unavail-1", {
        id: "call-floor-unavail-1",
        conversationId: "conv-floor-unavail-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+15555550142",
        toNumber: "+15555550143",
      });

      const session = new MediaStreamCallSession(
        mockWs.ws,
        "call-floor-unavail-1",
      );
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // Fail closed promptly: no routing.
      expect(mockRouteSetup).not.toHaveBeenCalled();

      // Standard deny teardown: unavailable copy spoken, session failed,
      // no controller, finalization ran.
      await waitFor(() =>
        spoken.includes(
          "The assistant is unable to take this call right now. Please try again later.",
        ),
      );
      expect(spoken).toContainEqual(
        "The assistant is unable to take this call right now. Please try again later.",
      );
      expect(getCallSession("call-floor-unavail-1")).toMatchObject({
        status: "failed",
        lastError: "Inbound voice admission floor: gateway unreachable",
      });
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);
      expect(mockStartInitialGreeting).not.toHaveBeenCalled();
      expect(completions).toContainEqual([
        "call-floor-unavail-1",
        "conv-floor-unavail-1",
      ]);
    });

    test("unreachable gateway does not affect an outbound call (admission not consulted)", async () => {
      mockTrustReadUnavailable = true;
      mockRouteSetupResult = {
        outcome: { action: "normal_call", isInbound: false },
        resolved: {
          assistantId: "self",
          isInbound: false,
          otherPartyNumber: "+15555550144",
          actorTrust: { trustClass: "guardian", memberRecord: null },
        },
      };

      const mockWs = createMockWs();
      seedSession("call-outbound-unavail-1", {
        id: "call-outbound-unavail-1",
        conversationId: "conv-outbound-unavail-1",
        initiatedFromConversationId: "conv-outbound-unavail-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+15555550143",
        toNumber: "+15555550144",
      });

      const session = new MediaStreamCallSession(
        mockWs.ws,
        "call-outbound-unavail-1",
      );
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // Outbound routes normally; the failed read degrades to a null policy
      // and a null verdict (the router ignores admission on outbound and owns
      // the missing-verdict abort posture).
      expect(mockRouteSetup).toHaveBeenCalledWith(
        expect.objectContaining({ admissionPolicy: null, verdict: null }),
      );
      expect(getCallController("call-outbound-unavail-1")).toBeDefined();
      expect(mockStartInitialGreeting).toHaveBeenCalled();
    });

    test("a floor-denied caller's transcript is dropped during setup routing", async () => {
      mockAdmissionPolicy = "guardian_only";
      mockRouteSetupResult = {
        outcome: {
          action: "deny",
          message:
            "This number is not authorized to reach the assistant right now.",
          logReason: "Inbound voice admission floor: guardian_only",
        },
        resolved: {
          assistantId: "self",
          isInbound: true,
          otherPartyNumber: "+14155550000",
          actorTrust: { trustClass: "trusted_contact", memberRecord: null },
        },
      };

      const mockWs = createMockWs();
      seedSession("call-floor-drop-1", {
        id: "call-floor-drop-1",
        conversationId: "conv-floor-drop-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+14155550000",
        toNumber: "+15550001111",
      });

      const session = new MediaStreamCallSession(
        mockWs.ws,
        "call-floor-drop-1",
      );
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // No controller exists for a denied caller, so even if a transcript
      // arrived it could never reach handleCallerUtterance / be persisted.
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);
      expect(mockHandleCallerUtterance).not.toHaveBeenCalled();
      // No caller_spoke event recorded for the denied caller.
      const callerSpoke = events().filter(
        (e) =>
          e.callSessionId === "call-floor-drop-1" &&
          e.eventType === "caller_spoke",
      );
      expect(callerSpoke.length).toBe(0);
    });

    test("a DTMF digit received during setup routing is dropped", async () => {
      // Gate the trust read so setupRouting is still true when the DTMF
      // frame arrives (simulating a digit during the gateway IPC read).
      let releaseGate!: () => void;
      mockTrustReadGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      const mockWs = createMockWs();
      seedSession("call-dtmf-drop-1", {
        id: "call-dtmf-drop-1",
        conversationId: "conv-dtmf-drop-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+14155550000",
        toNumber: "+15550001111",
      });

      const session = new MediaStreamCallSession(mockWs.ws, "call-dtmf-drop-1");
      session.handleMessage(makeStartMessage());

      // DTMF arrives while the trust read is still pending.
      session.handleMessage(makeDtmfMessage("5"));

      releaseGate();
      await session.whenSetupSettled();

      // The digit was dropped during setup: no caller_spoke event, no
      // controller interaction.
      const callerSpoke = events().filter(
        (e) =>
          e.callSessionId === "call-dtmf-drop-1" &&
          e.eventType === "caller_spoke",
      );
      expect(callerSpoke.length).toBe(0);
      expect(mockHandleCallerUtterance).not.toHaveBeenCalled();
    });

    test("session disposed during the trust read aborts setup — no controller, no greeting", async () => {
      // Gate the trust read so the session can be disposed (as the WS
      // close handler does) while handleStart is awaiting it.
      let releaseGate!: () => void;
      mockTrustReadGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      const mockWs = createMockWs();
      seedSession("call-disposed-1", {
        id: "call-disposed-1",
        conversationId: "conv-disposed-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+14155550000",
        toNumber: "+15550001111",
      });

      const session = new MediaStreamCallSession(mockWs.ws, "call-disposed-1");
      session.handleMessage(makeStartMessage());

      // Twilio closes the WebSocket mid-read: the server disposes the session.
      session.destroy();

      // Now let the trust read resolve and setup routing resume.
      releaseGate();
      await session.whenSetupSettled();

      // Setup must have aborted: routeSetup never ran, no controller, no greeting.
      expect(mockRouteSetup).not.toHaveBeenCalled();
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);
      expect(mockStartInitialGreeting).not.toHaveBeenCalled();
      expect(spoken).toHaveLength(0);
    });
  });

  // ── Gateway trust verdict ──────────────────────────────────────────
  // handleStart awaits readPhoneCallerTrust for the inbound caller and
  // threads the verdict into routeSetup, so the media-stream transport
  // enforces the gateway ACL. routeSetup itself decides verdict-vs-local;
  // these tests assert the verdict is fetched and passed.

  describe("gateway trust verdict", () => {
    test("fetches the inbound caller's verdict and threads it into routeSetup", async () => {
      mockInboundVerdict = {
        trustClass: "trusted_contact",
        canonicalSenderId: "+14155550000",
        type: "phone",
        address: "+14155550000",
        contactId: "contact-1",
        channelId: "channel-1",
        status: "verified",
        policy: "allow",
        resolutionFailed: false,
      };

      const mockWs = createMockWs();
      seedSession("call-verdict-thread-1", {
        id: "call-verdict-thread-1",
        conversationId: "conv-verdict-thread-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+14155550000",
        toNumber: "+15550001111",
      });

      const session = new MediaStreamCallSession(
        mockWs.ws,
        "call-verdict-thread-1",
      );
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // Verdict fetched for the inbound caller (from number) on the phone channel.
      expect(gateway.lastCall("resolve_inbound_trust")?.params).toEqual({
        channelType: "phone",
        actorExternalId: "+14155550000",
      });
      // Verdict threaded into routeSetup.
      expect(mockRouteSetup).toHaveBeenCalledWith(
        expect.objectContaining({ verdict: mockInboundVerdict }),
      );
    });

    test("a blocked/denied member verdict is enforced (deny) on the media-stream transport", async () => {
      // The real router returns `deny` for a member verdict whose ACL is
      // blocked/revoked/deny; the mock reflects that outcome here.
      mockInboundVerdict = {
        trustClass: "unknown",
        canonicalSenderId: "+14155550000",
        type: "phone",
        address: "+14155550000",
        contactId: "contact-1",
        channelId: "channel-1",
        status: "blocked",
        policy: "deny",
        resolutionFailed: false,
      };
      mockRouteSetupResult = {
        outcome: {
          action: "deny",
          message:
            "This number is not authorized to reach the assistant right now.",
          logReason: "Inbound voice ACL: member blocked",
        },
        resolved: {
          assistantId: "self",
          isInbound: true,
          otherPartyNumber: "+14155550000",
          actorTrust: { trustClass: "unknown", memberRecord: null },
        },
      };

      const mockWs = createMockWs();
      seedSession("call-verdict-deny-1", {
        id: "call-verdict-deny-1",
        conversationId: "conv-verdict-deny-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+14155550000",
        toNumber: "+15550001111",
      });

      const session = new MediaStreamCallSession(
        mockWs.ws,
        "call-verdict-deny-1",
      );
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // Verdict was passed into routeSetup, which denied the caller.
      expect(mockRouteSetup).toHaveBeenCalledWith(
        expect.objectContaining({ verdict: mockInboundVerdict }),
      );
      await waitFor(() =>
        spoken.includes(
          "This number is not authorized to reach the assistant right now.",
        ),
      );
      expect(spoken).toContainEqual(
        "This number is not authorized to reach the assistant right now.",
      );
      expect(getCallSession("call-verdict-deny-1")).toMatchObject({
        status: "failed",
      });
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);
      expect(mockStartInitialGreeting).not.toHaveBeenCalled();
    });
  });

  // ── Setup routing failure teardown ─────────────────────────────────
  // routeSetup throws on an outbound unusable verdict (and on gateway
  // pending-session/invite read failures). The rejection must end the
  // call — never a live silent line with no flow or controller.

  describe("setup routing failure teardown", () => {
    test("outbound unusable-verdict abort marks the session failed and ends the call", async () => {
      mockRouteSetupError = new Error(
        "Voice setup: caller trust verdict unavailable (missing) — aborting outbound setup",
      );

      const mockWs = createMockWs();
      seedSession("call-setup-fail-1", {
        id: "call-setup-fail-1",
        conversationId: "conv-setup-fail-1",
        initiatedFromConversationId: "conv-origin-fail-1",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+15555550143",
        toNumber: "+15555550144",
      });

      const session = new MediaStreamCallSession(
        mockWs.ws,
        "call-setup-fail-1",
      );
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      // Session marked failed with the abort detail, failure event recorded.
      expect(getCallSession("call-setup-fail-1")).toMatchObject({
        status: "failed",
        lastError: expect.stringContaining("trust verdict unavailable"),
      });
      expect(events()).toContainEqual(
        expect.objectContaining({
          callSessionId: "call-setup-fail-1",
          eventType: "call_failed",
          data: expect.objectContaining({ reason: "setup_routing_failed" }),
        }),
      );

      // Initiating conversation is told the call failed.
      expect(posted("conv-origin-fail-1")).toContain("+15555550144");
      expect(posted("conv-origin-fail-1")).toContain(
        "failed: call setup failed",
      );

      // Stream ended, session finalized — no controller, no setup flow.
      expect(mockWs.closed).toBe(true);
      expect(completions).toContainEqual([
        "call-setup-fail-1",
        "conv-setup-fail-1",
      ]);
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);
      expect(session.getController()).toBeNull();
      expect(session.getSetupFlow()).toBeNull();

      // Subsequent transcripts have nowhere to go and are dropped, not
      // silently consumed by a half-alive session.
      expect(mockHandleCallerUtterance).not.toHaveBeenCalled();
    });

    test("inbound setup-read failure also tears down (no pointer message)", async () => {
      mockRouteSetupError = new Error("gateway pending-session read failed");

      const mockWs = createMockWs();
      seedSession("call-setup-fail-2", {
        id: "call-setup-fail-2",
        conversationId: "conv-setup-fail-2",
        status: "initiated",
        task: null,
        startedAt: null,
        fromNumber: "+15555550145",
        toNumber: "+15555550146",
      });

      const session = new MediaStreamCallSession(
        mockWs.ws,
        "call-setup-fail-2",
      );
      session.handleMessage(makeStartMessage());
      await session.whenSetupSettled();

      expect(getCallSession("call-setup-fail-2")).toMatchObject({
        status: "failed",
      });
      expect(mockWs.closed).toBe(true);
      expect(completions).toContainEqual([
        "call-setup-fail-2",
        "conv-setup-fail-2",
      ]);
      expect(
        getMessages("conv-setup-fail-2").some((m) =>
          JSON.stringify(m.content).includes("call setup failed"),
        ),
      ).toBe(false);
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// Setup-flow integration scenarios
// ---------------------------------------------------------------------------
// Drive every interactive routeSetup outcome end to end through the real
// CallSetupFlow (and, for name capture, the real GuardianWaitController)
// over a fake WebSocket. These use real timers with small mocked timing
// constants so terminal hangups and guardian-wait polling actually fire.

describe("setup flows over the media-stream transport", () => {
  beforeEach(() => {
    jest.useRealTimers();
  });

  const FROM = "+14155550100";
  const TO = "+15550001111";

  const sleep = (ms = 15) => Bun.sleep(ms);

  function setupCall(opts: {
    callId: string;
    outcome: SetupOutcome;
    resolved?: Partial<(typeof mockRouteSetupResult)["resolved"]>;
    session?: Record<string, unknown>;
  }) {
    mockRouteSetupResult = {
      outcome: opts.outcome,
      resolved: {
        assistantId: "self",
        isInbound: true,
        otherPartyNumber: FROM,
        actorTrust: { trustClass: "unknown", memberRecord: null },
        ...opts.resolved,
      },
    };
    seedSession(opts.callId, {
      id: opts.callId,
      conversationId: `conv-${opts.callId}`,
      status: "initiated",
      task: null,
      startedAt: null,
      fromNumber: FROM,
      toNumber: TO,
      ...opts.session,
    });
    const mockWs = createMockWs();
    const session = new MediaStreamCallSession(mockWs.ws, opts.callId);
    session.handleMessage(makeStartMessage());
    return { session, mockWs };
  }

  /**
   * Deliver a final caller transcript, mirroring the STT session's
   * onTranscriptFinal callback wiring (driving real audio through the
   * batch transcriber is out of scope for these tests).
   */
  function deliverTranscript(
    session: MediaStreamCallSession,
    text: string,
  ): void {
    const callback = getObjectProperty(session, "handleTranscriptFinal");
    if (typeof callback !== "function") {
      throw new Error("Expected the transcript callback");
    }
    callback.call(session, text, 500);
  }

  /**
   * Deliver an interim caller transcript, mirroring the STT session's
   * onTranscriptPartial callback wiring.
   */
  function deliverPartial(session: MediaStreamCallSession, text: string): void {
    const callback = getObjectProperty(session, "handleTranscriptPartial");
    if (typeof callback !== "function") {
      throw new Error("Expected the transcript callback");
    }
    callback.call(session, text);
  }

  function enterDigits(session: MediaStreamCallSession, digits: string): void {
    for (const digit of digits) {
      session.handleMessage(makeDtmfMessage(digit));
    }
  }

  function callerSpokeEvents(callId: string) {
    return events().filter(
      (e) => e.callSessionId === callId && e.eventType === "caller_spoke",
    );
  }

  describe("inbound verification", () => {
    test("success routes DTMF to the flow, then proceeds to the initial greeting", async () => {
      const { session } = setupCall({
        callId: "call-verif-ok",
        outcome: {
          action: "verification",
          assistantId: "self",
          fromNumber: FROM,
        },
      });
      await session.whenSetupSettled();

      // The flow prompts for the code; no controller exists during setup.
      await waitFor(() =>
        spoken.some((text) => text.includes("six-digit verification code")),
      );
      expect(spoken).toContainEqual(
        expect.stringContaining("six-digit verification code"),
      );
      expect(session.getSetupFlow()?.getState()).toBe("collecting_code");
      expect(session.getController()).toBeNull();
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);

      enterDigits(session, "123456");
      await waitFor(() => !!session.getController(), { timeoutMs: 3000 });

      expect(gateway.lastCall(verify)?.params).toMatchObject({
        channel: "phone",
        secret: "123456",
      });
      // The server records per-digit caller_spoke events for the flow.
      expect(callerSpokeEvents("call-verif-ok")).toHaveLength(6);

      // Flow completed: controller created + initial greeting fired.
      expect(getCallController("call-verif-ok")).toBeDefined();
      expect(controllerOptions[0]).toMatchObject({
        assistantId: "self",
      });
      expect(mockStartInitialGreeting).toHaveBeenCalled();
      expect(session.getSetupFlow()).toBeNull();
      expect(session.getController()).not.toBeNull();
      expect(completions).toHaveLength(0);

      // Post-setup transcripts route to the controller.
      deliverTranscript(session, "hello there");
      await sleep(5);
      expect(mockHandleCallerUtterance).toHaveBeenCalledWith("hello there");

      // Interim transcripts reach the controller too, without recording a
      // caller_spoke event: they are not the caller's committed words.
      const spokenBefore = callerSpokeEvents("call-verif-ok").length;
      deliverPartial(session, "and one more");
      expect(mockHandleCallerPartial).toHaveBeenCalledWith("and one more");
      expect(callerSpokeEvents("call-verif-ok")).toHaveLength(spokenBefore);

      session.destroy();
    });

    test("interim transcripts during a setup flow are dropped", async () => {
      const { session } = setupCall({
        callId: "call-verif-partial",
        outcome: {
          action: "verification",
          assistantId: "self",
          fromNumber: FROM,
        },
      });
      await session.whenSetupSettled();

      // The flow owns caller speech and commits on finals only.
      expect(session.getSetupFlow()?.getState()).toBe("collecting_code");
      deliverPartial(session, "one two three");

      expect(mockHandleCallerPartial).not.toHaveBeenCalled();

      session.destroy();
    });

    test("failure fails the session, finalizes exactly once, and hangs up", async () => {
      gateway.on(verify, { success: false });
      const { session, mockWs } = setupCall({
        callId: "call-verif-fail",
        outcome: {
          action: "verification",
          assistantId: "self",
          fromNumber: FROM,
        },
      });
      await session.whenSetupSettled();

      for (let i = 0; i < 3; i++) {
        enterDigits(session, "000000");
        if (i < 2) {
          await waitFor(
            () =>
              spoken.filter((text) => text.includes("Please try again"))
                .length ===
              i + 1,
            { timeoutMs: 3000 },
          );
        }
      }

      await waitFor(() => spoken.includes("Verification failed. Goodbye."));
      expect(spoken).toContainEqual("Verification failed. Goodbye.");
      expect(getCallSession("call-verif-fail")).toMatchObject({
        status: "failed",
      });
      expect(completions).toHaveLength(1);
      expect(completions).toContainEqual([
        "call-verif-fail",
        "conv-call-verif-fail",
      ]);
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);

      // The flow schedules its own delayed endSession.
      await sleep(30);
      expect(mockWs.closed).toBe(true);

      // Transport close after flow-side finalization must not double-finalize.
      session.handleTransportClosed(1000, "session-ended");
      expect(completions).toHaveLength(1);

      session.destroy();
    });
  });

  describe("outbound verification", () => {
    test("success posts the pointer and fires the post-verification greeting", async () => {
      const { session } = setupCall({
        callId: "call-outverif",
        outcome: {
          action: "outbound_verification",
          assistantId: "self",
          sessionId: "verif-sess-1",
          toNumber: TO,
        },
        resolved: {
          isInbound: false,
          otherPartyNumber: TO,
          actorTrust: { trustClass: "guardian", memberRecord: null },
        },
        session: { initiatedFromConversationId: "conv-origin-1" },
      });
      await session.whenSetupSettled();
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);

      enterDigits(session, "654321");
      await waitFor(
        () => mockStartPostVerificationGreeting.mock.calls.length > 0,
      );
      expect(gateway.lastCall(verify)?.params).toMatchObject({
        channel: "phone",
        secret: "654321",
      });
      expect(posted("conv-origin-1")).toContain(TO);
      expect(posted("conv-origin-1")).toContain("succeeded");
      expect(mockStartPostVerificationGreeting).toHaveBeenCalled();
      expect(mockStartInitialGreeting).not.toHaveBeenCalled();
      expect(getCallController("call-outverif")).toBeDefined();

      session.destroy();
    });
  });

  describe("callee verification", () => {
    test("posts the code to the origin conversation, retries a wrong code, greets on a match", async () => {
      const { session } = setupCall({
        callId: "call-callee",
        outcome: {
          action: "callee_verification",
          verificationConfig: { maxAttempts: 3, codeLength: 4 },
        },
        resolved: {
          isInbound: false,
          otherPartyNumber: TO,
          actorTrust: { trustClass: "guardian", memberRecord: null },
        },
        session: { initiatedFromConversationId: "conv-origin-2" },
      });
      await session.whenSetupSettled();

      // The generated code is posted to the initiating conversation.
      expect(getMessages("conv-origin-2")).toHaveLength(1);
      const postedContent = posted("conv-origin-2");
      const code = /: (\d{4})/.exec(postedContent)?.[1];
      expect(code).toBeDefined();

      // A wrong code re-prompts without ending the call.
      const wrongCode = code === "0000" ? "1111" : "0000";
      enterDigits(session, wrongCode);
      await sleep();
      await waitFor(() =>
        spoken.includes("That code was incorrect. Please try again."),
      );
      expect(spoken).toContainEqual(
        "That code was incorrect. Please try again.",
      );
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);

      // The right code proceeds to the initial greeting.
      enterDigits(session, code!);
      await sleep();
      expect(getCallController("call-callee")).toBeDefined();
      expect(mockStartInitialGreeting).toHaveBeenCalled();
      expect(completions).toHaveLength(0);

      session.destroy();
    });
  });

  describe("invite redemption", () => {
    test("success speaks the handoff, marks the opening ack, and replays deferred transcripts", async () => {
      const { session } = setupCall({
        callId: "call-invite",
        outcome: {
          action: "invite_redemption",
          assistantId: "self",
          fromNumber: FROM,
          inviteeName: "Casey Example",
        },
      });
      await session.whenSetupSettled();

      await waitFor(() =>
        spoken.some((text) => text.includes("Welcome Casey.")),
      );
      expect(spoken).toContainEqual(expect.stringContaining("Welcome Casey."));

      // Hold mid-setup trust re-resolution open so a transcript arrives
      // during the deferral window.
      let releaseVerdict!: () => void;
      mockVerdictGate = new Promise<void>((resolve) => {
        releaseVerdict = resolve;
      });

      enterDigits(session, "111222");
      const trustReads = gateway.callCount("resolve_inbound_trust");
      await waitFor(
        () => gateway.callCount("resolve_inbound_trust") > trustReads,
      );
      expect(gateway.lastCall("redeem_voice_invite")?.params).toMatchObject({
        code: "111222",
      });

      // Caller speaks while the trust upgrade is in flight — deferred, but
      // the transcript notifier still fires for UI subscribers.
      deliverTranscript(session, "hi can you help me book a flight");
      expect(transcripts).toContainEqual([
        "conv-call-invite",
        "call-invite",
        "caller",
        "hi can you help me book a flight",
      ]);
      expect(mockHandleCallerUtterance).not.toHaveBeenCalled();

      releaseVerdict();
      await waitFor(() => mockHandleCallerUtterance.mock.calls.length > 0, {
        timeoutMs: 3000,
      });
      expect(spoken).toContainEqual(
        expect.stringContaining("verified that you are Casey"),
      );
      expect(mockMarkNextCallerTurnAsOpeningAck).toHaveBeenCalled();
      expect(mockStartInitialGreeting).not.toHaveBeenCalled();
      expect(getCallController("call-invite")).toBeDefined();
      // The deferred transcript replays into the controller after the opener.
      expect(mockHandleCallerUtterance).toHaveBeenCalledWith(
        "hi can you help me book a flight",
      );

      session.destroy();
    });

    test("failure speaks the failure copy and finalizes exactly once", async () => {
      gateway.on("redeem_voice_invite", { ok: false });
      const { session, mockWs } = setupCall({
        callId: "call-invite-fail",
        outcome: {
          action: "invite_redemption",
          assistantId: "self",
          fromNumber: FROM,
          inviteeName: null,
        },
      });
      await session.whenSetupSettled();

      enterDigits(session, "999999");
      await sleep();

      await waitFor(() =>
        spoken.some((text) => text.includes("incorrect or has since expired")),
      );
      expect(spoken).toContainEqual(
        expect.stringContaining("incorrect or has since expired"),
      );
      expect(getCallSession("call-invite-fail")).toMatchObject({
        status: "failed",
      });
      expect(completions).toHaveLength(1);
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);

      await sleep(30);
      expect(mockWs.closed).toBe(true);
      session.handleTransportClosed(1000, "session-ended");
      expect(completions).toHaveLength(1);

      session.destroy();
    });
  });

  describe("name capture and guardian wait", () => {
    function nameCaptureOutcome(): SetupOutcome {
      return {
        action: "name_capture",
        assistantId: "self",
        fromNumber: FROM,
      };
    }

    test("waits for the guardian with NO controller, then approval hands off", async () => {
      const { session } = setupCall({
        callId: "call-name-ok",
        outcome: nameCaptureOutcome(),
      });
      await session.whenSetupSettled();

      await waitFor(() =>
        spoken.some((text) => text.includes("Can I get your name?")),
      );
      expect(spoken).toContainEqual(
        expect.stringContaining("Can I get your name?"),
      );
      expect(session.getSetupFlow()?.getState()).toBe("capturing_name");

      deliverTranscript(session, "Casey Example");
      await waitFor(
        () =>
          session.getSetupFlow()?.getState() === "awaiting_guardian_decision" &&
          guardianRequests.requests.size > 0,
        { timeoutMs: 3000 },
      );

      expect(
        [...guardianRequests.requests.values()][0]?.questionText,
      ).toContain("Casey Example");
      // The transcript notifier fires for caller turns during setup.
      expect(transcripts).toContainEqual([
        "conv-call-name-ok",
        "call-name-ok",
        "caller",
        "Casey Example",
      ]);
      expect(getCallSession("call-name-ok")).toMatchObject({
        status: "waiting_on_user",
      });
      // No controller exists during the wait — no silence nudges can fire.
      expect(session.getSetupFlow()?.getState()).toBe(
        "awaiting_guardian_decision",
      );
      expect(session.getController()).toBeNull();
      expect(controllerOptions).toHaveLength(0);
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);

      // The guardian approves; the wait poll picks it up.
      decideAccessRequest("approved");
      await sleep(90);

      await waitFor(() =>
        spoken.includes(
          "Great! Alex said I can speak with you. How can I help?",
        ),
      );
      expect(spoken).toContainEqual(
        "Great! Alex said I can speak with you. How can I help?",
      );
      expect(mockMarkNextCallerTurnAsOpeningAck).toHaveBeenCalled();
      expect(getCallController("call-name-ok")).toBeDefined();
      expect(session.getSetupFlow()).toBeNull();
      expect(completions).toHaveLength(0);

      session.destroy();
    });

    test("guardian denial speaks the goodbye copy and finalizes exactly once", async () => {
      const { session, mockWs } = setupCall({
        callId: "call-name-deny",
        outcome: nameCaptureOutcome(),
      });
      await session.whenSetupSettled();

      deliverTranscript(session, "Casey Example");
      await waitFor(
        () =>
          session.getSetupFlow()?.getState() === "awaiting_guardian_decision" &&
          guardianRequests.requests.size > 0,
        { timeoutMs: 3000 },
      );

      decideAccessRequest("denied");
      await sleep(90);

      await waitFor(() =>
        spoken.includes(
          "Sorry, Alex says I'm not allowed to speak with you. Goodbye.",
        ),
      );
      expect(spoken).toContainEqual(
        "Sorry, Alex says I'm not allowed to speak with you. Goodbye.",
      );
      expect(getCallSession("call-name-deny")).toMatchObject({
        status: "failed",
      });
      expect(completions).toHaveLength(1);
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);

      await sleep(30);
      expect(mockWs.closed).toBe(true);
      session.handleTransportClosed(1000, "session-ended");
      expect(completions).toHaveLength(1);

      session.destroy();
    });

    test("guardian-wait timeout speaks the timeout copy and finalizes exactly once", async () => {
      const { session } = setupCall({
        callId: "call-name-timeout",
        outcome: nameCaptureOutcome(),
      });
      await session.whenSetupSettled();

      deliverTranscript(session, "Casey Example");
      await waitFor(
        () =>
          session.getSetupFlow()?.getState() === "awaiting_guardian_decision" &&
          guardianRequests.requests.size > 0,
        { timeoutMs: 3000 },
      );

      await sleep(1100);

      expect(
        recordedSignals().some(
          (event) =>
            event.sourceEventName === "ingress.access_request.callback_handoff",
        ),
      ).toBe(false);
      await waitFor(() =>
        spoken.some((text) =>
          text.includes("Sorry, I can't get ahold of Alex right now."),
        ),
      );
      expect(spoken).toContainEqual(
        expect.stringContaining("Sorry, I can't get ahold of Alex right now."),
      );
      expect(getCallSession("call-name-timeout")).toMatchObject({
        status: "failed",
      });
      expect(completions).toHaveLength(1);
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);

      session.destroy();
    });

    test("disconnect mid-wait disposes the flow, skips the callback without consent, and finalizes once", async () => {
      const { session } = setupCall({
        callId: "call-name-drop",
        outcome: nameCaptureOutcome(),
      });
      await session.whenSetupSettled();

      deliverTranscript(session, "Casey Example");
      await waitFor(
        () =>
          session.getSetupFlow()?.getState() === "awaiting_guardian_decision" &&
          guardianRequests.requests.size > 0,
        { timeoutMs: 3000 },
      );
      expect(session.getSetupFlow()?.getState()).toBe(
        "awaiting_guardian_decision",
      );

      session.handleTransportClosed(1006, "network dropped");

      expect(
        recordedSignals().some(
          (event) =>
            event.sourceEventName === "ingress.access_request.callback_handoff",
        ),
      ).toBe(false);
      expect(getCallSession("call-name-drop")).toMatchObject({
        status: "failed",
      });
      expect(completions).toHaveLength(1);
      expect(session.getSetupFlow()).toBeNull();

      // A late approval must not resurrect the torn-down call.
      decideAccessRequest("approved");
      await sleep(90);
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);
      expect(completions).toHaveLength(1);

      session.destroy();
    });
  });

  describe("unverified caller", () => {
    test("hears the verification guidance and the call ends without a controller", async () => {
      const { session, mockWs } = setupCall({
        callId: "call-unverified",
        outcome: {
          action: "unverified_caller",
          assistantId: "self",
          fromNumber: FROM,
          displayName: "Sam Example",
          isGuardian: false,
        },
      });
      await session.whenSetupSettled();

      await waitFor(() =>
        spoken.some((text) =>
          text.includes("registered as Sam Example's phone"),
        ),
      );
      expect(spoken).toContainEqual(
        expect.stringContaining("registered as Sam Example's phone"),
      );
      expect(
        events().some(
          (e) =>
            e.callSessionId === "call-unverified" &&
            e.eventType === "inbound_acl_unverified_caller",
        ),
      ).toBe(true);
      expect(getCallSession("call-unverified")).toMatchObject({
        status: "failed",
      });
      expect(completions).toHaveLength(1);
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);

      await sleep(30);
      expect(mockWs.closed).toBe(true);

      session.destroy();
    });
  });

  describe("hangup during terminal setup speech", () => {
    /** Gate synthesis on a manually released promise. */
    function gateNextSpeech(): () => void {
      let release!: () => void;
      speechGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => release();
    }

    test("hangup during the deny goodbye finalizes exactly once and revokes grants", async () => {
      const releaseSpeech = gateNextSpeech();
      const { session } = setupCall({
        callId: "call-deny-hangup",
        outcome: {
          action: "deny",
          message: "Not authorized.",
          logReason: "ACL deny",
        },
      });
      const callGrant = seedGrant({ callSessionId: "call-deny-hangup" });
      const conversationGrant = seedGrant({
        conversationId: "conv-call-deny-hangup",
      });
      await waitFor(() => spoken.includes("Not authorized."), {
        timeoutMs: 3000,
      });

      // The deny path sets terminal status before its goodbye finishes.
      expect(getCallSession("call-deny-hangup")).toMatchObject({
        status: "failed",
      });
      expect(completions).toHaveLength(0);

      // Caller hangs up while the goodbye is still speaking.
      session.handleTransportClosed(1006, "caller hung up");

      expect(completions).toHaveLength(1);
      expect(completions).toContainEqual([
        "call-deny-hangup",
        "conv-call-deny-hangup",
      ]);
      expect(callGrant()).toBe("revoked");
      expect(conversationGrant()).toBe("revoked");
      expect(session.getSetupFlow()).toBeNull();
      // The speech promise settling later must not double-finalize.
      releaseSpeech();
      await session.whenSetupSettled();
      await sleep();
      expect(completions).toHaveLength(1);
      expect(getCallController("call-deny-hangup")).toBeFalsy();

      session.destroy();
    });

    test("hangup during the guardian-denial goodbye finalizes exactly once and revokes grants", async () => {
      const { session } = setupCall({
        callId: "call-guard-deny-hangup",
        outcome: {
          action: "name_capture",
          assistantId: "self",
          fromNumber: FROM,
        },
      });
      await session.whenSetupSettled();

      const callGrant = seedGrant({ callSessionId: "call-guard-deny-hangup" });

      deliverTranscript(session, "Casey Example");
      await waitFor(
        () =>
          session.getSetupFlow()?.getState() === "awaiting_guardian_decision" &&
          guardianRequests.requests.size > 0,
        { timeoutMs: 3000 },
      );

      const releaseSpeech = gateNextSpeech();
      decideAccessRequest("denied");
      await sleep(90);

      expect(getCallSession("call-guard-deny-hangup")).toMatchObject({
        status: "failed",
      });
      expect(completions).toHaveLength(0);

      // Caller hangs up while the denial goodbye is still speaking.
      session.handleTransportClosed(1006, "caller hung up");

      expect(completions).toHaveLength(1);
      expect(completions).toContainEqual([
        "call-guard-deny-hangup",
        "conv-call-guard-deny-hangup",
      ]);
      expect(callGrant()).toBe("revoked");
      expect(session.getSetupFlow()).toBeNull();

      releaseSpeech();
      await sleep();
      expect(completions).toHaveLength(1);
      expect(
        [...seededSessions.keys()].some((id) => getCallController(id)),
      ).toBe(false);

      session.destroy();
    });

    test("deny completion without a hangup finalizes exactly once; a later close does not re-finalize", async () => {
      const { session, mockWs } = setupCall({
        callId: "call-deny-normal",
        outcome: {
          action: "deny",
          message: "Not authorized.",
          logReason: "ACL deny",
        },
      });
      await session.whenSetupSettled();

      expect(completions).toHaveLength(1);
      expect(completions).toContainEqual([
        "call-deny-normal",
        "conv-call-deny-normal",
      ]);

      // The flow schedules its own delayed endSession.
      await sleep(30);
      expect(mockWs.closed).toBe(true);

      session.handleTransportClosed(1000, "session-ended");
      expect(completions).toHaveLength(1);

      session.destroy();
    });
  });
});
