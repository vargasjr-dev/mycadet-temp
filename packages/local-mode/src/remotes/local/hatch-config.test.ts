import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { applyHatchConfig } from "./hatch-config";

describe("hatch-config", () => {
  const calls: {
    path: string;
    body: unknown;
    auth: string | null;
    method: string;
  }[] = [];
  const warnings: string[] = [];
  let status = 200;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      calls.push({
        path,
        body: await req.json(),
        auth: req.headers.get("Authorization"),
        method: req.method,
      });
      return new Response("{}", { status: calls.length === 1 ? status : 200 });
    },
  });
  beforeEach(() => {
    calls.length = 0;
    warnings.length = 0;
    status = 200;
  });
  afterAll(() => {
    server.stop(true);
  });
  function hatch(
    provider: string | null | undefined,
    bearerToken = "test-token",
  ) {
    return applyHatchConfig({
      gatewayUrl: server.url.href,
      bearerToken,
      provider,
      log: (message) => warnings.push(message),
    });
  }
  test("creates the personal connection before selecting its provider and timezone", async () => {
    await hatch("anthropic");
    expect(calls.map((c) => c.path)).toEqual([
      "/v1/inference/provider-connections",
      "/v1/config/set",
      "/v1/config/set",
    ]);
    expect(calls.map((c) => c.body)).toEqual([
      {
        provider: "anthropic",
        name: "anthropic-personal",
        label: "Anthropic (Personal)",
        credential: "credential/anthropic/api_key",
      },
      { path: "llm.default.provider", value: "anthropic" },
      {
        path: "ui.detectedTimezone",
        value: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    ]);
    for (const call of calls) {
      expect(call.auth).toBe("Bearer test-token");
      expect(call.method).toBe("POST");
    }
  });
  test.each(["cadet", "chatgpt", "ollama", "openai-compatible"])(
    "skips personal connection creation for %s",
    async (provider) => {
      await hatch(provider);
      expect(calls.map((c) => c.path)).toEqual([
        "/v1/config/set",
        "/v1/config/set",
      ]);
    },
  );
  test("retries preserve the existing personal connection", async () => {
    status = 409;
    await hatch("openai");
    expect(calls.map((c) => c.method)).toEqual(["POST", "POST", "POST"]);
    expect(warnings).toEqual([]);
  });
  test("internal hatches skip provider setup", async () => {
    await hatch(undefined);
    await hatch(null);
    expect(calls).toEqual([]);
    expect(warnings).toEqual([]);
  });
  test("no token skips setup with a warning", async () => {
    await hatch("anthropic", "");
    expect(calls).toEqual([]);
    expect(warnings.join(" ")).toContain("assistant config set");
  });
  test("connection failure still applies both settings", async () => {
    status = 500;
    await hatch("openai");
    expect(calls).toHaveLength(3);
    expect(warnings.join(" ")).toContain("openai-personal");
  });
  test("provider failure still applies the timezone", async () => {
    status = 500;
    await hatch("cadet");
    expect(calls[1]?.body).toMatchObject({ path: "ui.detectedTimezone" });
    expect(warnings.join(" ")).toContain("llm.default.provider");
  });
});
