import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";

import {
  configureHatchProviderApiKey,
  formatProviderName,
  isSupportedLlmProvider,
  type ProviderSecretFetch,
} from "@mycadet/local-mode";
import {
  shouldPromptForHatchProvider,
  promptLine,
  promptProviderChoice,
} from "./provider-secrets.js";
import { ensureProviderApiKey } from "@mycadet/local-mode";
import { PROVIDER_PICK_ORDER } from "@mycadet/shared/providers/llm-catalog";

import {
  injectGatewayApiKey,
  promptSecret,
  readGatewayApiKey,
} from "@mycadet/local-mode";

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

// merged from cli/src/provider-secrets.test.ts
interface RecordedFetchCall {
  url: string;
  init?: RequestInit;
  body: unknown;
}

function provider_secrets__jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function provider_secrets__makeFetch(responses: Response[]): {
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

class provider_secrets__FakePromptInput extends EventEmitter {
  isTTY = true;
  isRaw = false;
  private paused = false;
  pauseCount = 0;
  rawModes: boolean[] = [];
  events: string[] = [];

  isPaused(): boolean {
    return this.paused;
  }

  resume(): this {
    this.paused = false;
    return this;
  }

  pause(): this {
    this.paused = true;
    this.pauseCount += 1;
    return this;
  }

  setRawMode(value: boolean): this {
    this.isRaw = value;
    this.rawModes.push(value);
    this.events.push(`raw:${value}`);
    return this;
  }
}

describe("provider secret helpers", () => {
  test("reads provider keys from the api_key namespace", async () => {
    const { calls, fetchImpl } = provider_secrets__makeFetch([
      provider_secrets__jsonResponse({ found: true }),
    ]);

    await readGatewayApiKey(
      "http://127.0.0.1:3000/",
      "anthropic",
      "guardian-token",
      fetchImpl,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://127.0.0.1:3000/v1/secrets/read");
    expect(calls[0].init?.method).toBe("POST");
    expect(calls[0].init?.headers).toMatchObject({
      Authorization: "Bearer guardian-token",
      "Content-Type": "application/json",
    });
    expect(calls[0].body).toEqual({
      type: "api_key",
      name: "anthropic",
      reveal: false,
    });
  });

  test("explains a missing secret route as a wrong active assistant URL", async () => {
    const { fetchImpl } = provider_secrets__makeFetch([
      provider_secrets__jsonResponse(
        {
          error: {
            code: "not_found",
            message: "Not found",
            path: "/v1/secrets/read",
          },
        },
        404,
      ),
    ]);

    await expect(
      readGatewayApiKey(
        "https://cloud.mycadet.ai",
        "anthropic",
        undefined,
        fetchImpl,
      ),
    ).rejects.toThrow("does not expose /v1/secrets/read");
  });

  test("injects provider keys into the api_key namespace", async () => {
    const { calls, fetchImpl } = provider_secrets__makeFetch([
      provider_secrets__jsonResponse({ success: true }),
    ]);

    await injectGatewayApiKey(
      "http://127.0.0.1:3000",
      "openai",
      "test-provider-key",
      "guardian-token",
      fetchImpl,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://127.0.0.1:3000/v1/secrets");
    expect(calls[0].body).toEqual({
      type: "api_key",
      name: "openai",
      value: "test-provider-key",
    });
  });

  test("does not prompt or rewrite an existing provider key", async () => {
    const { calls, fetchImpl } = provider_secrets__makeFetch([
      provider_secrets__jsonResponse({ found: true }),
    ]);
    let prompted = false;

    const result = await ensureProviderApiKey({
      gatewayUrl: "http://127.0.0.1:3000",
      provider: "anthropic",
      env: { ANTHROPIC_API_KEY: "test-provider-key" },
      fetchImpl,
      prompt: async () => {
        prompted = true;
        return "unused";
      },
    });

    expect(result).toEqual({
      status: "already_configured",
      provider: "anthropic",
    });
    expect(prompted).toBe(false);
    expect(calls).toHaveLength(1);
  });

  test("stores a provider key from the matching environment variable", async () => {
    const { calls, fetchImpl } = provider_secrets__makeFetch([
      provider_secrets__jsonResponse({ found: false }),
      provider_secrets__jsonResponse({ success: true }),
    ]);

    const result = await ensureProviderApiKey({
      gatewayUrl: "http://127.0.0.1:3000",
      provider: "anthropic",
      env: { ANTHROPIC_API_KEY: " test-provider-key " },
      fetchImpl,
      stdinIsTTY: false,
    });

    expect(result).toEqual({
      status: "configured",
      provider: "anthropic",
      source: "env",
    });
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toEqual({
      type: "api_key",
      name: "anthropic",
      value: "test-provider-key",
    });
  });

  test("prompts when no matching provider key is in the environment", async () => {
    const { calls, fetchImpl } = provider_secrets__makeFetch([
      provider_secrets__jsonResponse({ found: false }),
      provider_secrets__jsonResponse({ success: true }),
    ]);
    let promptText = "";

    const result = await ensureProviderApiKey({
      gatewayUrl: "http://127.0.0.1:3000",
      provider: "openai",
      env: {},
      fetchImpl,
      prompt: async (prompt) => {
        promptText = prompt;
        return "test-openai-key";
      },
    });

    expect(result).toEqual({
      status: "configured",
      provider: "openai",
      source: "prompt",
    });
    expect(promptText).toContain("OpenAI");
    expect(promptText).toContain("OPENAI_API_KEY");
    expect(calls[1].body).toEqual({
      type: "api_key",
      name: "openai",
      value: "test-openai-key",
    });
  });

  test("pauses prompt input after reading a secret", async () => {
    const input = new provider_secrets__FakePromptInput();
    let outputText = "";
    const output = {
      write: (text: string) => {
        input.events.push(`write:${text}`);
        outputText += text;
        return true;
      },
    };

    const resultPromise = promptSecret("Enter key: ", {
      input: provider_secrets__promptInput(input),
      output: provider_secrets__promptOutput(output),
    });
    input.emit("data", Buffer.from("test-provider-key\n"));

    await expect(resultPromise).resolves.toBe("test-provider-key");
    expect(input.pauseCount).toBe(1);
    expect(input.listenerCount("data")).toBe(0);
    expect(input.rawModes).toEqual([true, false]);
    expect(input.events[0]).toBe("raw:true");
    expect(input.events[1]).toBe("write:Enter key: ");
    expect(outputText).toBe("Enter key: \n");
  });

  test("refuses to read a secret when hidden input is unavailable", async () => {
    const input = new provider_secrets__FakePromptInput();
    input.isTTY = false;

    await expect(
      promptSecret("Enter key: ", {
        input: provider_secrets__promptInput(input),
      }),
    ).rejects.toThrow("requires an interactive terminal");
    expect(input.listenerCount("data")).toBe(0);
  });

  test("restores terminal mode when the prompt cannot be written", async () => {
    const input = new provider_secrets__FakePromptInput();
    const output = {
      write: () => {
        throw new Error("output unavailable");
      },
    };

    await expect(
      promptSecret("Enter key: ", {
        input: provider_secrets__promptInput(input),
        output: provider_secrets__promptOutput(output),
      }),
    ).rejects.toThrow("output unavailable");
    expect(input.rawModes).toEqual([true, false]);
  });

  test("returns a missing-key result in non-interactive shells", async () => {
    const { calls, fetchImpl } = provider_secrets__makeFetch([
      provider_secrets__jsonResponse({ found: false }),
    ]);

    const result = await ensureProviderApiKey({
      gatewayUrl: "http://127.0.0.1:3000",
      provider: "anthropic",
      env: {},
      fetchImpl,
      stdinIsTTY: false,
    });

    expect(result).toEqual({
      status: "missing",
      provider: "anthropic",
      message:
        "Missing ANTHROPIC_API_KEY. Set it in the environment or run cadet setup from an interactive terminal.",
    });
    expect(calls).toHaveLength(1);
  });

  test("reports an unavailable credential store without prompting", async () => {
    const { calls, fetchImpl } = provider_secrets__makeFetch([
      provider_secrets__jsonResponse({ found: false, unreachable: true }),
    ]);
    let prompted = false;

    const result = await ensureProviderApiKey({
      gatewayUrl: "http://127.0.0.1:3000",
      provider: "anthropic",
      env: {},
      fetchImpl,
      prompt: async () => {
        prompted = true;
        return "unused";
      },
    });

    expect(result.status).toBe("failed");
    expect(prompted).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

function provider_secrets__fakeOutput(): {
  write: (text: string) => boolean;
  text: string;
} {
  const state = { write: (_text: string) => true, text: "" };
  state.write = (text: string) => {
    state.text += text;
    return true;
  };
  return state;
}

// The prompt seam: promptSecret/promptLine read their streams through a
// narrow surface (isTTY, setRawMode, the emitter, write) that these fakes
// implement exactly — the double casts to the full NodeJS stream interfaces
// live here and nowhere else.
function provider_secrets__promptInput(
  input: provider_secrets__FakePromptInput,
): NodeJS.ReadStream {
  return input as unknown as NodeJS.ReadStream;
}

function provider_secrets__promptOutput(output: {
  write: (text: string) => unknown;
}): NodeJS.WriteStream {
  return output as unknown as NodeJS.WriteStream;
}

describe("promptLine", () => {
  test("resolves on newline", async () => {
    const input = new provider_secrets__FakePromptInput();
    const output = provider_secrets__fakeOutput();

    const resultPromise = promptLine("Pick one: ", {
      input: provider_secrets__promptInput(input),
      output: provider_secrets__promptOutput(output),
    });
    input.emit("data", Buffer.from("2\n"));

    await expect(resultPromise).resolves.toBe("2");
    expect(output.text).toBe("Pick one: ");
    expect(input.rawModes).toEqual([]);
  });

  test("buffers across multiple data chunks", async () => {
    const input = new provider_secrets__FakePromptInput();
    const output = provider_secrets__fakeOutput();

    const resultPromise = promptLine("Pick one: ", {
      input: provider_secrets__promptInput(input),
      output: provider_secrets__promptOutput(output),
    });
    input.emit("data", Buffer.from("1"));
    input.emit("data", Buffer.from("0"));
    input.emit("data", Buffer.from("\n"));

    await expect(resultPromise).resolves.toBe("10");
    expect(input.rawModes).toEqual([]);
  });

  test("resolves to an empty string on EOF instead of hanging", async () => {
    const input = new provider_secrets__FakePromptInput();
    const output = provider_secrets__fakeOutput();

    const resultPromise = promptLine("Pick one: ", {
      input: provider_secrets__promptInput(input),
      output: provider_secrets__promptOutput(output),
    });
    input.emit("end");

    await expect(resultPromise).resolves.toBe("");
  });
});

describe("promptProviderChoice", () => {
  const choices = ["anthropic", "openai", "gemini"] as const;

  test("resolves the selected provider immediately", async () => {
    const input = new provider_secrets__FakePromptInput();
    const output = provider_secrets__fakeOutput();

    const resultPromise = promptProviderChoice({
      input: provider_secrets__promptInput(input),
      output: provider_secrets__promptOutput(output),
      choices,
    });
    input.emit("data", Buffer.from("2\n"));

    await expect(resultPromise).resolves.toBe("openai");
    expect(output.text).toContain("1) Anthropic (default)");
    expect(output.text).toContain("2) OpenAI");
  });

  test("re-prompts on invalid input before accepting a valid choice", async () => {
    const input = new provider_secrets__FakePromptInput();
    const output = provider_secrets__fakeOutput();

    const resultPromise = promptProviderChoice({
      input: provider_secrets__promptInput(input),
      output: provider_secrets__promptOutput(output),
      choices,
    });
    input.emit("data", Buffer.from("nope\n"));
    input.emit("data", Buffer.from("99\n"));
    input.emit("data", Buffer.from("3\n"));

    await expect(resultPromise).resolves.toBe("gemini");
    expect(output.text).toContain(
      "Please enter a number between 1 and 3, or press Enter to skip.",
    );
  });

  test("does not lose lines pasted in a single chunk ahead of a retry", async () => {
    const input = new provider_secrets__FakePromptInput();
    const output = provider_secrets__fakeOutput();

    const resultPromise = promptProviderChoice({
      input: provider_secrets__promptInput(input),
      output: provider_secrets__promptOutput(output),
      choices,
    });
    // A paste can deliver several lines in one "data" event, all before the
    // retry loop has re-registered for the next answer.
    input.emit("data", Buffer.from("99\n3\n"));

    await expect(resultPromise).resolves.toBe("gemini");
  });

  test("resolves the top-ranked default on blank input", async () => {
    const input = new provider_secrets__FakePromptInput();
    const output = provider_secrets__fakeOutput();

    const resultPromise = promptProviderChoice({
      input: provider_secrets__promptInput(input),
      output: provider_secrets__promptOutput(output),
      choices,
    });
    input.emit("data", Buffer.from("\n"));

    await expect(resultPromise).resolves.toBe("anthropic");
  });

  test("resolves the default instead of hanging when input hits EOF (Ctrl-D)", async () => {
    const input = new provider_secrets__FakePromptInput();
    const output = provider_secrets__fakeOutput();

    const resultPromise = promptProviderChoice({
      input: provider_secrets__promptInput(input),
      output: provider_secrets__promptOutput(output),
      choices,
    });
    input.emit("end");

    await expect(resultPromise).resolves.toBe("anthropic");
  });

  test("validates against a custom, shorter choice list", async () => {
    const input = new provider_secrets__FakePromptInput();
    const output = provider_secrets__fakeOutput();

    const resultPromise = promptProviderChoice({
      input: provider_secrets__promptInput(input),
      output: provider_secrets__promptOutput(output),
      choices: ["anthropic", "openai"],
    });
    input.emit("data", Buffer.from("3\n"));
    input.emit("data", Buffer.from("1\n"));

    await expect(resultPromise).resolves.toBe("anthropic");
    expect(output.text).toContain(
      "Please enter a number between 1 and 2, or press Enter to skip.",
    );
  });
});
