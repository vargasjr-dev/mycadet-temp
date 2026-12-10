import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { run as runCallStart } from "./call-start.js";
import {
  installDaemonStub,
  recorded,
  responses,
  uninstallDaemonStub,
} from "./stub-daemon.js";

beforeEach(installDaemonStub);

afterEach(uninstallDaemonStub);

describe("call_start sandbox tool", () => {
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
    const result = await runCallStart({
      phone_number: "banana",
      task: "Check",
    });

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
