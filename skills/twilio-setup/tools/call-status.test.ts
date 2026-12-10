import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { run as runCallStatus } from "./call-status.js";
import {
  installDaemonStub,
  recorded,
  responses,
  uninstallDaemonStub,
} from "./stub-daemon.js";

beforeEach(installDaemonStub);

afterEach(uninstallDaemonStub);

describe("call_status sandbox tool", () => {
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
