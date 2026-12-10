import { describe, expect, test } from "bun:test";
import { parseArgs, daemonFetch } from "./cli.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("parseArgs", () => {
  test("parses --key value pairs", () => {
    expect(parseArgs(["--platform", "gmail", "--limit", "5"])).toEqual({
      platform: "gmail",
      limit: "5",
    });
  });

  test("parses bare flags as true", () => {
    expect(parseArgs(["--yes"])).toEqual({ yes: true });
  });

  test("a flag followed by another flag is a bare flag", () => {
    expect(parseArgs(["--platform", "--yes"])).toEqual({
      platform: true,
      yes: true,
    });
  });

  test("ignores positional arguments", () => {
    expect(parseArgs(["send", "--text", "hello"])).toEqual({ text: "hello" });
  });
});

describe("daemonFetch", () => {
  test("presents the daemon's service identity headers", async () => {
    let capturedInit: RequestInit | undefined;
    const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
      capturedInit = init;
      return jsonResponse(200, { ok: true });
    }) as unknown as typeof fetch;

    await daemonFetch("POST", "messaging/read", { x: 1 }, fetchImpl);
    const headers = new Headers(capturedInit!.headers);
    expect(headers.get("x-cadet-subject")).toBe("svc:daemon:self");
    expect(headers.get("x-cadet-principal-type")).toBe("svc_daemon");
    expect(headers.get("x-cadet-scope-profile")).toBe("gateway_service_v1");
  });

  test("sends a JSON body and returns the parsed data", async () => {
    let capturedBody: string | undefined;
    const fetchImpl = (async (_request: Request, init?: RequestInit) => {
      capturedBody = init?.body as string;
      return jsonResponse(200, { messages: [] });
    }) as unknown as typeof fetch;

    const result = await daemonFetch(
      "POST",
      "messaging/read",
      { conversationId: "abc" },
      fetchImpl,
    );
    expect(result).toEqual({ ok: true, data: { messages: [] } });
    expect(JSON.parse(capturedBody!)).toEqual({ conversationId: "abc" });
  });

  test("omits content-type when there is no body", async () => {
    let capturedInit: RequestInit | undefined;
    const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
      capturedInit = init;
      return jsonResponse(200, { ok: true });
    }) as unknown as typeof fetch;

    await daemonFetch(
      "DELETE",
      "messaging/drafts/gmail/1",
      undefined,
      fetchImpl,
    );
    const headers = new Headers(capturedInit!.headers);
    expect(headers.get("content-type")).toBeNull();
  });

  test("surfaces the server's error message", async () => {
    const fetchImpl = (async () =>
      jsonResponse(400, {
        error: { message: "Gmail requires an OAuth connection" },
      })) as unknown as typeof fetch;

    const result = await daemonFetch("POST", "messaging/send", {}, fetchImpl);
    expect(result).toEqual({
      ok: false,
      error: "Gmail requires an OAuth connection",
    });
  });

  test("falls back to the HTTP status when the error body is opaque", async () => {
    const fetchImpl = (async () =>
      jsonResponse(502, { error: "bad gateway" })) as unknown as typeof fetch;

    const result = await daemonFetch("POST", "messaging/search", {}, fetchImpl);
    expect(result).toEqual({ ok: false, error: "HTTP 502" });
  });

  test("reports connection failures with the base URL", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const result = await daemonFetch(
      "POST",
      "messaging/auth-test",
      {},
      fetchImpl,
    );
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toContain(
      "Could not reach the daemon",
    );
  });
});
