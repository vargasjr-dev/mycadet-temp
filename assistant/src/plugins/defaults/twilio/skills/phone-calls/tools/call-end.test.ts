import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { run as runCallEnd } from "./call-end.js";
import {
  installDaemonStub,
  recorded,
  responses,
  uninstallDaemonStub,
} from "./stub-daemon.js";

beforeEach(installDaemonStub);

afterEach(uninstallDaemonStub);

describe("call_end sandbox tool", () => {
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
