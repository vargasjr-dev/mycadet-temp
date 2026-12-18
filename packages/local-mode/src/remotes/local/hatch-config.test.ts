import { describe, expect, test } from "bun:test";

import { applyHatchConfig, buildHatchConfigValues } from "./hatch-config";

describe("hatch-config", () => {
  test("buildHatchConfigValues seeds the picked provider and the client's timezone", () => {
    expect(buildHatchConfigValues("anthropic")).toEqual({
      "llm.default.provider": "anthropic",
      "ui.detectedTimezone": Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  });

  test("buildHatchConfigValues skips internal hatches without provider setup", () => {
    expect(buildHatchConfigValues(undefined)).toEqual({});
    expect(buildHatchConfigValues(null)).toEqual({});
  });

  test("hatch creates the personal connection before selecting its provider", async () => {
    const calls: { url: string; body: unknown; auth?: string }[] = [];
    const response = new Response(JSON.stringify({ ok: true }), {
      status: 200,
    });
    await applyHatchConfig({
      gatewayUrl: "http://localhost:4444/",
      bearerToken: "test-token",
      configValues: {
        "llm.default.model": "claude-opus-4-7",
        "llm.default.provider": "anthropic",
      },
      fetchImpl: async (url, init) => {
        calls.push({
          url: String(url),
          body: JSON.parse(String(init?.body)),
          auth: new Headers(init?.headers).get("Authorization") ?? undefined,
        });
        return response;
      },
    });

    expect(calls.map((c) => c.url)).toEqual([
      "http://localhost:4444/v1/inference/provider-connections",
      "http://localhost:4444/v1/config/set",
      "http://localhost:4444/v1/config/set",
    ]);
    expect(calls.map((c) => c.body)).toEqual([
      {
        provider: "anthropic",
        name: "anthropic-personal",
        label: "Anthropic (Personal)",
        credential: "credential/anthropic/api_key",
      },
      { path: "llm.default.model", value: "claude-opus-4-7" },
      { path: "llm.default.provider", value: "anthropic" },
    ]);
    for (const call of calls) {
      expect(call.auth).toBe("Bearer test-token");
    }
  });

  test.each(["cadet", "chatgpt", "ollama", "openai-compatible"])(
    "does not create a personal connection for %s",
    async (provider) => {
      const urls: string[] = [];
      await applyHatchConfig({
        gatewayUrl: "http://localhost:4444",
        bearerToken: "test-token",
        configValues: { "llm.default.provider": provider },
        fetchImpl: async (url) => {
          urls.push(String(url));
          return new Response("{}");
        },
      });
      expect(urls).toEqual(["http://localhost:4444/v1/config/set"]);
    },
  );

  test("a hatch retry keeps the existing personal connection", async () => {
    const warnings: string[] = [];
    const methods: string[] = [];
    await applyHatchConfig({
      gatewayUrl: "http://localhost:4444",
      bearerToken: "test-token",
      configValues: { "llm.default.provider": "openai" },
      fetchImpl: async (url, init) => {
        methods.push(String(init?.method));
        return new Response("{}", {
          status: String(url).endsWith("provider-connections") ? 409 : 200,
        });
      },
      log: (message) => warnings.push(message),
    });
    expect(methods).toEqual(["POST", "POST"]);
    expect(warnings).toEqual([]);
  });

  test("applyHatchConfig is a no-op without values", async () => {
    let fetched = false;
    await applyHatchConfig({
      gatewayUrl: "http://localhost:4444",
      bearerToken: "test-token",
      configValues: {},
      fetchImpl: async (..._args: unknown[]) => {
        fetched = true;
        return new Response("{}", { status: 200 });
      },
    });
    expect(fetched).toBe(false);
  });

  test("applyHatchConfig skips with a warning when no token was leased", async () => {
    const warnings: string[] = [];
    let fetched = false;
    await applyHatchConfig({
      gatewayUrl: "http://localhost:4444",
      configValues: { "llm.default.provider": "anthropic" },
      fetchImpl: async (..._args: unknown[]) => {
        fetched = true;
        return new Response("{}", { status: 200 });
      },
      log: (m) => warnings.push(m),
    });
    expect(fetched).toBe(false);
    expect(warnings.join("\n")).toContain("assistant config set");
  });

  test("applyHatchConfig keeps applying the remaining keys when one fails", async () => {
    const paths: string[] = [];
    const warnings: string[] = [];
    await applyHatchConfig({
      gatewayUrl: "http://localhost:4444",
      bearerToken: "test-token",
      configValues: {
        "llm.default.model": "gpt-5.4",
        "llm.default.provider": "openai",
      },
      fetchImpl: async (...args: Parameters<typeof fetch>) => {
        if (String(args[0]).endsWith("provider-connections"))
          return new Response("failure", { status: 500 });
        const body = JSON.parse(String(args[1]?.body)) as { path: string };
        paths.push(body.path);
        if (body.path === "llm.default.model") {
          return new Response("boom", { status: 500 });
        }
        return new Response("{}", { status: 200 });
      },
      log: (m) => warnings.push(m),
    });

    // Both keys attempted; the failure warns and names a re-apply path.
    expect(paths).toEqual(["llm.default.model", "llm.default.provider"]);
    expect(warnings.join("\n")).toContain("openai-personal");
    expect(warnings.join("\n")).toContain("llm.default.model");
    expect(warnings.join("\n")).toContain("assistant config set");
  });
});
