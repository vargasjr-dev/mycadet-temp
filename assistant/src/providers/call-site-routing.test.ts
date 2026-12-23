import assert from "node:assert/strict";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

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
import {
  type ConnectionFixture as Connection,
  connectionRow,
} from "../__tests__/helpers/provider-connection.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { LLMSchema } from "../config/schemas/llm.js";
import { initializeDb } from "../persistence/db-init.js";
import {
  CallSiteRoutingProvider,
  wrapWithCallSiteRouting,
} from "./call-site-routing.js";
import * as realConnections from "./inference/connections.js";
import { RateLimitProvider } from "./ratelimit.js";
import * as registry from "./registry.js";
import { RetryProvider } from "./retry.js";
import { ConnectionResolutionError } from "./routing-identity.js";
import type {
  Message,
  Provider,
  ProviderResponse,
  SendMessageOptions,
} from "./types.js";
import { UsageTrackingProvider } from "./usage-tracking.js";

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
  test.each([
    "mainAgent",
    "heartbeatAgent",
    "memoryV2Consolidation",
    "memoryRetrospective",
    "compactionAgent",
  ] as const)(
    "%s uses the active BYOK connection and model when the Anthropic default has no key",
    async (callSite) => {
      setLlmConfig({
        default: {
          provider: "anthropic",
          provider_connection: "anthropic-personal",
        },
        activeProfile: "own-key",
        profiles: {
          "own-key": {
            provider: "openai",
            provider_connection: "house-openai",
            model: "gpt-5.4",
          },
        },
      });

      // Exercise both transport selection and the model sent to the adapter.
      const adapter = makeProvider("openai", (options) => {
        expect(options?.config?.model).toBe("gpt-5.4");
      });
      const routed = new CallSiteRoutingProvider(
        makeProvider("anthropic", () => {
          throw new Error("No Anthropic credential on this install");
        }),
        makeConnectionHook({ "house-openai": new RetryProvider(adapter) }),
      );
      const response = await routed.sendMessage(DUMMY_MESSAGES, {
        config: { callSite },
      });
      expect(response.actualProvider).toBe("openai");
    },
  );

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

describe("CallSiteRoutingProvider connection auto-resolve", () => {
  const personalConnection = connectionRow({
    name: "anthropic-personal",
    provider: "anthropic",
    auth: { type: "api_key", credential: "credential/anthropic/api_key" },
  });

  beforeEach(() => {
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

  afterEach(() => mock.restore());

  test("routes a connection-less same-provider profile through the user's own connection", async () => {
    spyOn(realConnections, "listConnections").mockReturnValue([
      personalConnection,
    ]);
    const calls = { default: 0, personal: 0 };
    const defaultProvider = makeProvider("anthropic", () => {
      calls.default++;
    });
    const personalProvider = makeProvider("anthropic", () => {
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
    spyOn(realConnections, "listConnections").mockReturnValue([]);

    const calls = { default: 0 };
    const defaultProvider = makeProvider("anthropic", () => {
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
    spyOn(realConnections, "listConnections").mockReturnValue([
      personalConnection,
    ]);
    const calls = { default: 0 };
    const defaultProvider = makeProvider("anthropic", () => {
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

/**
 * The production conversation provider is wrapped (CallSiteRouting → RateLimit
 * → Retry → UsageTracking → adapter). `Provider.countInputTokens` is optional,
 * so each wrapper must forward it or the capability is lost partway up the
 * chain and `/compact` silently falls back to the local estimate. These tests
 * pin the forwarding.
 */
function providerWithCount(): Provider {
  return {
    ...makeProvider("inner", () => {}),
    countInputTokens: async () => 4242,
  };
}
const wrappers: Array<[string, (inner: Provider) => Provider]> = [
  ["RetryProvider", (inner) => new RetryProvider(inner)],
  ["UsageTrackingProvider", (inner) => new UsageTrackingProvider(inner)],
  [
    "RateLimitProvider",
    (inner) => new RateLimitProvider(inner, { maxRequestsPerMinute: 0 }),
  ],
  [
    "CallSiteRoutingProvider",
    (inner) => new CallSiteRoutingProvider(inner, async () => null),
  ],
];

describe("countInputTokens forwarding through provider wrappers", () => {
  for (const [name, wrap] of wrappers) {
    test(`${name} forwards the count when the inner provider supports it`, async () => {
      const wrapped = wrap(providerWithCount());
      expect(typeof wrapped.countInputTokens).toBe("function");
      expect(
        await wrapped.countInputTokens!(DUMMY_MESSAGES, "sys", undefined),
      ).toBe(4242);
    });

    test(`${name} omits the count when the inner provider lacks it`, () => {
      const wrapped = wrap(makeProvider("inner", () => {}));
      expect(wrapped.countInputTokens).toBeUndefined();
    });
  }

  test("capability survives the full nested wrapper chain", () => {
    const chain = new CallSiteRoutingProvider(
      new RateLimitProvider(
        new RetryProvider(new UsageTrackingProvider(providerWithCount())),
        { maxRequestsPerMinute: 0 },
      ),
      async () => null,
    );
    expect(typeof chain.countInputTokens).toBe("function");
  });
});

// Provider-conforming stub. The `tag` field on the returned response lets
// the test assert which transport actually ran (the connection-bound stub
// vs the legacy registry stub vs the bare default), without leaning on
// reference equality.
interface TaggedResponse extends ProviderResponse {
  tag: string;
}
type FakeProviderStub = Provider & {
  tag: string;
  sendMessage: (
    ...args: Parameters<Provider["sendMessage"]>
  ) => Promise<TaggedResponse>;
};

const fakeConnections = new Map<string, Connection>();
const fakeProviders = new Map<string, FakeProviderStub>();
const resolveProviderCalls: Connection[] = [];
const sendMessageCalls: { tag: string }[] = [];

function makeFakeProvider(tag: string, providerName: string): FakeProviderStub {
  return {
    name: providerName,
    tag,
    sendMessage: async () => {
      sendMessageCalls.push({ tag });
      return {
        content: [{ type: "text", text: tag }],
        model: "test-model",
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "end_turn",
        tag,
      };
    },
  };
}

// Connection names that should make `resolveProviderFromConnection` throw —
// simulates a transient failure inside auth resolution (credential read,
// cloud-proxy context lookup) bubbling up from the inner registry call.
const connectionsThatThrowOnResolve = new Set<string>();

function registerConnection(
  c: Connection,
  providerStub: FakeProviderStub,
): void {
  fakeConnections.set(c.name, c);
  fakeProviders.set(`conn:${c.name}`, providerStub);
}

function reset(): void {
  resolveProviderCalls.length = 0;
  sendMessageCalls.length = 0;
  fakeConnections.clear();
  fakeProviders.clear();
  connectionsThatThrowOnResolve.clear();
  setConfig("llm", {});
}

// ProvidersConfig stub used by the wrapper helper. The connection-resolution
// helper passes it straight to `resolveProviderFromConnection`, which is
// stubbed in the suite setup.
const providersConfigStub = {
  llm: LLMSchema.parse({}),
  services: {
    inference: {},
    "image-generation": {
      mode: "managed" as const,
      provider: "openai",
      model: "gpt-image-1",
    },
    "web-search": { provider: "cadet" as const },
  },
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("CallSiteRoutingProvider honors provider_connection (satellite gate)", () => {
  beforeAll(async () => {
    await initializeDb();
  }, 30_000);
  beforeEach(() => {
    reset();
    spyOn(realConnections, "getConnection").mockImplementation((_db, name) => {
      const entry = fakeConnections.get(name);
      return entry ? connectionRow(entry) : null;
    });
    spyOn(registry, "resolveProviderFromConnection").mockImplementation(
      async (connection) => {
        resolveProviderCalls.push(connection);
        if (connectionsThatThrowOnResolve.has(connection.name)) {
          throw new Error(
            `simulated auth-resolution failure: ${connection.name}`,
          );
        }
        return fakeProviders.get(`conn:${connection.name}`) ?? null;
      },
    );
  });
  afterEach(() => mock.restore());

  test("provider_connection set + resolves cleanly → routes through that connection's auth", async () => {
    // Default = anthropic, but the rollup callSite is configured to use a
    // different profile that names a `provider_connection`.
    const defaultProvider = makeFakeProvider("default-anthropic", "anthropic");

    registerConnection(
      {
        name: "anthropic-managed",
        provider: "anthropic",
        auth: { type: "platform" },
      },
      makeFakeProvider("connection-managed", "anthropic"),
    );

    setLlmConfig({
      profiles: {
        "cloud-profile": {
          provider: "anthropic",
          provider_connection: "anthropic-managed",
          model: "claude-opus-4-7",
        },
      },
      callSites: {
        conversationTitle: { profile: "cloud-profile" },
      },
    });

    const wrapped = wrapWithCallSiteRouting(
      defaultProvider,
      providersConfigStub,
    );

    const response = await wrapped.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      { tools: [], config: { callSite: "conversationTitle" } },
    );

    // Hard gate #1: connection-resolution hook fired with the right name.
    expect(resolveProviderCalls.length).toBe(1);
    expect(resolveProviderCalls[0].name).toBe("anthropic-managed");
    expect(resolveProviderCalls[0].auth.type).toBe("platform");

    // Hard gate #2: the actual transport that ran was the connection-bound
    // stub, NOT the default.
    expect(sendMessageCalls.length).toBe(1);
    expect(sendMessageCalls[0].tag).toBe("connection-managed");
    expect(response).toHaveProperty("tag", "connection-managed");
  });

  test("connection unset + profile.provider matches default → reuses default (no resolution work)", async () => {
    // The lenient path. A profile whose provider matches the default's name
    // but doesn't (yet) carry a provider_connection should NOT throw — the
    // default IS the connection-aware route in that case.
    const defaultProvider = makeFakeProvider("default-anthropic", "anthropic");

    setLlmConfig({
      profiles: {
        "anthropic-bare": {
          provider: "anthropic",
          model: "claude-opus-4-7",
          // no provider_connection — but provider matches default's name
        },
      },
      callSites: {
        memoryRetrieval: { profile: "anthropic-bare" },
      },
    });

    const wrapped = wrapWithCallSiteRouting(
      defaultProvider,
      providersConfigStub,
    );

    await wrapped.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      { tools: [], config: { callSite: "memoryRetrieval" } },
    );

    // No connection lookup attempted at all.
    expect(resolveProviderCalls.length).toBe(0);
    // Default ran the call.
    expect(sendMessageCalls.length).toBe(1);
    expect(sendMessageCalls[0].tag).toBe("default-anthropic");
  });

  test("connection unset + profile.provider differs from default → throws ConnectionResolutionError(missing_connection)", async () => {
    // Alternate-provider routing requires a connection. Without one,
    // misconfigurations throw rather than silently dispatching to a
    // mismatched backend.
    const defaultProvider = makeFakeProvider("default-anthropic", "anthropic");

    setLlmConfig({
      profiles: {
        "openai-profile": {
          provider: "openai",
          model: "gpt-5.4",
          // No provider_connection — alternate-provider routing demands
          // one; this profile is expected to throw
          // `ConnectionResolutionError(missing_connection)`.
        },
      },
      callSites: {
        memoryRetrieval: { profile: "openai-profile" },
      },
    });

    const wrapped = wrapWithCallSiteRouting(
      defaultProvider,
      providersConfigStub,
    );

    let caught: unknown;
    try {
      await wrapped.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        { tools: [], config: { callSite: "memoryRetrieval" } },
      );
    } catch (err) {
      caught = err;
    }

    assert(
      caught instanceof ConnectionResolutionError,
      "Expected ConnectionResolutionError",
    );
    expect(caught.reason).toBe("missing_connection");
    // Connection-resolution hook MUST NOT have fired — threw before.
    expect(resolveProviderCalls.length).toBe(0);
    // Default's transport was never invoked either.
    expect(sendMessageCalls.length).toBe(0);
  });

  test("provider_connection set but unknown → throws ConnectionResolutionError(not_found)", async () => {
    const defaultProvider = makeFakeProvider("default-anthropic", "anthropic");

    setLlmConfig({
      profiles: {
        broken: {
          provider: "anthropic",
          provider_connection: "does-not-exist",
          model: "claude-opus-4-7",
        },
      },
      callSites: {
        conversationTitle: { profile: "broken" },
      },
    });

    const wrapped = wrapWithCallSiteRouting(
      defaultProvider,
      providersConfigStub,
    );

    let caught: unknown;
    try {
      await wrapped.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        { tools: [], config: { callSite: "conversationTitle" } },
      );
    } catch (err) {
      caught = err;
    }

    assert(
      caught instanceof ConnectionResolutionError,
      "Expected ConnectionResolutionError",
    );
    expect(caught.reason).toBe("not_found");
    expect(caught.connectionName).toBe("does-not-exist");
    // Resolver was never reached (connection lookup returned null).
    expect(resolveProviderCalls.length).toBe(0);
    expect(sendMessageCalls.length).toBe(0);
  });

  test("provider/connection mismatch → throws ConnectionResolutionError(provider_mismatch)", async () => {
    // Misconfiguration: profile says provider=openai but provider_connection
    // points at an anthropic row. Connection validation throws
    // `ConnectionResolutionError(provider_mismatch)` so OpenAI traffic
    // never dispatches to an Anthropic backend.
    const defaultProvider = makeFakeProvider("default-anthropic", "anthropic");

    registerConnection(
      {
        name: "anthropic-managed",
        provider: "anthropic",
        auth: { type: "platform" },
      },
      // Stub registered but should NEVER run — the mismatch check throws
      // before `resolveProviderFromConnection` is called.
      makeFakeProvider("WRONG-connection-anthropic", "anthropic"),
    );

    setLlmConfig({
      profiles: {
        mismatched: {
          provider: "openai",
          // ↑ profile says openai
          provider_connection: "anthropic-managed",
          // ↑ but connection is anthropic — mismatch
          model: "gpt-5.4",
        },
      },
      callSites: {
        conversationTitle: { profile: "mismatched" },
      },
    });

    const wrapped = wrapWithCallSiteRouting(
      defaultProvider,
      providersConfigStub,
    );

    let caught: unknown;
    try {
      await wrapped.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        { tools: [], config: { callSite: "conversationTitle" } },
      );
    } catch (err) {
      caught = err;
    }

    assert(
      caught instanceof ConnectionResolutionError,
      "Expected ConnectionResolutionError",
    );
    expect(caught.reason).toBe("provider_mismatch");
    expect(caught.connectionName).toBe("anthropic-managed");
    // Resolver was never reached (mismatch check fires first).
    expect(resolveProviderCalls.length).toBe(0);
    expect(sendMessageCalls.length).toBe(0);
  });

  test("transient auth-resolution failure → falls back to default (graceful per-call degradation)", async () => {
    // Simulates a transient error inside `resolveProviderFromConnection`
    // (e.g. a credential read fails, or cloud-proxy context lookup
    // throws). The connection-resolution helper catches transient throws
    // and returns null. The wrapper then falls back to the default
    // Provider so a credential blip does not take inference offline.
    const defaultProvider = makeFakeProvider("default-anthropic", "anthropic");

    registerConnection(
      {
        name: "flaky-managed",
        provider: "anthropic",
        auth: { type: "platform" },
      },
      // Provider stub IS registered, but the resolve will throw before
      // reaching it. The test asserts the throw is caught.
      makeFakeProvider("WOULD-BE-connection", "anthropic"),
    );
    connectionsThatThrowOnResolve.add("flaky-managed");

    setLlmConfig({
      profiles: {
        flaky: {
          provider: "anthropic",
          provider_connection: "flaky-managed",
          model: "claude-opus-4-7",
        },
      },
      callSites: {
        conversationTitle: { profile: "flaky" },
      },
    });

    const wrapped = wrapWithCallSiteRouting(
      defaultProvider,
      providersConfigStub,
    );

    // This MUST NOT throw — the resolve failure is contained.
    await wrapped.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      { tools: [], config: { callSite: "conversationTitle" } },
    );

    // The resolver DID fire (we got past the connection lookup + validation).
    expect(resolveProviderCalls.length).toBe(1);
    expect(resolveProviderCalls[0].name).toBe("flaky-managed");
    // Helper caught the throw and returned null → wrapper fell back to
    // default for graceful per-call degradation.
    expect(sendMessageCalls.length).toBe(1);
    expect(sendMessageCalls[0].tag).toBe("default-anthropic");
  });

  test("call without a callSite goes straight to the default provider — no hook, no registry lookup", async () => {
    const defaultProvider = makeFakeProvider("default-anthropic", "anthropic");

    // Note: legacy registry has nothing — if the wrapper tries to consult
    // it, the test will throw. Bare-default path proves the short-circuit.

    setLlmConfig({});

    const wrapped = wrapWithCallSiteRouting(
      defaultProvider,
      providersConfigStub,
    );

    await wrapped.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      { tools: [] },
    );

    expect(resolveProviderCalls.length).toBe(0);
    expect(sendMessageCalls.length).toBe(1);
    expect(sendMessageCalls[0].tag).toBe("default-anthropic");
  });
});
