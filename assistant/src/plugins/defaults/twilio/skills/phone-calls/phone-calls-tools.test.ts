/**
 * Tests for the twilio plugin's phone-calls skill tools — sandbox executors
 * that dial the daemon's calls routes over loopback with the daemon's
 * service identity. The tools are tested in-process with the network seam
 * (global fetch) stubbed; the wire shapes pinned here are the calls routes'
 * contracts.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { run as runCallStart } from "./tools/call-start.js";
import { run as runCallStatus } from "./tools/call-status.js";
import { run as runCallEnd } from "./tools/call-end.js";
import { normalizePhoneNumber } from "./tools/lib.js";

const originalFetch = globalThis.fetch;
const originalConversationId = process.env.__CONVERSATION_ID;

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

let recorded: RecordedRequest[] = [];
let responses: Array<{ status: number; body: unknown }> = [];

function stubFetch(): void {
  globalThis.fetch = (async (
    input: Request | string | URL,
    init?: RequestInit,
  ) => {
    const url = typeof input === "string" ? input : input.toString();
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(init?.headers ?? {})) {
      headers[key] = String(value);
    }
    let body: Record<string, unknown> | undefined;
    if (typeof init?.body === "string") {
      body = JSON.parse(init.body) as Record<string, unknown>;
    }
    recorded.push({ url, method: init?.method ?? "GET", headers, body });
    const next = responses.shift() ?? { status: 404, body: { error: { message: "no stub" } } };
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

beforeEach(() => {
  process.env.__CONVERSATION_ID = "conv-test-1";
  recorded = [];
  responses = [];
  stubFetch();
});

afterEach(() => {
  mock.restore();
  globalThis.fetch = originalFetch;
  if (originalConversationId === undefined) {
    delete process.env.__CONVERSATION_ID;
  } else {
    process.env.__CONVERSATION_ID = originalConversationId;
  }
});

describe("phone-calls sandbox tools", () => {
  describe("call_start", () => {
    test("dials calls/start with the service identity and normalized number", async () => {
      responses.push({
        status: 201,
        body: {
          callSessionId: "call-1",
          callSid: "CA123",
          status: "initiated",
          toNumber: "+14155551234",
          fromNumber: "+15550000000",
          callerIdentityMode: "assistant_number",
        },
      });

      const result = await runCallStart({
        phone_number: "(415) 555-1234",
        task: "Confirm the reservation",
        context: "Table for four",
        caller_identity_mode: "assistant_number",
      });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("call-1");
      expect(recorded).toHaveLength(1);
      const call = recorded[0];
      expect(call.url.endsWith("/v1/calls/start")).toBe(true);
      expect(call.headers["x-cadet-subject"]).toBe("svc:daemon:self");
      expect(call.headers["x-cadet-principal-type"]).toBe("svc_daemon");
      expect(call.headers["x-cadet-scope-profile"]).toBe("daemon_calls_v1");
      expect(call.body).toEqual({
        phoneNumber: "+14155551234",
        task: "Confirm the reservation",
        conversationId: "conv-test-1",
        context: "Table for four",
        callerIdentityMode: "assistant_number",
      });
    });

    test("prepends +1 to bare 10-digit numbers", async () => {
      responses.push({
        status: 201,
        body: {
          callSessionId: "call-1",
          callSid: "CA123",
          status: "initiated",
          toNumber: "+14155551234",
          fromNumber: "+15550000000",
          callerIdentityMode: "assistant_number",
        },
      });

      await runCallStart({ phone_number: "415 555 1234", task: "Check" });

      expect(recorded[0].body).toMatchObject({ phoneNumber: "+14155551234" });
    });

    test("refuses a number that cannot be normalized to E.164", async () => {
      const result = await runCallStart({ phone_number: "banana", task: "Check" });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("not a parseable phone number");
      expect(recorded).toHaveLength(0);
    });

    test("refuses a missing task without dialing", async () => {
      const result = await runCallStart({ phone_number: "+14155551234" });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("task is required");
      expect(recorded).toHaveLength(0);
    });

    test("refuses an unknown caller identity mode without dialing", async () => {
      const result = await runCallStart({
        phone_number: "+14155551234",
        task: "Check",
        caller_identity_mode: "spoofed",
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("caller_identity_mode");
      expect(recorded).toHaveLength(0);
    });

    test("surfaces the daemon's refusal verbatim", async () => {
      responses.push({
        status: 403,
        body: {
          error: {
            message:
              "Calls feature is disabled via configuration. Set calls.enabled to true to use this feature.",
          },
        },
      });

      const result = await runCallStart({
        phone_number: "+14155551234",
        task: "Check",
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("Calls feature is disabled");
    });
  });

  describe("call_status", () => {
    test("dials the session route and renders the fields", async () => {
      responses.push({
        status: 200,
        body: {
          callSessionId: "call-1",
          conversationId: "conv-test-1",
          status: "in_progress",
          toNumber: "+14155551234",
          fromNumber: "+15550000000",
          provider: "twilio",
          providerCallSid: "CA123",
          task: "Confirm the reservation",
          startedAt: new Date(Date.now() - 30_000).toISOString(),
          endedAt: null,
          lastError: null,
          pendingQuestion: { id: "q-1", questionText: "Indoor or patio?" },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      });

      const result = await runCallStatus({ call_session_id: "call-1" });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("in_progress");
      expect(result.content).toContain("Indoor or patio?");
      expect(result.content).toContain("q-1");
      expect(recorded[0].url.endsWith("/v1/calls/call-1")).toBe(true);
      expect(recorded[0].method).toBe("GET");
    });

    test("requires the session id the start tool returns", async () => {
      const result = await runCallStatus({});

      expect(result.isError).toBe(true);
      expect(result.content).toContain("call_session_id is required");
      expect(recorded).toHaveLength(0);
    });

    test("surfaces a failed lookup", async () => {
      responses.push({
        status: 404,
        body: { error: { message: "Call session not found" } },
      });

      const result = await runCallStatus({ call_session_id: "call-missing" });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("not found");
    });
  });

  describe("call_end", () => {
    test("dials cancel with the reason", async () => {
      responses.push({
        status: 200,
        body: { callSessionId: "call-1", status: "cancelled" },
      });

      const result = await runCallEnd({
        call_session_id: "call-1",
        end_reason: "Wrong number",
      });

      expect(result.isError).toBe(false);
      expect(result.content).toContain("cancelled");
      expect(recorded[0].url.endsWith("/v1/calls/call-1/cancel")).toBe(true);
      expect(recorded[0].body).toEqual({ reason: "Wrong number" });
    });

    test("sends an empty body without a reason", async () => {
      responses.push({
        status: 200,
        body: { callSessionId: "call-1", status: "cancelled" },
      });

      await runCallEnd({ call_session_id: "call-1" });

      expect(recorded[0].body).toEqual({});
    });
  });

  describe("normalizePhoneNumber", () => {
    test("passes E.164 through and strips formatting", () => {
      expect(normalizePhoneNumber("+14155551234")).toBe("+14155551234");
      expect(normalizePhoneNumber(" +1 (415) 555-1234 ")).toBe("+14155551234");
    });

    test("prepends +1 to bare 10-digit numbers only", () => {
      expect(normalizePhoneNumber("4155551234")).toBe("+14155551234");
      expect(normalizePhoneNumber("011441649550123")).toBe("+011441649550123");
    });
  });
});
