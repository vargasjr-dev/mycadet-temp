import { afterEach, describe, expect, test } from "bun:test";
import { beforeEach } from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { useOAuthConnections } from "../../__tests__/helpers/oauth-connections.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import {
  clearAllCallbacks,
  consumeCallbackError,
} from "../../security/oauth-callback-registry.js";
const { app, connect, keys } = useOAuthConnections();
beforeEach(() => {
  app("google", "app-1", "client-1");
  keys["oauth_app/app-1/client_secret"] = "secret";
  setConfig("ingress", { publicBaseUrl: "https://public.example.com" });
});
afterEach(clearAllCallbacks);

import { BadRequestError } from "./errors.js";
import { ROUTES } from "./oauth-apps.js";
import type { RouteHandlerArgs } from "./types.js";

function getRoute(method: string, endpoint: string) {
  const route = ROUTES.find(
    (r) => r.method === method && r.endpoint === endpoint,
  );
  if (!route) {
    throw new Error(`Route not found: ${method} ${endpoint}`);
  }
  return route;
}

function makeArgs(
  opts: {
    pathParams?: Record<string, string>;
    queryParams?: Record<string, string>;
    body?: Record<string, unknown>;
  } = {},
): RouteHandlerArgs {
  return {
    pathParams: opts.pathParams,
    queryParams: opts.queryParams,
    body: opts.body,
  };
}

describe("GET /v1/oauth/apps/:appId/connections", () => {
  test("normalizes granted_scopes and has_refresh_token", async () => {
    const base = { provider: "google", oauthAppId: "app-1", updatedAt: 100 };
    connect({
      ...base,
      id: "conn-1",
      grantedScopes: '["email","profile"]',
      hasRefreshToken: 1,
      createdAt: 100,
    });
    connect({ ...base, id: "conn-2", createdAt: 90 });
    const result = jsonObjectSchema.parse(
      await getRoute("GET", "oauth/apps/:appId/connections").handler(
        makeArgs({ pathParams: { appId: "app-1" } }),
      ),
    );

    const connections = z.array(jsonObjectSchema).parse(result.connections);
    expect(connections[0]?.granted_scopes).toEqual(["email", "profile"]);
    expect(connections[0]?.has_refresh_token).toBe(true);
    expect(connections[1]?.granted_scopes).toEqual([]);
    expect(connections[1]?.has_refresh_token).toBe(false);
  });
});

describe("GET /v1/oauth/apps", () => {
  test("returns provider metadata with correct types when provider exists", async () => {
    const result = jsonObjectSchema.parse(
      await getRoute("GET", "oauth/apps").handler(
        makeArgs({ queryParams: { provider_key: "google" } }),
      ),
    );

    const provider = jsonObjectSchema.parse(result.provider);
    expect(provider.provider_key).toBe("google");
    expect(provider.display_name).toBe("Google");
    expect(provider.description).toBeString();
    expect(provider.requires_client_secret).toBe(true);
    expect(typeof provider.requires_client_secret).toBe("boolean");
  });

  test("returns null provider when provider does not exist", async () => {
    const result = jsonObjectSchema.parse(
      await getRoute("GET", "oauth/apps").handler(
        makeArgs({ queryParams: { provider_key: "unknown" } }),
      ),
    );

    expect(result.provider).toBeNull();
  });
});

describe("POST /v1/oauth/apps/:appId/connect — callback_transport", () => {
  test('callback_transport: "gateway" is accepted and passed through', async () => {
    const result = await getRoute("POST", "oauth/apps/:appId/connect").handler(
      makeArgs({
        pathParams: { appId: "app-1" },
        body: { callback_transport: "gateway" },
      }),
    );

    const { auth_url, state } = z
      .object({ auth_url: z.string(), state: z.string() })
      .parse(result);
    const auth = new URL(auth_url);
    expect(auth.searchParams.get("state")).toBe(state);
    const callback = new URL(auth.searchParams.get("redirect_uri")!);
    expect(callback.hostname).toBe("public.example.com");
    consumeCallbackError(state, "denied");
  });

  test('callback_transport: "loopback" is accepted and passed through', async () => {
    const result = await getRoute("POST", "oauth/apps/:appId/connect").handler(
      makeArgs({
        pathParams: { appId: "app-1" },
        body: { callback_transport: "loopback" },
      }),
    );

    const { auth_url, state } = z
      .object({ auth_url: z.string(), state: z.string() })
      .parse(result);
    const auth = new URL(auth_url);
    expect(auth.searchParams.get("state")).toBe(state);
    const callback = new URL(auth.searchParams.get("redirect_uri")!);
    expect(callback.hostname).toBe("localhost");
    callback.searchParams.set("state", state);
    callback.searchParams.set("error", "access_denied");
    await fetch(callback).catch(() =>
      fetch(callback.href.replace("//localhost:", "//[::1]:")),
    );
  });

  test('omitting callback_transport defaults to "loopback"', async () => {
    const result = await getRoute("POST", "oauth/apps/:appId/connect").handler(
      makeArgs({
        pathParams: { appId: "app-1" },
        body: { scopes: ["email"] },
      }),
    );

    const { auth_url, state } = z
      .object({ auth_url: z.string(), state: z.string() })
      .parse(result);
    const auth = new URL(auth_url);
    expect(auth.searchParams.get("state")).toBe(state);
    const callback = new URL(auth.searchParams.get("redirect_uri")!);
    expect(callback.hostname).toBe("localhost");
    callback.searchParams.set("state", state);
    callback.searchParams.set("error", "access_denied");
    await fetch(callback).catch(() =>
      fetch(callback.href.replace("//localhost:", "//[::1]:")),
    );
  });

  test('invalid callback_transport "websocket" throws BadRequestError', async () => {
    expect(() =>
      getRoute("POST", "oauth/apps/:appId/connect").handler(
        makeArgs({
          pathParams: { appId: "app-1" },
          body: { callback_transport: "websocket" },
        }),
      ),
    ).toThrow(BadRequestError);
  });

  test("invalid callback_transport (number) throws BadRequestError", async () => {
    expect(() =>
      getRoute("POST", "oauth/apps/:appId/connect").handler(
        makeArgs({
          pathParams: { appId: "app-1" },
          body: { callback_transport: 123 },
        }),
      ),
    ).toThrow(BadRequestError);
  });
});
