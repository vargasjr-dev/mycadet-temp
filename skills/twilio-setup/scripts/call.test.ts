import { describe, expect, test } from "bun:test";

import {
  daemonFetch,
  isE164,
  normalizePhoneNumber,
  parseArgs,
} from "./call.js";

function jsonFetch(
  status: number,
  body: unknown,
  calls: { url: string; init: RequestInit }[] = [],
): typeof fetch {
  const impl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Response => {
    calls.push({
      url: String(input),
      init: init ?? { method: "GET" },
    });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return Object.assign(impl, { preconnect: () => {} });
}

describe("parseArgs", () => {
  test("parses --key value pairs and bare flags", () => {
    const args = parseArgs([
      "start",
      "--phone",
      "+14155551234",
      "--urgent",
      "--task",
      "call the pharmacy",
    ]);
    expect(args.phone).toBe("+14155551234");
    expect(args.urgent).toBe(true);
    expect(args.task).toBe("call the pharmacy");
  });

  test("treats a flag followed by another flag as boolean", () => {
    const args = parseArgs(["end", "--session-id", "--reason"]);
    expect(args["session-id"]).toBe(true);
    expect(args.reason).toBe(true);
  });
});

describe("normalizePhoneNumber", () => {
  test("keeps a valid E.164 number", () => {
    expect(normalizePhoneNumber("+14155551234")).toBe("+14155551234");
  });

  test("strips formatting from a US number and prepends +1", () => {
    expect(normalizePhoneNumber("(415) 555-1234")).toBe("+14155551234");
    expect(normalizePhoneNumber("415-555-1234")).toBe("+14155551234");
  });

  test("preserves an explicit country code", () => {
    expect(normalizePhoneNumber("+44 20 7946 0958")).toBe("+442079460958");
  });

  test("prepends + to digits that already carry a country code", () => {
    expect(normalizePhoneNumber("442079460958")).toBe("+442079460958");
  });
});

describe("isE164", () => {
  test("accepts a valid E.164 number and rejects malformed ones", () => {
    expect(isE164("+14155551234")).toBe(true);
    expect(isE164("4155551234")).toBe(false);
    expect(isE164("+1415")).toBe(false);
    expect(isE164("+01115551234")).toBe(false);
  });
});

describe("daemonFetch", () => {
  test("presents the daemon's service identity and posts JSON bodies", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = jsonFetch(201, { callSessionId: "cs_1" }, calls);

    const result = await daemonFetch(
      "POST",
      "calls/start",
      { phoneNumber: "+14155551234", task: "t", conversationId: "c1" },
      fetchImpl,
    );

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toMatch(/\/v1\/calls\/start$/);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["x-cadet-subject"]).toBe("svc:daemon:self");
    expect(headers["x-cadet-principal-type"]).toBe("svc_daemon");
    expect(headers["x-cadet-scope-profile"]).toBe("gateway_service_v1");
    expect(headers["content-type"]).toBe("application/json");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      phoneNumber: "+14155551234",
      task: "t",
      conversationId: "c1",
    });
  });

  test("omits the body and content-type for GET requests", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = jsonFetch(200, { status: "active" }, calls);

    const result = await daemonFetch("GET", "calls/cs_1", undefined, fetchImpl);

    expect(result.ok).toBe(true);
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.body).toBeUndefined();
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["content-type"]).toBeUndefined();
  });

  test("surfaces the server's error message from the error envelope", async () => {
    const fetchImpl = jsonFetch(403, {
      error: { code: "FORBIDDEN", message: "Calls feature is disabled" },
    });
    const result = await daemonFetch("POST", "calls/start", {}, fetchImpl);
    expect(result).toEqual({ ok: false, error: "Calls feature is disabled" });
  });

  test("falls back to the status code when the body carries no message", async () => {
    const fetchImpl = jsonFetch(500, { error: "weird" });
    const result = await daemonFetch("GET", "calls/cs_1", undefined, fetchImpl);
    expect(result).toEqual({ ok: false, error: "HTTP 500" });
  });

  test("reports an unreachable daemon without throwing", async () => {
    const fetchImpl = (() => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const result = await daemonFetch("GET", "calls/cs_1", undefined, fetchImpl);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("Could not reach the daemon");
    }
  });
});
