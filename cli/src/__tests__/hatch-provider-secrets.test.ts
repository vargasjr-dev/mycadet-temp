import { describe, expect, test } from "bun:test";

import {
  configureHatchProviderApiKey,
  formatProviderName,
  isSupportedLlmProvider,
  type ProviderSecretFetch,
} from "@mycadet/local-mode";
import { shouldPromptForHatchProvider } from "../lib/provider-secrets.js";
import { PROVIDER_PICK_ORDER } from "@mycadet/shared/providers/llm-catalog";

interface RecordedFetchCall {
  url: string;
  init?: RequestInit;
  body: unknown;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeFetch(responses: Response[]): {
  calls: RecordedFetchCall[];
  fetchImpl: ProviderSecretFetch;
} {
  const calls: RecordedFetchCall[] = [];
  const fetchImpl: ProviderSecretFetch = async (input, init) => {
    calls.push({
      url: String(input),
      init,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    });
    const response = responses.shift();
    if (!response) {
      throw new Error("Unexpected fetch call.");
    }
    return response;
  };

  return { calls, fetchImpl };
}

describe("hatch provider secrets", () => {
  test("configures default Anthropic credentials from the environment", async () => {
    const { calls, fetchImpl } = makeFetch([
      jsonResponse({ found: false }),
      jsonResponse({ success: true }),
    ]);
    const logs: string[] = [];

    await configureHatchProviderApiKey({
      gatewayUrl: "http://127.0.0.1:7830",
      provider: "anthropic",
      bearerToken: "guardian-token",
      env: { ANTHROPIC_API_KEY: "test-anthropic-key" },
      fetchImpl,
      log: (message) => logs.push(message),
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].body).toEqual({
      type: "api_key",
      name: "anthropic",
      reveal: false,
    });
    expect(calls[0].init?.headers).toMatchObject({
      Authorization: "Bearer guardian-token",
    });
    expect(calls[1].body).toEqual({
      type: "api_key",
      name: "anthropic",
      value: "test-anthropic-key",
    });
    // Successes are silent now — the final hatch summary is the receipt.
    expect(logs.join("\n")).toBe("");
    expect(logs.join("\n")).not.toContain("test-anthropic-key");
  });

  test("skips the prompt when credentials already exist", async () => {
    const { calls, fetchImpl } = makeFetch([jsonResponse({ found: true })]);
    const logs: string[] = [];
    let prompted = false;

    await configureHatchProviderApiKey({
      gatewayUrl: "http://127.0.0.1:7830",
      provider: "openai",
      bearerToken: "guardian-token",
      env: {},
      fetchImpl,
      prompt: async () => {
        prompted = true;
        return "unused";
      },
      log: (message) => logs.push(message),
    });

    expect(prompted).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({
      type: "api_key",
      name: "openai",
      reveal: false,
    });
    expect(logs.join("\n")).toBe("");
  });

  test("stores the environment credential for the picked provider", async () => {
    const { calls, fetchImpl } = makeFetch([
      jsonResponse({ found: false }),
      jsonResponse({ success: true }),
    ]);

    await configureHatchProviderApiKey({
      gatewayUrl: "http://127.0.0.1:7830",
      provider: "openai",
      bearerToken: "guardian-token",
      env: { OPENAI_API_KEY: "test-openai-key" },
      fetchImpl,
      log: () => {},
    });

    expect(calls[0].body).toEqual({
      type: "api_key",
      name: "openai",
      reveal: false,
    });
    expect(calls[1].body).toEqual({
      type: "api_key",
      name: "openai",
      value: "test-openai-key",
    });
  });

  test("keeps hatch recoverable when provider credentials are missing in a non-interactive shell", async () => {
    const { fetchImpl } = makeFetch([jsonResponse({ found: false })]);
    const logs: string[] = [];

    await configureHatchProviderApiKey({
      gatewayUrl: "http://127.0.0.1:7830",
      provider: "anthropic",
      env: {},
      fetchImpl,
      stdinIsTTY: false,
      log: (message) => logs.push(message),
    });

    const output = logs.join("\n");
    expect(output).toContain("Provider credential setup skipped");
    expect(output).toContain("Missing ANTHROPIC_API_KEY");
    expect(output).toContain("cadet setup --provider anthropic");
  });

  test("surfaces gateway validation failures without throwing or logging the key", async () => {
    const { fetchImpl } = makeFetch([
      jsonResponse({ found: false }),
      jsonResponse(
        { error: { message: "API key is invalid or expired." } },
        400,
      ),
    ]);
    const logs: string[] = [];

    await configureHatchProviderApiKey({
      gatewayUrl: "http://127.0.0.1:7830",
      provider: "anthropic",
      env: { ANTHROPIC_API_KEY: "test-anthropic-key" },
      fetchImpl,
      log: (message) => logs.push(message),
    });

    const output = logs.join("\n");
    expect(output).toContain("Provider credential setup failed");
    expect(output).toContain("API key is invalid or expired.");
    expect(output).toContain("cadet setup --provider anthropic");
    expect(output).not.toContain("test-anthropic-key");
  });

  test("formats the LiteLLM and OpenCode labels", () => {
    expect(formatProviderName("litellm")).toBe("LiteLLM");
    expect(formatProviderName("opencode")).toBe("OpenCode");
  });

  test("the hatch pick order only lists labeled providers", () => {
    for (const provider of PROVIDER_PICK_ORDER) {
      expect(formatProviderName(provider)).toBeTruthy();
      // Cadet Cloud is the cloud-connection exception: no env var, no
      // key collection — everything else must have a supported setup flow.
      if (provider !== "cadet") {
        expect(isSupportedLlmProvider(provider)).toBe(true);
      }
    }
  });

  test("the hatch pick order ranks Cadet Cloud first", () => {
    expect(PROVIDER_PICK_ORDER.slice(0, 8)).toEqual([
      "cadet",
      "fireworks",
      "baseten",
      "openrouter",
      "vercel-ai-gateway",
      "openai",
      "anthropic",
      "gemini",
    ]);
  });

  test("Cadet Cloud configures silently through the cloud connection", async () => {
    const { calls, fetchImpl } = makeFetch([]);
    const logs: string[] = [];

    await configureHatchProviderApiKey({
      gatewayUrl: "http://127.0.0.1:7830",
      provider: "cadet",
      bearerToken: "guardian-token",
      env: {},
      fetchImpl,
      log: (message) => logs.push(message),
    });

    expect(calls).toHaveLength(0);
    expect(logs.join("\n")).toBe("");
  });

  test("endpoint-supplied providers are listed last but cannot back llm.default", () => {
    // Listed so their keys can be collected, but hatch must not write them
    // as llm.default.provider — the assistant's selection schema rejects
    // them and the defaults would fall back to anthropic at resolution.
    expect(PROVIDER_PICK_ORDER.slice(-2)).toEqual(["litellm", "opencode"]);
  });

  describe("shouldPromptForHatchProvider", () => {
    const base = {
      setupProviderCredentials: true,
      hasProviderApiKey: false,
      stdinIsTTY: true,
    };

    test("prompts when nothing is configured and stdin is a TTY", () => {
      expect(shouldPromptForHatchProvider(base)).toBe(true);
    });

    test("does not prompt when provider credential setup is disabled", () => {
      expect(
        shouldPromptForHatchProvider({
          ...base,
          setupProviderCredentials: false,
        }),
      ).toBe(false);
    });

    test("does not prompt when an API key is already present", () => {
      expect(
        shouldPromptForHatchProvider({ ...base, hasProviderApiKey: true }),
      ).toBe(false);
    });

    test("does not prompt outside an interactive terminal", () => {
      expect(shouldPromptForHatchProvider({ ...base, stdinIsTTY: false })).toBe(
        false,
      );
      expect(
        shouldPromptForHatchProvider({ ...base, stdinIsTTY: undefined }),
      ).toBe(false);
    });
  });
});
