/**
 * Verifies that `config.overrideProfile` on `SendMessageOptions` plumbs an
 * ad-hoc profile through both the `RetryProvider` normalization step (which
 * resolves model/maxTokens/effort/etc.) and the `CallSiteRoutingProvider`
 * provider-selection step.
 *
 * The end-to-end contract: a caller setting
 * `config.overrideProfile = "fast"` on a single send must see the request
 * land on the profile's provider with the profile's model — without
 * modifying the workspace's `activeProfile` or any call-site entry. This
 * makes per-conversation pinned profiles (PR 6+) work.
 */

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

import {
  type ConnectionFixture,
  connectionRow,
} from "../__tests__/helpers/provider-connection.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { getConfig } from "../config/loader.js";
import { initializeDb } from "../persistence/db-init.js";
import { ProviderError } from "../util/errors.js";
// These suites exercise override-profile PLUMBING through legacy-shaped
// fixtures (llm.default-centric, no defaultProvider). Pinned to the
// flag-off cascade; override-or-default resolution semantics are pinned by
// llm-resolver-override-or-default.test.ts and the inference-profile loop
// suite.
import { CallSiteRoutingProvider } from "./call-site-routing.js";
import { tryResolveProviderForConnectionName } from "./connection-resolution.js";
import * as connections from "./inference/connections.js";
import {
  CallSiteConfiguredProvider,
  getConfiguredProvider,
} from "./provider-send-message.js";
import * as registry from "./registry.js";
import { RetryProvider } from "./retry.js";
import { ConnectionResolutionError } from "./routing-identity.js";
import { resolveRoutingIdentity } from "./routing-identity.js";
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

// Seed `llm` into the real workspace config; the loader schema-merges the
// raw partial over defaults exactly as `LLMSchema.parse` did for the mock.
function setLlmConfig(raw: unknown): void {
  setConfig("llm", raw);
}

beforeEach(() => {
  setLlmConfig({});
});

describe("SendMessageOptions.config.overrideProfile", () => {
  test("CallSiteConfiguredProvider injects the resolving call site when callers omit it", async () => {
    let captured: SendMessageOptions | undefined;
    const inner: Provider = {
      name: "anthropic",
      async sendMessage(
        _messages: Message[],
        options?: SendMessageOptions,
      ): Promise<ProviderResponse> {
        captured = options;
        return makeResponse("anthropic");
      },
    };

    const provider = new CallSiteConfiguredProvider(inner, "mainAgent");
    await provider.sendMessage(DUMMY_MESSAGES, {
      config: { model: "claude-opus-4-7" },
    });

    expect(captured?.config).toMatchObject({
      callSite: "mainAgent",
      model: "claude-opus-4-7",
    });
  });

  test("CallSiteConfiguredProvider preserves explicit per-call call sites", async () => {
    let captured: SendMessageOptions | undefined;
    const inner: Provider = {
      name: "anthropic",
      async sendMessage(
        _messages: Message[],
        options?: SendMessageOptions,
      ): Promise<ProviderResponse> {
        captured = options;
        return makeResponse("anthropic");
      },
    };

    const provider = new CallSiteConfiguredProvider(inner, "mainAgent");
    await provider.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "conversationTitle" },
    });

    expect(captured?.config?.callSite).toBe("conversationTitle");
  });

  test("CallSiteConfiguredProvider forwards its stored overrideProfile when the caller sets callSite", async () => {
    let captured: SendMessageOptions | undefined;
    const inner: Provider = {
      name: "anthropic",
      async sendMessage(
        _messages: Message[],
        options?: SendMessageOptions,
      ): Promise<ProviderResponse> {
        captured = options;
        return makeResponse("anthropic");
      },
    };

    const provider = new CallSiteConfiguredProvider(
      inner,
      "inference",
      "byok-sonnet",
    );
    await provider.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "inference" },
    });

    // Naming a call site must not opt the caller out of profile propagation:
    // the two fields are independent, and downstream resolution reads the
    // override off the config it is handed.
    expect(captured?.config?.overrideProfile).toBe("byok-sonnet");
  });

  test("a profile-pinned send resolves the profile's model, not the call-site default", async () => {
    setLlmConfig({
      profiles: {
        "balanced-together": {
          provider: "together",
          model: "moonshotai/Kimi-K2-Instruct",
        },
      },
    });

    let captured: Record<string, unknown> | undefined;
    const inner: Provider = {
      name: "together",
      async sendMessage(
        _messages: Message[],
        options?: SendMessageOptions,
      ): Promise<ProviderResponse> {
        captured = options?.config;
        return makeResponse("together");
      },
    };

    const provider = new CallSiteConfiguredProvider(
      new RetryProvider(inner),
      "inference",
      "balanced-together",
    );
    await provider.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "inference" },
    });

    // Losing the override strands a Together connection on the `inference`
    // call-site default (`cost-optimized`), whose model is a Fireworks id —
    // the provider half stays correct, so the upstream 400 names a model the
    // caller never chose.
    expect(captured?.model).toBe("moonshotai/Kimi-K2-Instruct");
  });

  test("RetryProvider resolves model from named profile when overrideProfile is set", async () => {
    setLlmConfig({
      profiles: {
        fast: { provider: "anthropic", model: "claude-haiku-4-5-20251001" },
      },
    });

    let captured: Record<string, unknown> | undefined;
    const inner: Provider = {
      name: "anthropic",
      async sendMessage(
        _messages: Message[],
        options?: SendMessageOptions,
      ): Promise<ProviderResponse> {
        captured = options?.config;
        return makeResponse("anthropic");
      },
    };

    const provider = new RetryProvider(inner);
    await provider.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent", overrideProfile: "fast" },
    });

    // The override profile wins resolution, so its model is what lands on
    // the wire config.
    expect(captured?.model).toBe("claude-haiku-4-5-20251001");
    // `overrideProfile` is a routing key — it must not leak to the provider.
    expect(captured?.overrideProfile).toBeUndefined();
    // `callSite` is also stripped post-resolve.
    expect(captured?.callSite).toBeUndefined();
  });

  test("CallSiteRoutingProvider switches transport when overrideProfile changes the provider (via provider_connection)", async () => {
    setLlmConfig({
      profiles: {
        fast: {
          provider: "openai",
          provider_connection: "openai-conn",
          model: "gpt-5.4",
        },
      },
    });

    const calls = { default: 0, alt: 0 };
    const defaultProvider: Provider = {
      name: "anthropic",
      async sendMessage() {
        calls.default++;
        return makeResponse("anthropic");
      },
    };
    const altProvider: Provider = {
      name: "openai",
      async sendMessage() {
        calls.alt++;
        return makeResponse("openai");
      },
    };

    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      async (connectionName) =>
        connectionName === "openai-conn" ? altProvider : null,
    );

    const response = await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent", overrideProfile: "fast" },
    });

    expect(calls.default).toBe(0);
    expect(calls.alt).toBe(1);
    expect(response.model).toBe("openai");
  });

  test("CallSiteRoutingProvider attributes provider errors to the actual resolved connection", async () => {
    setLlmConfig({
      profiles: {
        fast: {
          provider: "openai",
          provider_connection: "openai-conn",
          model: "gpt-5.4",
        },
      },
    });

    const providerError = new ProviderError(
      "OpenAI API error (429): Too many requests",
      "openai",
      429,
      { reason: "rate_limited" },
    );
    const defaultProvider = makeThrowingProvider(
      "anthropic",
      new Error("default provider should not be called"),
    );
    const altProvider = makeThrowingProvider("openai", providerError);
    altProvider.routeAttribution = {
      connectionName: "openai-recovered",
      isCloudRoute: false,
    };
    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      async (connectionName) =>
        connectionName === "openai-conn" ? altProvider : null,
      { connectionName: "cadet", isCloudRoute: true },
    );

    await expect(
      wrapped.sendMessage(DUMMY_MESSAGES, {
        config: { callSite: "mainAgent", overrideProfile: "fast" },
      }),
    ).rejects.toBe(providerError);
    expect(providerError.routeAttribution).toEqual({
      connectionName: "openai-recovered",
      profileName: "fast",
      isCloudRoute: false,
    });
  });

  test("CallSiteRoutingProvider attributes soft fallback errors to the actual default connection", async () => {
    setLlmConfig({
      profiles: {
        fast: {
          provider: "openai",
          provider_connection: "openai-conn",
          model: "gpt-5.4",
        },
      },
    });

    const providerError = new ProviderError(
      "Anthropic API error (429): Too many requests",
      "anthropic",
      429,
      { reason: "rate_limited" },
    );
    const defaultProvider = makeThrowingProvider("anthropic", providerError);
    defaultProvider.routeAttribution = {
      connectionName: "anthropic-default",
      isCloudRoute: false,
    };
    const wrapped = new CallSiteRoutingProvider(
      defaultProvider,
      async () => null,
      defaultProvider.routeAttribution,
    );

    await expect(
      wrapped.sendMessage(DUMMY_MESSAGES, {
        config: { callSite: "mainAgent", overrideProfile: "fast" },
      }),
    ).rejects.toBe(providerError);
    expect(providerError.routeAttribution).toEqual({
      connectionName: "anthropic-default",
      profileName: "fast",
      isCloudRoute: false,
    });
  });

  test("missing overrideProfile name silently falls through to base resolution", async () => {
    setLlmConfig({
      // The call-site tweak applies last in resolution, so it pins the model
      // base resolution lands on when the override name doesn't resolve.
      callSites: {
        mainAgent: { provider: "anthropic", model: "claude-opus-4-7" },
      },
      profiles: {
        fast: { provider: "anthropic", model: "claude-haiku-4-5-20251001" },
      },
    });

    let captured: Record<string, unknown> | undefined;
    const inner: Provider = {
      name: "anthropic",
      async sendMessage(
        _messages: Message[],
        options?: SendMessageOptions,
      ): Promise<ProviderResponse> {
        captured = options?.config;
        return makeResponse("anthropic");
      },
    };

    const provider = new RetryProvider(inner);
    await provider.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent", overrideProfile: "does-not-exist" },
    });

    // Falls through to base resolution (call-site tweak applied over the
    // default winner) since the named profile isn't found.
    expect(captured?.model).toBe("claude-opus-4-7");
  });

  test("absent overrideProfile leaves prior resolution behavior intact", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: { provider: "anthropic", model: "claude-opus-4-7" },
      },
      profiles: {
        fast: { provider: "anthropic", model: "claude-haiku-4-5-20251001" },
      },
    });

    let captured: Record<string, unknown> | undefined;
    const inner: Provider = {
      name: "anthropic",
      async sendMessage(
        _messages: Message[],
        options?: SendMessageOptions,
      ): Promise<ProviderResponse> {
        captured = options?.config;
        return makeResponse("anthropic");
      },
    };

    const provider = new RetryProvider(inner);
    await provider.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    expect(captured?.model).toBe("claude-opus-4-7");
  });

  test("overrideProfile is stripped even when callSite is absent", async () => {
    let captured: Record<string, unknown> | undefined;
    const inner: Provider = {
      name: "anthropic",
      async sendMessage(
        _messages: Message[],
        options?: SendMessageOptions,
      ): Promise<ProviderResponse> {
        captured = options?.config;
        return makeResponse("anthropic");
      },
    };

    const provider = new RetryProvider(inner);
    await provider.sendMessage(DUMMY_MESSAGES, {
      config: { overrideProfile: "fast" },
    });

    // `overrideProfile` must never leak as a wire-format field, even when no
    // callSite is set (the resolver never runs, but the leak guard still
    // applies).
    expect(captured?.overrideProfile).toBeUndefined();
  });
});

function makeThrowingProvider(name: string, error: Error): Provider {
  return {
    name,
    async sendMessage(): Promise<ProviderResponse> {
      throw error;
    },
  };
}

describe("SendMessageOptions.config.forceOverrideProfile", () => {
  test("CallSiteConfiguredProvider forwards forceOverrideProfile into the send config", async () => {
    let captured: SendMessageOptions | undefined;
    const inner: Provider = {
      name: "anthropic",
      async sendMessage(
        _messages: Message[],
        options?: SendMessageOptions,
      ): Promise<ProviderResponse> {
        captured = options;
        return makeResponse("anthropic");
      },
    };

    const provider = new CallSiteConfiguredProvider(
      inner,
      "inference",
      "strong",
      true,
    );
    await provider.sendMessage(DUMMY_MESSAGES, {});

    expect(captured?.config).toMatchObject({
      callSite: "inference",
      overrideProfile: "strong",
      forceOverrideProfile: true,
    });
  });

  test("the override profile outranks a call-site profile pin, forced or not", async () => {
    // The advisor scenario in miniature: the `inference` call site is pinned
    // to a cheap profile, but a caller supplies a stronger profile for its
    // own send. Under single-winner resolution the override sits at the top
    // of the selection chain for every call site, so it wins with or without
    // `forceOverrideProfile` (the flag is a no-op kept for API compat).
    setLlmConfig({
      profiles: {
        cheap: { provider: "anthropic", model: "claude-haiku-4-5-20251001" },
        strong: { provider: "anthropic", model: "claude-opus-4-8" },
      },
      callSites: { inference: { profile: "cheap" } },
    });

    const send = async (force: boolean) => {
      let captured: Record<string, unknown> | undefined;
      const inner: Provider = {
        name: "anthropic",
        async sendMessage(
          _messages: Message[],
          options?: SendMessageOptions,
        ): Promise<ProviderResponse> {
          captured = options?.config;
          return makeResponse("anthropic");
        },
      };
      const provider = new RetryProvider(inner);
      await provider.sendMessage(DUMMY_MESSAGES, {
        config: {
          callSite: "inference",
          overrideProfile: "strong",
          ...(force ? { forceOverrideProfile: true } : {}),
        },
      });
      return captured;
    };

    // Without the flag, the override (`strong`) already wins over the
    // call-site pin (`cheap`).
    expect((await send(false))?.model).toBe("claude-opus-4-8");

    // With the flag, the result is identical — forcing changes nothing.
    const forced = await send(true);
    expect(forced?.model).toBe("claude-opus-4-8");
    // The routing keys are stripped before the provider wire request.
    expect(forced?.overrideProfile).toBeUndefined();
    expect(forced?.forceOverrideProfile).toBeUndefined();
  });
});

describe("connection dispatch", () => {
  const resolveProviderCalls: ConnectionFixture[] = [];
  const resolveProviderOpts: { providerOverride?: string }[] = [];

  // Each connection name maps to a distinct fake Provider instance. Returning
  // distinguishable instances lets the test assert that two profiles with
  // different connections route to different providers.
  const fakeProviders = new Map<string, { name: string; tag: string }>();

  // Connection registry the mocked `getConnection` reads from.
  const fakeConnections = new Map<string, ConnectionFixture>();

  function registerConnection(
    c: ConnectionFixture,
    providerStub: { name: string; tag: string },
  ): void {
    fakeConnections.set(c.name, c);
    fakeProviders.set(`conn:${c.name}`, providerStub);
  }

  beforeAll(async () => {
    await initializeDb();
  }, 30_000);
  beforeEach(() => {
    resolveProviderCalls.length = 0;
    resolveProviderOpts.length = 0;
    fakeConnections.clear();
    fakeProviders.clear();
    spyOn(connections, "getConnection").mockImplementation((_db, name) => {
      const c = fakeConnections.get(name);
      return c ? connectionRow(c) : null;
    });
    spyOn(connections, "listConnections").mockImplementation((_db, filter) =>
      Array.from(fakeConnections.values())
        .filter((c) => !filter?.provider || c.provider === filter.provider)
        .map(connectionRow),
    );
    spyOn(registry, "initializeProviders").mockResolvedValue(undefined);
    spyOn(registry, "listProviders").mockImplementation(() =>
      Array.from(fakeProviders.keys()),
    );
    spyOn(registry, "getProvider").mockImplementation((name) => {
      throw new Error(`legacy getProvider should not be called: ${name}`);
    });
    spyOn(registry, "resolveProviderFromConnection").mockImplementation(
      async (connection, _config, opts) => {
        resolveProviderCalls.push(connection);
        resolveProviderOpts.push(opts ?? {});
        const stub = fakeProviders.get(`conn:${connection.name}`);
        return stub
          ? { ...stub, sendMessage: async () => makeResponse(stub.name) }
          : null;
      },
    );
  });
  afterEach(() => mock.restore());

  describe("dispatch through provider_connection", () => {
    test("two profiles, same provider, different connections → resolver called twice with the right connection each time", async () => {
      // Same underlying provider impl, two distinguishable connection-bound
      // Provider stubs.
      registerConnection(
        {
          name: "anthropic-managed",
          provider: "anthropic",
          auth: { type: "platform" },
        },
        { name: "anthropic", tag: "managed-stub" },
      );
      registerConnection(
        {
          name: "anthropic-personal",
          provider: "anthropic",
          auth: {
            type: "api_key",
            credential: "credential/test/anthropic",
          },
        },
        { name: "anthropic", tag: "personal-stub" },
      );

      setLlmConfig({
        profiles: {
          "anthropic-cloud-profile": {
            provider: "anthropic",
            provider_connection: "anthropic-managed",
            model: "claude-opus-4-7",
          },
          "anthropic-personal-profile": {
            provider: "anthropic",
            provider_connection: "anthropic-personal",
            model: "claude-opus-4-7",
          },
        },
      });

      const managedResult = await getConfiguredProvider("mainAgent", {
        overrideProfile: "anthropic-cloud-profile",
      });
      const personalResult = await getConfiguredProvider("mainAgent", {
        overrideProfile: "anthropic-personal-profile",
      });

      // Hard gate #1: the resolver was called — at all.
      expect(resolveProviderCalls.length).toBe(2);

      // Hard gate #2: each call received the right connection by name.
      expect(resolveProviderCalls[0].name).toBe("anthropic-managed");
      expect(resolveProviderCalls[1].name).toBe("anthropic-personal");

      // Hard gate #3: the auth bundle on the connection matches what we'd
      // expect at adapter-call time. Different auth types per profile = mix-
      // and-match works.
      expect(resolveProviderCalls[0].auth.type).toBe("platform");
      expect(resolveProviderCalls[1].auth).toEqual({
        type: "api_key",
        credential: "credential/test/anthropic",
      });

      // Sanity: dispatch returned non-null for both.
      expect(managedResult).not.toBeNull();
      expect(personalResult).not.toBeNull();
    });

    test("profile WITHOUT provider_connection returns null (graceful fallback)", async () => {
      setLlmConfig({
        profiles: {
          "legacy-profile": {
            provider: "anthropic",
            model: "claude-opus-4-7",
            // no provider_connection — boot-time backfill is expected to
            // populate this in production. When unset, the per-callsite
            // resolver returns null so callsites with deterministic
            // fallbacks (invite instructions, telegram resolution, etc.)
            // keep working. Hard config errors (lookup failed, mismatch)
            // still throw via tryResolveProviderForConnectionName.
          },
        },
      });

      const result = await getConfiguredProvider("mainAgent", {
        overrideProfile: "legacy-profile",
      });

      expect(result).toBeNull();
      // Resolver must NOT have been called — short-circuited before reaching it.
      expect(resolveProviderCalls.length).toBe(0);
    });

    test("provider_connection set but unknown → throws ConnectionResolutionError(not_found)", async () => {
      // No connection registered — the dispatcher should throw with reason
      // 'not_found' rather than falling through to a legacy lookup.
      setLlmConfig({
        profiles: {
          broken: {
            provider: "anthropic",
            provider_connection: "does-not-exist",
            model: "claude-opus-4-7",
          },
        },
      });

      let caught: unknown;
      try {
        await getConfiguredProvider("mainAgent", { overrideProfile: "broken" });
      } catch (err) {
        caught = err;
      }

      assert(
        caught instanceof ConnectionResolutionError,
        "Expected ConnectionResolutionError",
      );
      expect(caught.reason).toBe("not_found");
      expect(caught.connectionName).toBe("does-not-exist");
      // Resolver was NOT called (lookup failed before reaching it).
      expect(resolveProviderCalls.length).toBe(0);
    });

    test("provider_connection set, connection found, but resolver returns null → returns null (soft credential failure)", async () => {
      // Connection exists but resolver returns null (e.g., missing credential).
      fakeConnections.set("anthropic-broken-personal", {
        name: "anthropic-broken-personal",
        provider: "anthropic",
        auth: { type: "api_key", credential: "credential/missing" },
      });
      // Intentionally do NOT register a fakeProviders entry for
      // `conn:anthropic-broken-personal` — resolver returns null.

      setLlmConfig({
        profiles: {
          "broken-creds": {
            provider: "anthropic",
            provider_connection: "anthropic-broken-personal",
            model: "claude-opus-4-7",
          },
        },
      });

      const result = await getConfiguredProvider("mainAgent", {
        overrideProfile: "broken-creds",
      });

      // Resolver WAS called — but returned null. No legacy fallback.
      expect(resolveProviderCalls.length).toBe(1);
      expect(resolveProviderCalls[0].name).toBe("anthropic-broken-personal");
      // Soft credential failure → null result. Satellite callers handle null
      // however they want (rollup producer skips, others throw a domain-
      // specific error).
      expect(result).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // Routing identities ("cadet"/"chatgpt") — resolution-unit coverage plus
  // config-driven dispatch through the real loader.
  // ---------------------------------------------------------------------------

  describe("routing identities", () => {
    test("a stored cadet profile dispatches end-to-end through the real config loader", async () => {
      registerConnection(
        { name: "cadet", provider: "cadet", auth: { type: "platform" } },
        { name: "anthropic", tag: "managed-stub" },
      );
      setLlmConfig({
        profiles: {
          managed: { provider: "cadet", model: "claude-opus-4-8" },
        },
      });

      const result = await getConfiguredProvider("mainAgent", {
        overrideProfile: "managed",
      });

      expect(result).not.toBeNull();
      expect(resolveProviderCalls.length).toBe(1);
      expect(resolveProviderCalls[0]?.name).toBe("cadet");
      expect(resolveProviderOpts[0]?.providerOverride).toBe("anthropic");
    });

    test("a stored cadet profile with the hosted glm model dispatches through the fireworks upstream", async () => {
      registerConnection(
        { name: "cadet", provider: "cadet", auth: { type: "platform" } },
        { name: "fireworks", tag: "managed-stub" },
      );
      setLlmConfig({
        profiles: {
          managed: {
            provider: "cadet",
            model: "accounts/fireworks/models/glm-5p3-flash",
          },
        },
      });

      const result = await getConfiguredProvider("mainAgent", {
        overrideProfile: "managed",
      });

      expect(result).not.toBeNull();
      expect(resolveProviderCalls[0]?.name).toBe("cadet");
      expect(resolveProviderOpts[0]?.providerOverride).toBe("fireworks");
    });

    test("a stored chatgpt profile dispatches end-to-end through the real config loader", async () => {
      registerConnection(
        {
          name: "chatgpt-subscription",
          provider: "openai",
          auth: {
            type: "oauth_subscription",
            credential: "credential/chatgpt/access_token",
          },
        },
        { name: "openai", tag: "subscription-stub" },
      );
      setLlmConfig({
        profiles: {
          subscription: { provider: "chatgpt", model: "gpt-5.5" },
        },
      });

      const result = await getConfiguredProvider("mainAgent", {
        overrideProfile: "subscription",
      });

      expect(result).not.toBeNull();
      expect(resolveProviderCalls.length).toBe(1);
      expect(resolveProviderCalls[0]?.name).toBe("chatgpt-subscription");
    });

    test("resolveRoutingIdentity derives the cadet upstream from the model", () => {
      expect(resolveRoutingIdentity("cadet", "claude-opus-4-8")).toEqual({
        connectionName: "cadet",
        expectedProvider: "anthropic",
      });
      expect(
        resolveRoutingIdentity("cadet", "accounts/fireworks/models/glm-5p3"),
      ).toEqual({ connectionName: "cadet", expectedProvider: "fireworks" });
      expect(
        resolveRoutingIdentity(
          "cadet",
          "accounts/fireworks/models/glm-5p3-flash",
        ),
      ).toEqual({
        connectionName: "cadet",
        expectedProvider: "fireworks",
      });
    });

    test("resolveRoutingIdentity throws loudly for an unroutable cadet model", () => {
      expect(() => resolveRoutingIdentity("cadet", "not-a-real-model")).toThrow(
        ConnectionResolutionError,
      );
      try {
        resolveRoutingIdentity("cadet", "not-a-real-model");
      } catch (err) {
        expect(err).toHaveProperty("reason", "unroutable_managed_model");
      }
    });

    test("resolveRoutingIdentity maps chatgpt to the subscription row with an openai upstream", () => {
      expect(resolveRoutingIdentity("chatgpt", "gpt-5.5")).toEqual({
        connectionName: "chatgpt-subscription",
        expectedProvider: "openai",
      });
    });

    test("resolveRoutingIdentity rejects non-Codex models on the chatgpt route", () => {
      expect(() => resolveRoutingIdentity("chatgpt", "gpt-5")).toThrow(
        ConnectionResolutionError,
      );
      try {
        resolveRoutingIdentity("chatgpt", "gpt-5");
      } catch (err) {
        expect(err).toHaveProperty("reason", "model_incompatible");
      }
    });

    test("resolveRoutingIdentity passes real providers through untouched", () => {
      expect(resolveRoutingIdentity("anthropic", "claude-opus-4-8")).toBeNull();
      expect(resolveRoutingIdentity(undefined, "claude-opus-4-8")).toBeNull();
    });

    test("cadet identity resolves through the canonical row with the derived upstream override", async () => {
      fakeConnections.set("cadet", {
        name: "cadet",
        provider: "cadet",
        auth: { type: "platform" },
      });
      fakeProviders.set("conn:cadet", { name: "anthropic", tag: "managed" });

      const provider = await tryResolveProviderForConnectionName(
        "ignored-stale-name",
        getConfig(),
        "cadet",
        "claude-opus-4-8",
      );

      expect(provider).toMatchObject({
        name: "anthropic",
        tag: "managed",
        routeAttribution: {
          connectionName: "cadet",
          isCloudRoute: true,
        },
      });
      expect(resolveProviderCalls[0]?.name).toBe("cadet");
      expect(resolveProviderOpts[0]?.providerOverride).toBe("anthropic");
    });

    test("chatgpt identity resolves the subscription row by name with an openai override", async () => {
      fakeConnections.set("chatgpt-subscription", {
        name: "chatgpt-subscription",
        provider: "openai",
        auth: {
          type: "oauth_subscription",
          credential: "credential/chatgpt/access_token",
        },
      });
      fakeProviders.set("conn:chatgpt-subscription", {
        name: "openai",
        tag: "subscription",
      });

      const provider = await tryResolveProviderForConnectionName(
        "ignored",
        getConfig(),
        "chatgpt",
        "gpt-5.5",
      );

      expect(provider).toMatchObject({
        name: "openai",
        tag: "subscription",
        routeAttribution: {
          connectionName: "chatgpt-subscription",
          isCloudRoute: false,
        },
      });
      expect(resolveProviderCalls[0]?.name).toBe("chatgpt-subscription");
      // A pre-migration row carries provider "openai": no override needed, the
      // adapter resolves from the row.
      expect(resolveProviderCalls[0]?.provider).toBe("openai");
    });

    test("a chatgpt-identity subscription row dispatches with an openai override", async () => {
      // Migration 366 stamps the row with the "chatgpt" identity; the identity
      // must never reach adapter construction, so dispatch threads the openai
      // upstream as providerOverride, mirroring the cadet sentinel.
      fakeConnections.set("chatgpt-subscription", {
        name: "chatgpt-subscription",
        provider: "chatgpt",
        auth: {
          type: "oauth_subscription",
          credential: "credential/chatgpt/access_token",
        },
      });
      fakeProviders.set("conn:chatgpt-subscription", {
        name: "openai",
        tag: "subscription",
      });

      const provider = await tryResolveProviderForConnectionName(
        "ignored",
        getConfig(),
        "chatgpt",
        "gpt-5.5",
      );

      expect(provider?.routeAttribution).toEqual({
        connectionName: "chatgpt-subscription",
        isCloudRoute: false,
      });
      expect(resolveProviderCalls[0]?.name).toBe("chatgpt-subscription");
      expect(resolveProviderOpts[0]?.providerOverride).toBe("openai");
    });

    // A second managed row is creatable under any non-reserved name: only the
    // canonical name is refused at the create route, and `provider: "cadet"`
    // derives platform auth. Managed-ness is the row, never its name.
    test("a cloud row under a non-canonical name carries cloud route attribution", async () => {
      fakeConnections.set("managed-openai", {
        name: "managed-openai",
        provider: "cadet",
        auth: { type: "platform" },
      });
      fakeProviders.set("conn:managed-openai", {
        name: "openai",
        tag: "managed",
      });

      const provider = await tryResolveProviderForConnectionName(
        "managed-openai",
        getConfig(),
        "openai",
        "gpt-5.5",
      );

      expect(provider?.routeAttribution).toEqual({
        connectionName: "managed-openai",
        isCloudRoute: true,
      });
    });

    test("chatgpt identity with no subscription row throws not_found (never a silent fallback)", async () => {
      await expect(
        tryResolveProviderForConnectionName(
          "ignored",
          getConfig(),
          "chatgpt",
          "gpt-5.5",
        ),
      ).rejects.toMatchObject({ reason: "not_found" });
    });
  });

  // ---------------------------------------------------------------------------
  // Entry-name providers — a profile provider naming a connection row directly.
  // Write surfaces reject these until the entries model enables them; dispatch
  // translates them so hand-edited configs (and the collapse migration later)
  // route through the named row.
  // ---------------------------------------------------------------------------

  describe("entry-name providers", () => {
    test("a profile naming an entry dispatches through that row", async () => {
      registerConnection(
        {
          name: "anthropic-work",
          provider: "anthropic",
          auth: {
            type: "api_key",
            credential: "credential/anthropic-work/api_key",
          },
        },
        { name: "anthropic", tag: "work-key" },
      );
      setLlmConfig({
        profiles: {
          work: { provider: "anthropic-work", model: "claude-opus-4-8" },
        },
      });

      const result = await getConfiguredProvider("mainAgent", {
        overrideProfile: "work",
      });

      expect(result).not.toBeNull();
      expect(resolveProviderCalls.length).toBe(1);
      expect(resolveProviderCalls[0]?.name).toBe("anthropic-work");
      // The label is not a vendor: the row's own provider drives dispatch,
      // so no override is threaded.
      expect(resolveProviderOpts[0]?.providerOverride).toBeUndefined();
    });

    test("a cadet-kind entry derives its upstream from the model", async () => {
      registerConnection(
        { name: "work-managed", provider: "cadet", auth: { type: "platform" } },
        { name: "anthropic", tag: "managed-stub" },
      );
      setLlmConfig({
        profiles: {
          managed: { provider: "work-managed", model: "claude-opus-4-8" },
        },
      });

      const result = await getConfiguredProvider("mainAgent", {
        overrideProfile: "managed",
      });

      expect(result).not.toBeNull();
      expect(resolveProviderCalls[0]?.name).toBe("work-managed");
      expect(resolveProviderOpts[0]?.providerOverride).toBe("anthropic");
    });

    test("an entry label alongside an explicit provider_connection still dispatches", async () => {
      // The step-3 collapse migration rewrites provider to an entry name; a
      // stale provider_connection left beside it must not fail the vendor
      // equality against a label that is not a vendor.
      registerConnection(
        {
          name: "anthropic-work",
          provider: "anthropic",
          auth: {
            type: "api_key",
            credential: "credential/anthropic-work/api_key",
          },
        },
        { name: "anthropic", tag: "work-key" },
      );
      setLlmConfig({
        profiles: {
          work: {
            provider: "anthropic-work",
            provider_connection: "anthropic-work",
            model: "claude-opus-4-8",
          },
        },
      });

      const result = await getConfiguredProvider("mainAgent", {
        overrideProfile: "work",
      });

      expect(result).not.toBeNull();
      expect(resolveProviderCalls[0]?.name).toBe("anthropic-work");
      expect(resolveProviderOpts[0]?.providerOverride).toBeUndefined();
    });

    test("a label with a conflicting provider_connection is held to the label's kind", async () => {
      // The label's row kind threads as the expected vendor, so a stale or
      // conflicting connection cannot silently dispatch a different vendor:
      // the equality mismatch auto-recovers to a row matching the kind.
      registerConnection(
        {
          name: "anthropic-work",
          provider: "anthropic",
          auth: {
            type: "api_key",
            credential: "credential/anthropic-work/api_key",
          },
        },
        { name: "anthropic", tag: "work-key" },
      );
      registerConnection(
        { name: "ollama-local", provider: "ollama", auth: { type: "none" } },
        { name: "ollama", tag: "local" },
      );
      setLlmConfig({
        profiles: {
          conflicted: {
            provider: "anthropic-work",
            provider_connection: "ollama-local",
            model: "claude-opus-4-8",
          },
        },
      });

      const result = await getConfiguredProvider("mainAgent", {
        overrideProfile: "conflicted",
      });

      expect(result).not.toBeNull();
      expect(resolveProviderCalls[0]?.name).toBe("anthropic-work");
    });

    test("a profile naming no row is healed away at selection", async () => {
      // Selection treats an unresolvable provider like an incomplete profile:
      // the broken winner loses and the next rung's model AND transport apply
      // together, restoring the pre-open-schema self-healing. The anchor is
      // the cloud default, so the heal lands on the cadet route.
      registerConnection(
        { name: "cadet", provider: "cadet", auth: { type: "platform" } },
        { name: "anthropic", tag: "managed-anchor" },
      );
      setLlmConfig({
        profiles: {
          ghost: { provider: "no-such-entry", model: "claude-opus-4-8" },
        },
      });

      const result = await getConfiguredProvider("mainAgent", {
        overrideProfile: "ghost",
      });

      expect(result).not.toBeNull();
      expect(resolveProviderCalls[0]?.name).toBe("cadet");
    });

    test("healing hands off to the anchor, whose own failures stay loud", async () => {
      // With the broken profile healed away, resolution rests on the cloud
      // anchor; its canonical row missing is a boot-seeding violation and
      // throws explainably rather than masquerading as the ghost profile.
      setLlmConfig({
        profiles: {
          ghost: { provider: "no-such-entry", model: "claude-opus-4-8" },
        },
      });

      await expect(
        getConfiguredProvider("mainAgent", { overrideProfile: "ghost" }),
      ).rejects.toMatchObject({ reason: "not_found", connectionName: "cadet" });
    });
  });
});
