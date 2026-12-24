/**
 * Tests for the shared OAuth callback URL resolver.
 *
 * The property that matters is stability: every caller and every attempt
 * must get the same redirect URI. Dynamic client registration and Client
 * ID Metadata Documents both pin `redirect_uris` when the client is
 * registered, and the authorization server matches the value exactly on
 * each authorization request, so a URI that varies per attempt makes both
 * mechanisms unusable.
 */
import { describe, expect, test } from "bun:test";

import { useCloudIdentity } from "../__tests__/helpers/cloud.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { mockHttp } from "../__tests__/requests-mock.js";
setConfig("ingress", { publicBaseUrl: "https://direct.example" });
const connect = useCloudIdentity();
const {
  OAUTH_CALLBACK_PATH,
  resolveMcpOAuthClientMetadataUrl,
  resolveOauthCallbackUrl,
} = await import("./oauth-callback-url.js");

describe("resolveMcpOAuthClientMetadataUrl", () => {
  test("returns the metadata URL for the exact direct HTTPS callback", () => {
    expect(
      resolveMcpOAuthClientMetadataUrl(
        "https://direct.example/webhooks/oauth/callback",
      ),
    ).toBe("https://direct.example/oauth/client-metadata.json");
  });

  test("returns undefined for a callback served somewhere else", () => {
    expect(
      resolveMcpOAuthClientMetadataUrl(
        "https://test-cloud.mycadet.ai/v1/gateway/callbacks/assistant-123/webhooks/oauth/callback",
      ),
    ).toBeUndefined();
  });
});

describe("resolveOauthCallbackUrl", () => {
  test("uses direct ingress when configured", async () => {
    setConfig("ingress", { publicBaseUrl: "https://direct.example" });
    expect(await resolveOauthCallbackUrl()).toBe(
      "https://direct.example/webhooks/oauth/callback",
    );
  });
  test("repeated registrations use the same OAuth route and redirect URI", async () => {
    setConfig("ingress", { publicBaseUrl: "" });
    connect();
    const callback = "https://platform.a/webhooks/oauth/callback";
    const http = mockHttp();
    http.on("/callback-routes/register/", () =>
      Response.json({ callback_url: callback }),
    );
    expect(await resolveOauthCallbackUrl()).toBe(callback);
    expect(await resolveOauthCallbackUrl()).toBe(callback);
    expect(OAUTH_CALLBACK_PATH).toBe("webhooks/oauth/callback");
    const route = { callback_path: OAUTH_CALLBACK_PATH, type: "oauth" };
    expect(http.calls().map((call) => call.body)).toMatchObject([route, route]);
  });
  test("fails without ingress or a platform connection", async () => {
    setConfig("ingress", { publicBaseUrl: "" });
    connect(null);
    await expect(resolveOauthCallbackUrl()).rejects.toThrow(
      /No public base URL/,
    );
  });
});
