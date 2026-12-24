import assert from "node:assert/strict";
import { beforeEach, describe, expect, test } from "bun:test";

import { useCloudIdentity } from "../__tests__/helpers/cloud.js";
import {
  clearProviderConnections,
  seedConnection,
} from "../__tests__/helpers/provider-connections.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import { AssistantConfigSchema } from "../config/schema.js";
import { clearConnectionProviderCache } from "./connection-provider-cache.js";
import { tryResolveProviderForConnectionName } from "./connection-resolution.js";
import type { ProvidersConfig } from "./registry.js";
import { ConnectionResolutionError } from "./routing-identity.js";

/**
 * Guards that a `cadet` provider_connection only takes the provider-agnostic
 * routing path when the resolving profile declares a cloud-routable upstream.
 * A `cadet` connection paired with a non-cloud provider (openrouter/ollama/…)
 * is a misconfiguration and must use the normal mismatch recovery/error path,
 * not route as platform auth and silently fall back.
 */

useWorkspaceDatabase();

type Connection = {
  name: string;
  provider: string;
  auth: { type: string; credential?: string };
};

const cloud = useCloudIdentity();

const config: ProvidersConfig = AssistantConfigSchema.parse({});
const cadetConn: Connection = {
  name: "cadet",
  provider: "cadet",
  auth: { type: "platform" },
};

function reset(): void {
  const keys = cloud();
  keys["credential/openrouter/api_key"] = "test";
  clearConnectionProviderCache();
  clearProviderConnections();
}

describe("cadet connection mismatch handling", () => {
  beforeEach(reset);

  test("managed-routable provider routes with providerOverride", async () => {
    seedConnection(cadetConn);
    const provider = await tryResolveProviderForConnectionName(
      "cadet",
      config,
      "fireworks",
      "accounts/fireworks/models/kimi-k2p5",
    );
    expect(provider?.routeAttribution).toEqual({
      connectionName: "cadet",
      isCloudRoute: true,
    });
  });

  test("non-cloud provider with no recovery throws provider_mismatch", async () => {
    seedConnection(cadetConn);
    // no openrouter connection to recover to
    let caught: unknown;
    try {
      await tryResolveProviderForConnectionName(
        "cadet",
        config,
        "openrouter",
        "anthropic/claude-fable-5",
      );
    } catch (err) {
      caught = err;
    }
    assert(
      caught instanceof ConnectionResolutionError,
      "Expected ConnectionResolutionError",
    );
    expect(caught.reason).toBe("provider_mismatch");
    // Never routed as a cadet cloud-auth request.
  });

  test("non-cloud provider auto-recovers to a real connection (no override)", async () => {
    seedConnection(cadetConn);
    seedConnection({
      name: "openrouter-personal",
      provider: "openrouter",
      auth: { type: "api_key", credential: "credential/openrouter/api_key" },
    });
    const provider = await tryResolveProviderForConnectionName(
      "cadet",
      config,
      "openrouter",
      "anthropic/claude-fable-5",
    );
    expect(provider?.routeAttribution).toEqual({
      connectionName: "openrouter-personal",
      isCloudRoute: false,
    });
  });
});

describe("user-owned connection claiming the cadet name", () => {
  beforeEach(reset);

  const userOwnedOpenai: Connection = {
    name: "cadet",
    provider: "openai",
    auth: { type: "api_key", credential: "credential/openai/api_key" },
  };

  test("routes through platform auth, not the claiming row", async () => {
    // The row's provider equals the model's upstream, so plain provider
    // equality would have accepted it and billed the user's own key.
    seedConnection(userOwnedOpenai);
    const provider = await tryResolveProviderForConnectionName(
      "cadet",
      config,
      "cadet",
      "gpt-5.6-luna",
    );
    expect(provider?.routeAttribution?.isCloudRoute).toBe(true);
  });

  test("does not reroute onto another BYOK row for the upstream", async () => {
    seedConnection({
      name: "cadet",
      provider: "anthropic",
      auth: { type: "api_key", credential: "credential/anthropic/api_key" },
    });
    seedConnection({
      name: "openai-personal",
      provider: "openai",
      auth: { type: "api_key", credential: "credential/openai/api_key" },
    });
    const selected = await tryResolveProviderForConnectionName(
      "cadet",
      config,
      "cadet",
      "gpt-5.6-luna",
    );
    expect(selected?.routeAttribution?.isCloudRoute).toBe(true);
  });

  test("an unavailable platform is a soft miss, not a fall-through", async () => {
    seedConnection(userOwnedOpenai);
    cloud(null); // not signed in to the cloud
    const provider = await tryResolveProviderForConnectionName(
      "cadet",
      config,
      "cadet",
      "gpt-5.6-luna",
    );
    expect(provider).toBeNull();
  });

  test("a concrete provider over the canonical name is still platform-billed", async () => {
    // The shape `resolveCallSiteConfig` produces when a call-site tweak pins a
    // concrete upstream over a cloud profile: provider is the upstream, the
    // cloud connection survives. The legacy config of the same shape (a BYOK
    // profile pointing at a row named `cadet`) resolves the same way.
    seedConnection(userOwnedOpenai);
    const provider = await tryResolveProviderForConnectionName(
      "cadet",
      config,
      "openai",
      "gpt-5.6-luna",
    );
    expect(provider?.routeAttribution?.isCloudRoute).toBe(true);
  });

  test("routes through platform auth without a stored row", async () => {
    const provider = await tryResolveProviderForConnectionName(
      "cadet",
      config,
      "cadet",
      "gpt-5.6-luna",
    );
    expect(provider?.routeAttribution?.isCloudRoute).toBe(true);
  });
});
