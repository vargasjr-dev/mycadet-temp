import { beforeEach, describe, expect, test } from "bun:test";

import { rejectRequest } from "../__tests__/helpers/anthropic-requests.js";
import { anthropicStream } from "../__tests__/helpers/anthropic-stream.js";
import { useCloudIdentity } from "../__tests__/helpers/cloud.js";
import {
  clearProviderConnections,
  seedConnection,
} from "../__tests__/helpers/provider-connections.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { mockHttp } from "../__tests__/requests-mock.js";
import { initializeDb } from "../persistence/db-init.js";
import { clearConnectionProviderCache } from "../providers/connection-provider-cache.js";
import type { CommitContext } from "./commit-message-provider.js";
import {
  _resetCommitMessageGenerator,
  getCommitMessageGenerator,
} from "./provider-commit-message-generator.js";

function seedCommitMessageLLM(
  overrides: {
    enabled?: boolean;
    timeoutMs?: number;
    breaker?: { openAfterFailures?: number };
  } = {},
): void {
  setConfig("workspaceGit", {
    commitMessageLLM: {
      enabled: true,
      timeoutMs: 5000,
      maxFilesInPrompt: 30,
      maxDiffBytes: 12000,
      minRemainingTurnBudgetMs: 1000,
      ...overrides,
      breaker: {
        openAfterFailures: 3,
        backoffBaseMs: 2000,
        backoffMaxMs: 60000,
        ...overrides.breaker,
      },
    },
  });
}

// ---------------------------------------------------------------------------
// Shared context
// ---------------------------------------------------------------------------
const baseContext: CommitContext = {
  workspaceDir: "/tmp/test",
  trigger: "turn" as const,
  conversationId: "sess_test",
  turnNumber: 1,
  changedFiles: ["file.txt"],
  timestampMs: Date.now(),
};

await initializeDb();
const cloud = useCloudIdentity();
const anthropicUrl = "api.anthropic.com/v1/messages";
const credential = "credential/anthropic/api_key";
function route(provider: string, model = "claude-sonnet-4-6") {
  setConfig("llm", {
    profiles: { writer: { source: "user", provider, model } },
    callSites: { commitMessage: { profile: "writer" } },
  });
}
function seedWorkCredential() {
  const keys = cloud(null);
  keys["credential/work/api_key"] = "work-key";
  seedConnection({
    name: "anthropic-work",
    provider: "anthropic",
    auth: { type: "api_key", credential: "credential/work/api_key" },
  });
}

function serveMessage(text: string, url = anthropicUrl) {
  mockHttp().on(url, () => anthropicStream([{ type: "text", text }]));
}

describe("ProviderCommitMessageGenerator", () => {
  beforeEach(() => {
    _resetCommitMessageGenerator();
    seedCommitMessageLLM();
    clearConnectionProviderCache();
    clearProviderConnections();
    const keys = cloud(null);
    keys[credential] = "test";
    seedConnection({
      name: "anthropic-work",
      provider: "anthropic",
      auth: { type: "api_key", credential },
    });
    route("anthropic");
  });

  test('disabled → returns deterministic, reason "disabled"', async () => {
    seedCommitMessageLLM({ enabled: false });
    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("deterministic");
    expect(result.reason).toBe("disabled");
  });

  test('missing API key → returns deterministic, reason "missing_provider_api_key"', async () => {
    seedWorkCredential();
    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("deterministic");
    expect(result.reason).toBe("missing_provider_api_key");
    expect(mockHttp().calls("POST")).toHaveLength(0);
  });

  test('no resolvable provider + no keys → returns deterministic, reason "missing_provider_api_key"', async () => {
    cloud(null);
    clearProviderConnections();
    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("deterministic");
    expect(result.reason).toBe("missing_provider_api_key");
    expect(mockHttp().calls("POST")).toHaveLength(0);
  });

  test('no resolvable provider with keys present → returns deterministic, reason "provider_not_initialized"', async () => {
    clearProviderConnections();
    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("deterministic");
    expect(result.reason).toBe("provider_not_initialized");
    expect(mockHttp().calls("POST")).toHaveLength(0);
  });

  test('breaker open → returns deterministic, reason "breaker_open"', async () => {
    // Force the breaker open by simulating enough failures
    seedCommitMessageLLM({ breaker: { openAfterFailures: 1 } });
    const gen = getCommitMessageGenerator();

    // Trigger a failure to open the breaker — provider throws
    mockHttp().on(anthropicUrl, () => rejectRequest());
    await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });

    // Now the breaker should be open
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("deterministic");
    expect(result.reason).toBe("breaker_open");
  });

  test('insufficient budget → returns deterministic, reason "insufficient_budget"', async () => {
    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
      deadlineMs: Date.now() - 1000, // already expired
    });
    expect(result.source).toBe("deterministic");
    expect(result.reason).toBe("insufficient_budget");
  });

  test('LLM success → returns LLM message, source "llm", uses the commitMessage model', async () => {
    const commitMsg = "feat: add new feature";
    serveMessage(commitMsg);
    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("llm");
    expect(result.message).toBe(commitMsg);
    expect(result.reason).toBeUndefined();

    expect(mockHttp().lastCall("POST")?.body).toMatchObject({
      model: "claude-sonnet-4-6",
    });
  });

  test('LLM timeout → returns deterministic, reason "timeout"', async () => {
    seedCommitMessageLLM({ timeoutMs: 5 });
    mockHttp().on(anthropicUrl, async () => {
      await Bun.sleep(30);
      return rejectRequest();
    });
    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("deterministic");
    expect(result.reason).toBe("timeout");
  });

  test('LLM provider error → returns deterministic, reason "provider_error"', async () => {
    mockHttp().on(anthropicUrl, () => rejectRequest());
    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("deterministic");
    expect(result.reason).toBe("provider_error");
  });

  test('LLM invalid output (empty string) → returns deterministic, reason "invalid_output"', async () => {
    serveMessage("");
    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("deterministic");
    expect(result.reason).toBe("invalid_output");
  });

  test('LLM subject > 72 chars → truncated to 72, source "llm"', async () => {
    const longSubject = "a".repeat(100);
    serveMessage(longSubject);
    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("llm");
    expect(result.reason).toBeUndefined();
    expect(result.message.split("\n")[0].length).toBeLessThanOrEqual(72);
    expect(result.message).toBe("a".repeat(72));
  });

  test("LLM subject > 72 chars with body → subject truncated, body preserved", async () => {
    const longSubject = "b".repeat(80);
    const body = "\n\n- bullet one\n- bullet two";
    serveMessage(longSubject + body);
    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("llm");
    expect(result.reason).toBeUndefined();
    expect(result.message.split("\n")[0].length).toBeLessThanOrEqual(72);
    expect(result.message).toBe("b".repeat(72) + body);
  });

  test("Ollama (keyless) — succeeds because call-site resolver supplies the model", async () => {
    clearProviderConnections();
    cloud(null);
    seedConnection({
      name: "local",
      provider: "ollama",
      auth: { type: "none" },
    });
    route("ollama", "llama3.2");
    const commitMsg = "fix: local model commit";
    mockHttp().on(
      "127.0.0.1:11434/v1/chat/completions",
      () =>
        new Response(
          "data: " +
            JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: { content: commitMsg },
                  finish_reason: "stop",
                },
              ],
            }) +
            "\n\ndata: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        ),
    );

    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("llm");
    expect(result.message).toBe(commitMsg);
    expect(mockHttp().lastCall("POST")?.body).toMatchObject({
      model: "llama3.2",
    });
  });

  test("routing identity (cadet) — skips the API-key preflight", async () => {
    clearProviderConnections();
    cloud();
    route("cadet");
    const commitMsg = "fix: cloud-route commit";
    serveMessage(commitMsg, "platform.a");
    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("llm");
    expect(result.message).toBe(commitMsg);
  });

  test("entry-routed result — skips the vendor API-key preflight", async () => {
    seedWorkCredential();
    route("anthropic-work");
    const commitMsg = "fix: entry-route commit";
    serveMessage(commitMsg);
    const gen = getCommitMessageGenerator();
    const result = await gen.generateCommitMessage(baseContext, {
      changedFiles: baseContext.changedFiles,
    });
    expect(result.source).toBe("llm");
    expect(result.message).toBe(commitMsg);
  });
});
