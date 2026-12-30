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
  const custom = {
    gatewayUrl: server.url.href,
    bearerToken: "test-token",
    provider: "openai-compatible",
    providerConfig: {
      baseUrl: "http://localhost:1234/v1",
      models: ["first", "second"],
    },
  };
  test("registers the endpoint and selects its first model without a key", async () => {
    await applyHatchConfig({ ...custom, precollectedApiKey: "" });
    const name = "openai-compatible-local";
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ["POST", "/v1/inference/provider-connections"],
      ["POST", "/v1/inference/profiles"],
      ["PUT", "/v1/inference/active-profile"],
      ["POST", "/v1/config/set"],
    ]);
    expect(calls[0]?.body).toEqual({
      name,
      provider: custom.provider,
      base_url: custom.providerConfig.baseUrl,
      models: [{ id: "first" }, { id: "second" }],
    });
    expect(calls[1]?.body).toEqual({
      name,
      connection: name,
      provider: custom.provider,
      model: "first",
    });
    expect(calls[2]?.body).toEqual({ name });
    expect(calls[3]?.body).toMatchObject({ path: "ui.detectedTimezone" });
  });
  test("stores an optional endpoint key in the connection's vault slot", async () => {
    await applyHatchConfig({ ...custom, precollectedApiKey: "test-only" });
    expect(calls[0]).toMatchObject({
      path: "/v1/secrets",
      auth: "Bearer test-token",
      body: {
        type: "credential",
        name: "openai-compatible-local:api_key",
        value: "test-only",
      },
    });
    expect(calls[1]?.body).toMatchObject({
      credential: "credential/openai-compatible-local/api_key",
    });
    expect(JSON.stringify(calls.slice(1))).not.toContain("test-only");
  });
  test("uses the selected Ollama model with the built-in endpoint", async () => {
    await applyHatchConfig({
      ...custom,
      provider: "ollama",
      providerConfig: { models: ["qwen3:4b"] },
    });
    expect(calls[0]?.body).toEqual({
      name: "ollama-local",
      provider: "ollama",
    });
    expect(calls[1]?.body).toMatchObject({
      model: "qwen3:4b",
      connection: "ollama-local",
    });
    expect(calls[2]?.body).toEqual({ name: "ollama-local" });
  });
  test("does not declare success or activate a profile if setup failed", async () => {
    status = 400;
    await expect(applyHatchConfig(custom)).rejects.toThrow("HTTP 400");
    expect(calls).toHaveLength(1);
  });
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
