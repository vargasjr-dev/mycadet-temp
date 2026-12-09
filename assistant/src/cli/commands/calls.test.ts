/**
 * Tests for `assistant calls start`, `status`, and `cancel` — thin dials over
 * the calls_* routes, so the mock pins the wire shapes the daemon serves.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { mockIpc } from "../../__tests__/requests-mock.js";
import { runCliCommand } from "./__tests__/cli-test-harness.js";

const ipc = await mockIpc("cli");

const { registerCallsCommand } = await import("./calls.js");

beforeEach(() => {
  ipc.on("calls_start", () => ({
    ok: true,
    result: {
      callSessionId: "call-1",
      callSid: "CA123",
      status: "initiated",
      toNumber: "+15551234567",
      fromNumber: "+15550000000",
      callerIdentityMode: "assistant_number",
    },
  }));
  ipc.on("calls_get", () => ({
    ok: true,
    result: {
      callSessionId: "call-1",
      conversationId: "conv-1",
      status: "in_progress",
      toNumber: "+15551234567",
      fromNumber: "+15550000000",
      provider: "twilio",
      providerCallSid: "CA123",
      task: "Confirm the reservation",
      startedAt: new Date(Date.now() - 30_000).toISOString(),
      endedAt: null,
      lastError: null,
      pendingQuestion: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  }));
  ipc.on("calls_cancel", () => ({
    ok: true,
    result: { callSessionId: "call-1", status: "cancelled" },
  }));
});

function parseJson(stdout: string): Record<string, unknown> {
  return jsonObjectSchema.parse(JSON.parse(stdout.trim()));
}

describe("assistant calls start", () => {
  test("dials calls_start with the task, context, and conversation", async () => {
    const result = await runCliCommand(registerCallsCommand, [
      "calls",
      "start",
      "+15551234567",
      "--task",
      "Confirm the reservation",
      "--context",
      "Table for four",
      "--conversation",
      "conv-1",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    const body = parseJson(result.stdout);
    expect(body.callSessionId).toBe("call-1");
    expect(body.status).toBe("initiated");

    const [call] = ipc.calls("calls_start");
    const params = z
      .object({
        body: z.looseObject({
          phoneNumber: z.string(),
          task: z.string(),
          context: z.string(),
          conversationId: z.string(),
        }),
      })
      .parse(call.params);
    expect(params.body.phoneNumber).toBe("+15551234567");
    expect(params.body.task).toBe("Confirm the reservation");
    expect(params.body.context).toBe("Table for four");
    expect(params.body.conversationId).toBe("conv-1");
  });

  test("omits context and caller identity when unset", async () => {
    await runCliCommand(registerCallsCommand, [
      "calls",
      "start",
      "+15551234567",
      "--task",
      "Check the order",
      "--conversation",
      "conv-1",
      "--json",
    ]);

    const [call] = ipc.calls("calls_start");
    const body = z.looseObject({}).parse(call.params?.body);
    expect("context" in body).toBe(false);
    expect("callerIdentityMode" in body).toBe(false);
  });

  test("forwards the caller identity mode when given", async () => {
    await runCliCommand(registerCallsCommand, [
      "calls",
      "start",
      "+15551234567",
      "--task",
      "Check the order",
      "--conversation",
      "conv-1",
      "--from",
      "user_number",
      "--json",
    ]);

    const [call] = ipc.calls("calls_start");
    const body = z
      .looseObject({ callerIdentityMode: z.string() })
      .parse(call.params?.body);
    expect(body.callerIdentityMode).toBe("user_number");
  });

  test("refuses to dial without a task", async () => {
    const result = await runCliCommand(registerCallsCommand, [
      "calls",
      "start",
      "+15551234567",
      "--conversation",
      "conv-1",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--task");
    expect(ipc.calls("calls_start")).toHaveLength(0);
  });

  test("refuses to dial without a conversation", async () => {
    const result = await runCliCommand(registerCallsCommand, [
      "calls",
      "start",
      "+15551234567",
      "--task",
      "Check the order",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--conversation");
    expect(ipc.calls("calls_start")).toHaveLength(0);
  });

  test("surfaces the daemon's refusal with a failing exit code", async () => {
    ipc.on("calls_start", {
      ok: false,
      error: "Calls feature is disabled via configuration.",
    });

    const result = await runCliCommand(registerCallsCommand, [
      "calls",
      "start",
      "+15551234567",
      "--task",
      "Check the order",
      "--conversation",
      "conv-1",
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("disabled");
  });
});

describe("assistant calls status", () => {
  test("prints the session fields", async () => {
    const result = await runCliCommand(registerCallsCommand, [
      "calls",
      "status",
      "call-1",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    const body = parseJson(result.stdout);
    expect(body.callSessionId).toBe("call-1");
    expect(body.status).toBe("in_progress");
    expect(body.task).toBe("Confirm the reservation");
  });

  test("renders a pending question when the caller is waiting", async () => {
    ipc.on("calls_get", () => ({
      ok: true,
      result: {
        callSessionId: "call-1",
        conversationId: "conv-1",
        status: "in_progress",
        toNumber: "+15551234567",
        fromNumber: "+15550000000",
        provider: "twilio",
        providerCallSid: "CA123",
        task: "Confirm the reservation",
        startedAt: new Date().toISOString(),
        endedAt: null,
        lastError: null,
        pendingQuestion: {
          id: "q-1",
          questionText: "Indoor or patio seating?",
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    }));

    const result = await runCliCommand(registerCallsCommand, [
      "calls",
      "status",
      "call-1",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Indoor or patio seating?");
    expect(result.stdout).toContain("q-1");
  });

  test("surfaces a failed lookup with a failing exit code", async () => {
    ipc.on("calls_get", { ok: false, error: "Call session not found" });

    const result = await runCliCommand(registerCallsCommand, [
      "calls",
      "status",
      "call-missing",
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("not found");
  });
});

describe("assistant calls cancel", () => {
  test("dials calls_cancel with the reason", async () => {
    const result = await runCliCommand(registerCallsCommand, [
      "calls",
      "cancel",
      "call-1",
      "--reason",
      "Wrong number",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    const body = parseJson(result.stdout);
    expect(body.callSessionId).toBe("call-1");
    expect(body.status).toBe("cancelled");

    const [call] = ipc.calls("calls_cancel");
    const params = z
      .object({ body: z.looseObject({ reason: z.string() }) })
      .parse(call.params);
    expect(params.body.reason).toBe("Wrong number");
  });

  test("sends an empty body without a reason", async () => {
    await runCliCommand(registerCallsCommand, [
      "calls",
      "cancel",
      "call-1",
      "--json",
    ]);

    const [call] = ipc.calls("calls_cancel");
    expect(call.params?.body).toEqual({});
  });
});
