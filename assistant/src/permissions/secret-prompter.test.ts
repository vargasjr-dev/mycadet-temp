import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

import { setConfig } from "../__tests__/helpers/set-config.js";
import { SecretRequestEventSchema } from "../api/events/secret-request.js";
import type { AssistantEvent } from "../api/index.js";
import { setBroadcastOverrideForTesting } from "../runtime/assistant-event-hub.js";
import * as pendingInteractions from "../runtime/pending-interactions.js";
import { getObjectProperty } from "../util/object.js";

// Capture all logger calls so we can verify secret values never appear
const logCalls: Array<{ level: string; args: unknown[] }> = [];
function capture(level: string) {
  return (...args: unknown[]) => {
    logCalls.push({ level, args });
  };
}

mock.module("../util/logger.js", () => ({
  getLogger: () => ({
    info: capture("info"),
    warn: capture("warn"),
    error: capture("error"),
    debug: capture("debug"),
    trace: capture("trace"),
    fatal: capture("fatal"),
    child: () => ({
      info: capture("info"),
      warn: capture("warn"),
      error: capture("error"),
      debug: capture("debug"),
    }),
  }),
}));

// Capture broadcastMessage calls
const broadcastedMessages: AssistantEvent[] = [];
setBroadcastOverrideForTesting((msg: AssistantEvent) => {
  if (msg.type !== "sync_changed") {
    broadcastedMessages.push(msg);
  }
});

afterAll(() => setBroadcastOverrideForTesting());

// Use a tiny timeout so the setTimeout branch fires quickly in tests
setConfig("timeouts", { secretPromptTimeoutSec: 0.01 });
setConfig("secretDetection", { allowOneTimeSend: false });

// Import after mock so SecretPrompter picks up the captured logger
const { SecretPrompter } = await import("./secret-prompter.js");

/** Recursively check if a secret value appears anywhere in logged args. */
function logContainsValue(secret: string): boolean {
  return logCalls.some((call) => JSON.stringify(call.args).includes(secret));
}

describe("secret prompt log hygiene", () => {
  let prompter: InstanceType<typeof SecretPrompter>;

  beforeEach(() => {
    logCalls.length = 0;
    broadcastedMessages.length = 0;
    prompter = new SecretPrompter();
  });

  test("resolveSecret never logs the secret value", async () => {
    const secret = "sv42";
    const promise = prompter.prompt("myservice", "apikey", "API Key");
    const requestId = SecretRequestEventSchema.parse(
      broadcastedMessages[0],
    ).requestId;
    prompter.resolveSecret(requestId, secret, "store");
    const result = await promise;

    // Value is returned correctly
    expect(result.value).toBe(secret);
    // But never appears in any log call
    expect(logContainsValue(secret)).toBe(false);
  });

  test("resolveSecret for unknown requestId logs only requestId, not value", () => {
    const secret = "lk99";
    prompter.resolveSecret("no-such-id", secret, "store");

    // There should be a warn log for the unknown requestId
    expect(logCalls.some((c) => c.level === "warn")).toBe(true);
    // The secret value must not appear
    expect(logContainsValue(secret)).toBe(false);
  });

  test("prompt timeout logs only metadata, not the secret value", async () => {
    // Let the setTimeout branch in SecretPrompter.prompt() actually fire
    // (config seeds secretPromptTimeoutSec to 0.01s = 10ms)
    const result = await prompter.prompt("svc", "key", "Label");

    // Timeout resolves with null value
    expect(result.value).toBeNull();

    // A warn log should have been emitted for the timeout
    expect(logCalls.some((c) => c.level === "warn")).toBe(true);

    // The timeout log must only contain metadata (requestId, service, field),
    // never a "value" key
    for (const call of logCalls) {
      const serialized = JSON.stringify(call.args);
      expect(serialized).not.toContain('"value"');
    }
  });

  test("sent message contains value=undefined (value flows through event, not logs)", async () => {
    const promise = prompter.prompt("svc", "tok", "Token");
    const msg = SecretRequestEventSchema.parse(broadcastedMessages[0]);
    // The message should NOT contain a value field
    expect(getObjectProperty(broadcastedMessages[0], "value")).toBeUndefined();
    prompter.resolveSecret(msg.requestId, undefined);
    await promise;
  });
});

describe("secret prompter channel fallback", () => {
  beforeEach(() => {
    broadcastedMessages.length = 0;
  });

  test("short-circuits with unsupported_channel when the channel lacks dynamic UI", async () => {
    /**
     * A channel without dynamic UI (slack, telegram, …) has no surface that
     * renders the secure prompt. Broadcasting anyway leaves the request
     * pending until it times out — which callers then misreport as a user
     * cancellation. The prompter must fail fast instead: no broadcast, no
     * pending interaction, an explicit unsupported_channel error.
     */
    const prompter = new SecretPrompter();
    prompter.setChannelContext({
      channel: "slack",
      supportsDynamicUi: false,
    });

    const result = await prompter.prompt("myservice", "apikey", "API Key");

    expect(result.value).toBeNull();
    expect(result.error).toBe("unsupported_channel");
    expect(broadcastedMessages).toHaveLength(0);
    expect(pendingInteractions.getAll().length).toBe(0);
  });

  test("broadcasts secret_request when channel supports dynamic UI", async () => {
    const prompter = new SecretPrompter();
    prompter.setChannelContext({
      channel: "macos",
      supportsDynamicUi: true,
    });

    const promise = prompter.prompt("myservice", "apikey", "API Key");

    expect(broadcastedMessages).toHaveLength(1);
    expect(broadcastedMessages[0]!.type).toBe("secret_request");

    const requestId = SecretRequestEventSchema.parse(
      broadcastedMessages[0],
    ).requestId;
    prompter.resolveSecret(requestId, "test-secret", "store");
    await promise;
  });

  test("broadcasts secret_request when no channel context is set (desktop default)", async () => {
    const prompter = new SecretPrompter();

    const promise = prompter.prompt("myservice", "apikey", "API Key");

    expect(broadcastedMessages).toHaveLength(1);
    expect(broadcastedMessages[0]!.type).toBe("secret_request");

    const requestId = SecretRequestEventSchema.parse(
      broadcastedMessages[0],
    ).requestId;
    prompter.resolveSecret(requestId, "val", "store");
    await promise;
  });

  test("resolveSecret cleans up pending state", async () => {
    const prompter = new SecretPrompter();

    const promise = prompter.prompt("myservice", "apikey", "API Key");
    const requestId = SecretRequestEventSchema.parse(
      broadcastedMessages[0],
    ).requestId;

    expect(prompter.hasPendingRequest(requestId)).toBe(true);

    prompter.resolveSecret(requestId, "secret", "store");
    expect(prompter.hasPendingRequest(requestId)).toBe(false);

    await promise;
  });

  test("a timed-out prompt is tagged timed_out, not a user cancel", async () => {
    const prompter = new SecretPrompter();

    const result = await prompter.prompt("myservice", "apikey", "API Key");

    expect(result.value).toBeNull();
    expect(result.reason).toBe("timed_out");
    expect(result.error).toBeUndefined();
  });

  test("an explicit dismissal is tagged cancelled", async () => {
    const prompter = new SecretPrompter();

    const promise = prompter.prompt("myservice", "apikey", "API Key");
    const requestId = SecretRequestEventSchema.parse(
      broadcastedMessages[0],
    ).requestId;
    prompter.resolveSecret(requestId, undefined, "store");

    const result = await promise;
    expect(result.value).toBeNull();
    expect(result.reason).toBe("cancelled");
  });
});
