import assert from "node:assert/strict";
/**
 * Verifies that `CallSiteRoutingProvider` selects the right underlying
 * provider transport per call based on `options.config.callSite`.
 *
 * The wrapper exists so per-call-site `llm.callSites.<id>.provider`
 * overrides actually swap the HTTP transport, not just the request
 * metadata. The conversation's transport is fixed at construction time;
 * without this wrapper a memoryRetrieval call configured to run on OpenAI
 * but originating from an Anthropic-default conversation would still hit
 * the Anthropic transport.
 *
 * Alternate-provider routing requires a `provider_connection`, and the
 * wrapper takes a single async hook
 * `(connectionName, expectedProvider) => Promise<Provider | null>`.
 * Call-site profiles without a connection throw `ConnectionResolutionError`.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { mock } from "bun:test";

import { setConfig } from "../__tests__/helpers/set-config.js";
import { CallSiteRoutingProvider } from "./call-site-routing.js";
import * as realConnections from "./inference/connections.js";
import { ConnectionResolutionError } from "./routing-identity.js";
import type {
  Message,
  Provider,
  ProviderResponse,
  SendMessageOptions,
} from "./types.js";

const DUMMY_MESSAGES: Message[] = [
  { role: "user", content: [{ type: "text", text: "hi" }] },
];

function makeResponse(model: string): ProviderResponse {
  return {
    content: [{ type: "text", text: "ok" }],
    model,
    usage: { inputTokens: 1, outputTokens: 1 },
    stopReason: "end_turn",
  };
}

function makeProvider(
  name: string,
  onCall: (options: SendMessageOptions | undefined) => void,
): Provider {
  return {
    name,
    async sendMessage(_messages: Message[], options?: SendMessageOptions) {
      onCall(options);
      return makeResponse(name);
    },
  };
}

/** Seed the `llm` config block for real; the schema fills in defaults. */
function setLlmConfig(raw: unknown): void {
  setConfig("llm", raw);
}

/**
 * Build a connection-resolution hook keyed by connection name. Returns the
 * matching Provider (or null if not registered). Async to satisfy the new
 * `resolveByConnection` signature.
 */
function makeConnectionHook(
  byConnection: Record<string, Provider>,
): (
  connectionName: string,
  expectedProvider: string | undefined,
) => Promise<Provider | null> {
  return async (connectionName, _expectedProvider) =>
    byConnection[connectionName] ?? null;
}

beforeEach(() => {
  setLlmConfig({});
});

describe("CallSiteRoutingProvider", () => {
  test("routes to default provider when callSite is absent", async () => {
    setLlmConfig({
      default: { provider: "anthropic", model: "claude-opus-4-7" },
      profiles: {
        altOpenai: {
          provider: "openai",
          provider_connection: "openai-conn",
          model: "gpt-5.4",
        },
      },
      callSites: {
        memoryRetrieval: { profile: "altOpenai" },
      },
    });

    const calls = { default: 0, alt: 0 };
    const defaultProvider = makeProvider("anthropic", () => {
      calls.default++;
    });
    const altProvider = makeProvider("openai", () => {
      calls.alt++;
    });

    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      makeConnectionHook({ "openai-conn": altProvider }),
    );

    const response = await wrapped.sendMessage(
      DUMMY_MESSAGES, // No callSite — must hit default even though `memoryRetrieval` is
      // configured for openai.
      { config: {} },
    );

    expect(calls.default).toBe(1);
    expect(calls.alt).toBe(0);
    expect(response.model).toBe("anthropic");
  });

  test("routes to default provider when callSite resolves to same provider name (no connection)", async () => {
    setLlmConfig({
      default: { provider: "anthropic", model: "claude-opus-4-7" },
      callSites: {
        // Same provider as default, no connection — should reuse default
        // without doing any connection resolution work.
        memoryRetrieval: { model: "claude-haiku-4-5-20251001" },
      },
    });

    const calls = { default: 0, alt: 0 };
    const defaultProvider = makeProvider("anthropic", () => {
      calls.default++;
    });
    const altProvider = makeProvider("openai", () => {
      calls.alt++;
    });

    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      makeConnectionHook({ "openai-conn": altProvider }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });

    expect(calls.default).toBe(1);
    expect(calls.alt).toBe(0);
  });

  test("routes to alternative provider when callSite resolves to a profile with provider_connection", async () => {
    setLlmConfig({
      default: { provider: "anthropic", model: "claude-opus-4-7" },
      profiles: {
        altOpenai: {
          provider: "openai",
          provider_connection: "openai-conn",
          model: "gpt-5.4",
        },
      },
      callSites: {
        memoryRetrieval: { profile: "altOpenai" },
      },
    });

    const calls = { default: 0, alt: 0 };
    const defaultProvider = makeProvider("anthropic", () => {
      calls.default++;
    });
    const altProvider = makeProvider("openai", () => {
      calls.alt++;
    });

    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      makeConnectionHook({ "openai-conn": altProvider }),
    );

    const response = await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });

    expect(calls.default).toBe(0);
    expect(calls.alt).toBe(1);
    expect(response.model).toBe("openai");
  });

  test("falls back to default when connection resolves to null (soft credential failure)", async () => {
    setLlmConfig({
      default: { provider: "anthropic", model: "claude-opus-4-7" },
      profiles: {
        altOpenai: {
          provider: "openai",
          provider_connection: "openai-conn",
          model: "gpt-5.4",
        },
      },
      callSites: {
        memoryRetrieval: { profile: "altOpenai" },
      },
    });

    const calls = { default: 0 };
    const defaultProvider = makeProvider("anthropic", () => {
      calls.default++;
    });

    // Hook always returns null — simulates a credential miss / transient
    // auth failure inside the resolver.
    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      async () => null,
    );

    const response = await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });

    expect(calls.default).toBe(1);
    expect(response.model).toBe("anthropic");
  });

  test("alternate-provider profile WITHOUT a connection throws ConnectionResolutionError", async () => {
    setLlmConfig({
      default: { provider: "anthropic", model: "claude-opus-4-7" },
      profiles: {
        legacyOpenai: {
          provider: "openai",
          model: "gpt-5.5",
          // No provider_connection — alternate-provider routing requires
          // one, so this profile is expected to throw
          // `ConnectionResolutionError(missing_connection)` below.
        },
      },
      callSites: {
        memoryRetrieval: { profile: "legacyOpenai" },
      },
    });

    const defaultProvider = makeProvider("anthropic", () => {});

    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      makeConnectionHook({}),
    );

    let caught: unknown;
    try {
      await wrapped.sendMessage(DUMMY_MESSAGES, {
        config: { callSite: "memoryRetrieval" },
      });
    } catch (err) {
      caught = err;
    }

    assert(
      caught instanceof ConnectionResolutionError,
      "Expected ConnectionResolutionError",
    );
    expect(caught.reason).toBe("missing_connection");
  });

  test("stamps actualProvider when routing to an alternative provider", async () => {
    setLlmConfig({
      default: { provider: "anthropic", model: "claude-opus-4-7" },
      profiles: {
        altOpenai: {
          provider: "openai",
          provider_connection: "openai-conn",
          model: "gpt-5.5",
        },
      },
      callSites: {
        memoryRetrieval: { profile: "altOpenai" },
      },
    });

    const defaultProvider = makeProvider("anthropic", () => {});
    const altProvider = makeProvider("openai", () => {});

    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      makeConnectionHook({ "openai-conn": altProvider }),
    );

    const response = await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });

    // actualProvider must reflect the alternative, not the default, so that
    // loop.ts / emitUsage / llm_call_finished log and bill the correct
    // provider (fixes gpt-5.5 showing as "anthropic" with $0 cost).
    expect(response.actualProvider).toBe("openai");
  });

  test("does not overwrite actualProvider already set by the alternative provider", async () => {
    setLlmConfig({
      default: { provider: "anthropic", model: "claude-opus-4-7" },
      profiles: {
        altOpenai: {
          provider: "openai",
          provider_connection: "openai-conn",
          model: "gpt-5.5",
        },
      },
      callSites: {
        memoryRetrieval: { profile: "altOpenai" },
      },
    });

    const defaultProvider = makeProvider("anthropic", () => {});
    // Simulate a wrapper provider that sets actualProvider itself
    const altProvider: Provider = {
      name: "openai",
      async sendMessage() {
        return {
          ...makeResponse("openai"),
          actualProvider: "openai-via-proxy",
        };
      },
    };

    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      makeConnectionHook({ "openai-conn": altProvider }),
    );

    const response = await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });

    expect(response.actualProvider).toBe("openai-via-proxy");
  });

  test("does not set actualProvider when routing to the default provider", async () => {
    setLlmConfig({
      default: { provider: "anthropic", model: "claude-opus-4-7" },
    });

    const defaultProvider = makeProvider("anthropic", () => {});

    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      makeConnectionHook({}),
    );

    const response = await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });

    // No alternative was resolved — actualProvider should stay unset.
    expect(response.actualProvider).toBeUndefined();
  });

  test("delegates `name` and `tokenEstimationProvider` to the default provider", () => {
    const defaultProvider: Provider = {
      name: "anthropic",
      tokenEstimationProvider: "anthropic",
      async sendMessage() {
        return makeResponse("anthropic");
      },
    };

    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      makeConnectionHook({}),
    );

    expect(wrapped.name).toBe("anthropic");
    expect(wrapped.tokenEstimationProvider).toBe("anthropic");
  });

  test("name getter reflects the routed provider during sendMessage and reverts after", async () => {
    // Regression: emitLlmCallStartedIfNeeded fires on the first text_delta,
    // *during* the sendMessage call (before the response completes). It reads
    // provider.name directly — if that's always the default name the trace
    // event says "LLM call to anthropic" even when the call went to openai.
    setLlmConfig({
      default: { provider: "anthropic", model: "claude-opus-4-7" },
      profiles: {
        altOpenai: {
          provider: "openai",
          provider_connection: "openai-conn",
          model: "gpt-5.5",
        },
      },
      callSites: {
        memoryRetrieval: { profile: "altOpenai" },
      },
    });

    const defaultProvider = makeProvider("anthropic", () => {});
    const namesDuringCall: string[] = [];

    const altProvider: Provider = {
      name: "openai",
      async sendMessage() {
        // Simulate reading provider.name mid-stream (as handleTextDelta does).
        namesDuringCall.push(wrapped.name);
        return makeResponse("openai");
      },
    };

    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      makeConnectionHook({ "openai-conn": altProvider }),
    );

    expect(wrapped.name).toBe("anthropic"); // idle → default
    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });
    expect(namesDuringCall).toEqual(["openai"]); // mid-call → routed provider
    expect(wrapped.name).toBe("anthropic"); // after call → reverted to default
  });

  test("concurrent sendMessage calls each see their own provider name (no clobbering)", async () => {
    // Regression: if _routedProviderName were a plain instance field, concurrent
    // calls (e.g. main turn + title-gen both in-flight) would clobber each
    // other. AsyncLocalStorage gives each call its own async-context slot.
    setLlmConfig({
      default: { provider: "anthropic", model: "claude-opus-4-7" },
      profiles: {
        altOpenai: {
          provider: "openai",
          provider_connection: "openai-conn",
          model: "gpt-5.5",
        },
        altFireworks: {
          provider: "fireworks",
          provider_connection: "fireworks-conn",
          model: "qwen3-235b",
        },
      },
      callSites: {
        memoryRetrieval: { profile: "altOpenai" },
        conversationTitle: { profile: "altFireworks" },
      },
    });

    const defaultProvider = makeProvider("anthropic", () => {});
    const nameSeenByOpenAI: string[] = [];
    const nameSeenByFireworks: string[] = [];

    // Shared resolve handles, pre-bound via Deferred-style promises so they
    // exist before either provider's sendMessage executes. The connection-
    // aware dispatch path awaits an extra tick to resolve the connection
    // before invoking sendMessage, so any late-binding via
    // `new Promise((r) => { resolveOpenAI = r })` would race with the
    // microtask queue — these handles must be assigned synchronously.
    let resolveOpenAI!: () => void;
    let resolveFireworks!: () => void;
    const openAIBlocked = new Promise<void>((r) => {
      resolveOpenAI = r;
    });
    const fireworksBlocked = new Promise<void>((r) => {
      resolveFireworks = r;
    });

    const openAIProvider: Provider = {
      name: "openai",
      async sendMessage() {
        await openAIBlocked;
        nameSeenByOpenAI.push(wrapped.name);
        return makeResponse("openai");
      },
    };

    const fireworksProvider: Provider = {
      name: "fireworks",
      async sendMessage() {
        await fireworksBlocked;
        nameSeenByFireworks.push(wrapped.name);
        return makeResponse("fireworks");
      },
    };

    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      makeConnectionHook({
        "openai-conn": openAIProvider,
        "fireworks-conn": fireworksProvider,
      }),
    );

    // Start both calls concurrently (do not await yet).
    const callA = wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" }, // → openai
    });
    const callB = wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "conversationTitle" }, // → fireworks
    });

    // Resolve both — the awaits above guarantee these handles fire even if
    // the providers' sendMessage hasn't executed yet.
    resolveOpenAI();
    resolveFireworks();

    await Promise.all([callA, callB]);

    // Each call must have seen its own provider, not the other's.
    expect(nameSeenByOpenAI).toEqual(["openai"]);
    expect(nameSeenByFireworks).toEqual(["fireworks"]);
    // And the idle name reverts to the default.
    expect(wrapped.name).toBe("anthropic");
  });
});

/**
 * Verifies `CallSiteRoutingProvider` auto-resolves a connection for
 * connection-less profiles even when the resolved provider matches the
 * default provider's name.
 *
 * On cloud-hosted installs the default transport rides the cloud
 * (platform-billed) `cadet` connection while presenting the upstream
 * provider's name (e.g. "anthropic"). A BYOK profile `{provider:
 * "anthropic"}` with no explicit `provider_connection` must route through
 * the user's own connection when one exists — reusing the default on a bare
 * name match silently bills managed credits for a BYOK-intent profile.
 */

let connectionRows: Array<Record<string, unknown>> = [];

function makeProvider__m12(name: string, onCall: () => void): Provider {
  return {
    name,
    async sendMessage(
      _messages: Message[],
      _options?: SendMessageOptions,
    ): Promise<ProviderResponse> {
      onCall();
      return {
        content: [{ type: "text", text: "ok" }],
        model: name,
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "end_turn",
      };
    },
  };
}

const PERSONAL_CONNECTION = {
  name: "anthropic-personal",
  provider: "anthropic",
  auth: { type: "api_key", credential: "credential/anthropic/api_key" },
};

beforeEach(() => {
  connectionRows = [];
  // Same provider name as the default transport; no provider_connection on
  // the profile — the cloud-install shape that must not silently reuse
  // the default transport.
  setConfig("llm", {
    default: {
      provider: "anthropic",
      model: "claude-opus-4-8",
      provider_connection: "cadet",
    },
    profiles: {
      byok: { provider: "anthropic", model: "claude-fable-5" },
    },
    callSites: {
      memoryRetrieval: { profile: "byok" },
    },
  });
});

describe("CallSiteRoutingProvider connection auto-resolve", () => {
  test("routes a connection-less same-provider profile through the user's own connection", async () => {
    connectionRows = [PERSONAL_CONNECTION];

    const calls = { default: 0, personal: 0 };
    const defaultProvider = makeProvider__m12("anthropic", () => {
      calls.default++;
    });
    const personalProvider = makeProvider__m12("anthropic", () => {
      calls.personal++;
    });

    const resolvedNames: string[] = [];
    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      async (connectionName: string) => {
        resolvedNames.push(connectionName);
        return connectionName === "anthropic-personal"
          ? personalProvider
          : null;
      },
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });

    expect(resolvedNames).toEqual(["anthropic-personal"]);
    expect(calls.personal).toBe(1);
    expect(calls.default).toBe(0);
  });

  test("reuses the default transport when no connection exists for the provider", async () => {
    connectionRows = [];

    const calls = { default: 0 };
    const defaultProvider = makeProvider__m12("anthropic", () => {
      calls.default++;
    });

    const resolvedNames: string[] = [];
    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      async (connectionName: string) => {
        resolvedNames.push(connectionName);
        return null;
      },
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });

    expect(resolvedNames).toEqual([]);
    expect(calls.default).toBe(1);
  });

  test("falls back to the default transport when the auto-resolved connection soft-fails", async () => {
    connectionRows = [PERSONAL_CONNECTION];

    const calls = { default: 0 };
    const defaultProvider = makeProvider__m12("anthropic", () => {
      calls.default++;
    });

    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      async () => null,
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });

    expect(calls.default).toBe(1);
  });
});

mock.module("./inference/connections.js", () => ({
  ...realConnections,
  listConnections: () => connectionRows,
}));
