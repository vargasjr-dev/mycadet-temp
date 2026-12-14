import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { setIngressPublicBaseUrl } from "../config/env.js";
import { IngressConfigSchema } from "../config/schemas/ingress.js";
import {
  getMcpOAuthClientMetadataUrl,
  getOAuthCallbackUrl,
  getPublicBaseUrl,
  getTelegramWebhookUrl,
  getTwilioMediaStreamUrl,
  getTwilioStatusCallbackUrl,
  getTwilioVoiceWebhookUrl,
  type IngressConfig,
  tryGetPublicBaseUrl,
} from "./public-ingress-urls.js";

// ---------------------------------------------------------------------------
// Mocks — silence logger output during tests
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// IngressConfigSchema
// ---------------------------------------------------------------------------

describe("IngressConfigSchema", () => {
  test("accepts an absolute HTTP(S) public base URL", () => {
    const result = IngressConfigSchema.parse({
      publicBaseUrl: "https://example.com",
    });

    expect(result.publicBaseUrl).toBe("https://example.com");
  });

  test("accepts an empty public base URL", () => {
    const result = IngressConfigSchema.parse({
      publicBaseUrl: "",
    });

    expect(result.publicBaseUrl).toBe("");
  });

  test("rejects a relative public base URL", () => {
    expect(() =>
      IngressConfigSchema.parse({
        publicBaseUrl: "/webhooks/twilio",
      }),
    ).toThrow(/ingress\.publicBaseUrl must be an absolute URL/);
  });
});

// ---------------------------------------------------------------------------
// getPublicBaseUrl — fallback chain
// ---------------------------------------------------------------------------

describe("getPublicBaseUrl", () => {
  beforeEach(() => {
    setIngressPublicBaseUrl(undefined);
  });

  afterEach(() => {
    setIngressPublicBaseUrl(undefined);
  });

  test("returns ingress.publicBaseUrl when set", () => {
    const result = getPublicBaseUrl({
      ingress: { publicBaseUrl: "https://ingress.example.com/" },
    });
    expect(result).toBe("https://ingress.example.com");
  });

  test("falls back to module-level ingress state when ingress.publicBaseUrl is empty", () => {
    setIngressPublicBaseUrl("https://ingress-env.example.com/");
    const result = getPublicBaseUrl({
      ingress: { publicBaseUrl: "" },
    });
    expect(result).toBe("https://ingress-env.example.com");
  });

  test("falls back to module-level ingress state when config is empty", () => {
    setIngressPublicBaseUrl("https://ingress-env.example.com");
    const result = getPublicBaseUrl({});
    expect(result).toBe("https://ingress-env.example.com");
  });

  test("throws when no source provides a value", () => {
    expect(() =>
      getPublicBaseUrl({
        ingress: { publicBaseUrl: "" },
      }),
    ).toThrow(/No public base URL configured/);
  });

  test("throws when all sources are undefined", () => {
    expect(() => getPublicBaseUrl({})).toThrow(/No public base URL configured/);
  });

  test("throws when ingress is explicitly disabled", () => {
    expect(() =>
      getPublicBaseUrl({
        ingress: { enabled: false, publicBaseUrl: "https://example.com" },
      }),
    ).toThrow(/Public ingress is disabled/);
  });

  test("throws when ingress is explicitly disabled with no URL", () => {
    expect(() =>
      getPublicBaseUrl({
        ingress: { enabled: false, publicBaseUrl: "" },
      }),
    ).toThrow(/Public ingress is disabled/);
  });

  test("returns URL when enabled is undefined", () => {
    const result = getPublicBaseUrl({
      ingress: { enabled: undefined, publicBaseUrl: "https://example.com" },
    });
    expect(result).toBe("https://example.com");
  });

  test("returns URL when enabled is true", () => {
    const result = getPublicBaseUrl({
      ingress: { enabled: true, publicBaseUrl: "https://example.com" },
    });
    expect(result).toBe("https://example.com");
  });

  test("falls back to module-level state when enabled is undefined and no publicBaseUrl", () => {
    setIngressPublicBaseUrl("https://env-fallback.example.com");
    const result = getPublicBaseUrl({
      ingress: { enabled: undefined, publicBaseUrl: "" },
    });
    expect(result).toBe("https://env-fallback.example.com");
  });

  test("normalizes trailing slashes from ingress.publicBaseUrl", () => {
    const result = getPublicBaseUrl({
      ingress: { publicBaseUrl: "https://example.com///" },
    });
    expect(result).toBe("https://example.com");
  });

  test("trims whitespace from ingress.publicBaseUrl", () => {
    const result = getPublicBaseUrl({
      ingress: { publicBaseUrl: "  https://example.com  " },
    });
    expect(result).toBe("https://example.com");
  });

  test("skips whitespace-only ingress.publicBaseUrl and falls through to module state", () => {
    setIngressPublicBaseUrl("https://ingress-env.example.com");
    const result = getPublicBaseUrl({
      ingress: { publicBaseUrl: "   " },
    });
    expect(result).toBe("https://ingress-env.example.com");
  });

  test("normalizes trailing slashes from module-level ingress state", () => {
    setIngressPublicBaseUrl("https://ingress-env.example.com///");
    const result = getPublicBaseUrl({});
    expect(result).toBe("https://ingress-env.example.com");
  });

  test("trims whitespace from module-level ingress state", () => {
    setIngressPublicBaseUrl("  https://ingress-env.example.com  ");
    const result = getPublicBaseUrl({});
    expect(result).toBe("https://ingress-env.example.com");
  });
});

describe("tryGetPublicBaseUrl", () => {
  beforeEach(() => {
    setIngressPublicBaseUrl(undefined);
  });

  afterEach(() => {
    setIngressPublicBaseUrl(undefined);
  });

  test("returns the configured public base URL", () => {
    expect(
      tryGetPublicBaseUrl({
        ingress: { publicBaseUrl: "https://ingress.example.com/" },
      }),
    ).toBe("https://ingress.example.com");
  });

  test("returns the detected module-level ingress URL", () => {
    setIngressPublicBaseUrl("https://detected.example.com/");
    expect(tryGetPublicBaseUrl({})).toBe("https://detected.example.com");
  });

  test("returns undefined when no URL is configured", () => {
    expect(tryGetPublicBaseUrl({})).toBeUndefined();
  });

  test("returns undefined when ingress is explicitly disabled", () => {
    expect(
      tryGetPublicBaseUrl({
        ingress: { enabled: false, publicBaseUrl: "https://example.com" },
      }),
    ).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Twilio-specific public base URL selection
// ---------------------------------------------------------------------------

describe("Twilio URL builders use publicBaseUrl", () => {
  beforeEach(() => {
    setIngressPublicBaseUrl(undefined);
  });

  afterEach(() => {
    setIngressPublicBaseUrl(undefined);
  });

  test("Twilio URL builders use ingress.publicBaseUrl", () => {
    const config = {
      ingress: {
        publicBaseUrl: "  https://example.com///  ",
      },
    };

    expect(getTwilioVoiceWebhookUrl(config, "session-123")).toBe(
      "https://example.com/webhooks/twilio/voice?callSessionId=session-123",
    );
    expect(getTwilioStatusCallbackUrl(config)).toBe(
      "https://example.com/webhooks/twilio/status",
    );
    expect(getTwilioMediaStreamUrl(config)).toBe(
      "wss://example.com/webhooks/twilio/media-stream",
    );
  });

  test("Twilio URL builders fall back to module-level ingress state", () => {
    setIngressPublicBaseUrl("https://ingress-env.example.com");

    expect(
      getTwilioStatusCallbackUrl({
        ingress: { publicBaseUrl: "" },
      }),
    ).toBe("https://ingress-env.example.com/webhooks/twilio/status");
  });

  test("all URL builders share the same publicBaseUrl", () => {
    const config = {
      ingress: {
        publicBaseUrl: "https://example.com",
      },
    };

    expect(getPublicBaseUrl(config)).toBe("https://example.com");
    expect(getOAuthCallbackUrl(config)).toBe(
      "https://example.com/webhooks/oauth/callback",
    );
    expect(getTelegramWebhookUrl(config)).toBe(
      "https://example.com/webhooks/telegram",
    );
  });
});

// ---------------------------------------------------------------------------
// getTwilioVoiceWebhookUrl
// ---------------------------------------------------------------------------

describe("getTwilioVoiceWebhookUrl", () => {
  test("builds correct URL with callSessionId", () => {
    const url = getTwilioVoiceWebhookUrl(
      { ingress: { publicBaseUrl: "https://example.com" } },
      "session-123",
    );
    expect(url).toBe(
      "https://example.com/webhooks/twilio/voice?callSessionId=session-123",
    );
  });

  test("normalizes base URL before composing", () => {
    const url = getTwilioVoiceWebhookUrl(
      { ingress: { publicBaseUrl: "https://example.com/" } },
      "abc",
    );
    expect(url).toBe(
      "https://example.com/webhooks/twilio/voice?callSessionId=abc",
    );
  });
});

// ---------------------------------------------------------------------------
// getTwilioStatusCallbackUrl
// ---------------------------------------------------------------------------

describe("getTwilioStatusCallbackUrl", () => {
  test("builds correct URL", () => {
    const url = getTwilioStatusCallbackUrl({
      ingress: { publicBaseUrl: "https://example.com" },
    });
    expect(url).toBe("https://example.com/webhooks/twilio/status");
  });
});

// ---------------------------------------------------------------------------
// getOAuthCallbackUrl
// ---------------------------------------------------------------------------

describe("getOAuthCallbackUrl", () => {
  test("builds correct URL", () => {
    const url = getOAuthCallbackUrl({
      ingress: { publicBaseUrl: "https://example.com" },
    });
    expect(url).toBe("https://example.com/webhooks/oauth/callback");
  });

  test("canonicalizes the base before building OAuth URLs", () => {
    const config = {
      ingress: {
        publicBaseUrl: "https://EXAMPLE.com:443/a/../assistant-123///",
      },
    };

    expect(getOAuthCallbackUrl(config)).toBe(
      "https://example.com/assistant-123/webhooks/oauth/callback",
    );
    expect(getMcpOAuthClientMetadataUrl(config)).toBe(
      "https://example.com/assistant-123/oauth/client-metadata.json",
    );
  });
});

describe("getMcpOAuthClientMetadataUrl", () => {
  test("builds the public metadata URL", () => {
    expect(
      getMcpOAuthClientMetadataUrl({
        ingress: { publicBaseUrl: "https://example.com/assistant-123/" },
      }),
    ).toBe("https://example.com/assistant-123/oauth/client-metadata.json");
  });
});

// ---------------------------------------------------------------------------
// getTelegramWebhookUrl
// ---------------------------------------------------------------------------

describe("getTelegramWebhookUrl", () => {
  test("builds correct URL", () => {
    const url = getTelegramWebhookUrl({
      ingress: { publicBaseUrl: "https://example.com" },
    });
    expect(url).toBe("https://example.com/webhooks/telegram");
  });

  test("normalizes trailing slash before composing", () => {
    const url = getTelegramWebhookUrl({
      ingress: { publicBaseUrl: "https://example.com/" },
    });
    expect(url).toBe("https://example.com/webhooks/telegram");
  });
});

// ---------------------------------------------------------------------------
// Mocks — silence logger output during tests
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Helpers — simulate Twilio signature validation the same way the gateway does
// ---------------------------------------------------------------------------

/**
 * Reproduce the gateway's canonical URL reconstruction logic from
 * gateway/src/twilio/validate-webhook.ts (lines 72-76).
 */
function reconstructGatewayCanonicalUrl(
  ingressPublicBaseUrl: string | undefined,
  requestUrl: string,
): string {
  const parsedUrl = new URL(requestUrl);
  if (ingressPublicBaseUrl) {
    return (
      ingressPublicBaseUrl.replace(/\/$/, "") +
      parsedUrl.pathname +
      parsedUrl.search
    );
  }
  return requestUrl;
}

/**
 * Reproduce Twilio's HMAC-SHA1 signature algorithm (same as
 * gateway/src/twilio/verify.ts).
 */
function computeTwilioSignature(
  url: string,
  params: Record<string, string>,
  authToken: string,
): string {
  const sortedKeys = Object.keys(params).sort();
  let data = url;
  for (const key of sortedKeys) {
    data += key + params[key];
  }
  return createHmac("sha1", authToken).update(data).digest("base64");
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Ingress URL consistency between assistant and gateway", () => {
  beforeEach(() => {
    setIngressPublicBaseUrl(undefined);
  });

  afterEach(() => {
    setIngressPublicBaseUrl(undefined);
  });

  test("assistant callback URL and gateway signature reconstruction use same base when config is set", () => {
    const config: IngressConfig = {
      ingress: { publicBaseUrl: "https://my-tunnel.ngrok.io" },
    };

    // What the assistant would generate as the Twilio voice webhook callback
    const assistantCallbackUrl = getTwilioVoiceWebhookUrl(
      config,
      "session-abc",
    );

    // The gateway reads config.ingress.publicBaseUrl from the workspace config
    // file via ConfigFileCache.
    const gatewayIngressPublicBaseUrl = getPublicBaseUrl(config);

    // When Twilio calls the gateway, the gateway reconstructs the canonical URL
    // from the inbound request URL (which is localhost) + the configured base.
    const inboundRequestUrl =
      "http://127.0.0.1:7830/webhooks/twilio/voice?callSessionId=session-abc";
    const gatewayCanonicalUrl = reconstructGatewayCanonicalUrl(
      gatewayIngressPublicBaseUrl,
      inboundRequestUrl,
    );

    // Both must resolve to the same URL for Twilio signatures to validate
    expect(gatewayCanonicalUrl).toBe(assistantCallbackUrl);
  });

  test("Twilio signature computed against assistant URL validates at gateway", () => {
    const publicBase = "https://my-tunnel.ngrok.io";
    const authToken = "test-twilio-auth-token-12345";
    const config: IngressConfig = {
      ingress: { publicBaseUrl: publicBase },
    };

    // Assistant generates the callback URL and registers it with Twilio
    const callbackUrl = getTwilioStatusCallbackUrl(config);
    expect(callbackUrl).toBe(
      "https://my-tunnel.ngrok.io/webhooks/twilio/status",
    );

    // Twilio signs the request using the callback URL
    const params = { CallSid: "CA123", CallStatus: "completed" };
    const twilioSignature = computeTwilioSignature(
      callbackUrl,
      params,
      authToken,
    );

    // Gateway receives the request on its local address
    const localRequestUrl = "http://127.0.0.1:7830/webhooks/twilio/status";

    // Gateway reconstructs the canonical URL using its configured base
    // (which was read from the workspace config file via ConfigFileCache)
    const gatewayIngressPublicBaseUrl = getPublicBaseUrl(config);
    const canonicalUrl = reconstructGatewayCanonicalUrl(
      gatewayIngressPublicBaseUrl,
      localRequestUrl,
    );

    // Verify the signature matches
    const recomputedSignature = computeTwilioSignature(
      canonicalUrl,
      params,
      authToken,
    );
    expect(recomputedSignature).toBe(twilioSignature);
  });

  test("mismatch scenario: gateway without config creates signature validation failure", () => {
    const authToken = "test-twilio-auth-token-12345";

    // Assistant uses config-based URL
    const assistantConfig: IngressConfig = {
      ingress: { publicBaseUrl: "https://my-tunnel.ngrok.io" },
    };
    const callbackUrl = getTwilioStatusCallbackUrl(assistantConfig);

    // Twilio signs against the callback URL the assistant registered
    const params = { CallSid: "CA123", CallStatus: "completed" };
    const twilioSignature = computeTwilioSignature(
      callbackUrl,
      params,
      authToken,
    );

    // Gateway does NOT have the ingress URL configured (simulating the bug)
    const localRequestUrl = "http://127.0.0.1:7830/webhooks/twilio/status";
    const canonicalUrlWithout = reconstructGatewayCanonicalUrl(
      undefined,
      localRequestUrl,
    );

    // Signature should NOT match — this proves the mismatch bug
    const recomputedWithout = computeTwilioSignature(
      canonicalUrlWithout,
      params,
      authToken,
    );
    expect(recomputedWithout).not.toBe(twilioSignature);

    // Now simulate the fix: gateway has the same ingress URL
    const canonicalUrlWith = reconstructGatewayCanonicalUrl(
      "https://my-tunnel.ngrok.io",
      localRequestUrl,
    );
    const recomputedWith = computeTwilioSignature(
      canonicalUrlWith,
      params,
      authToken,
    );
    expect(recomputedWith).toBe(twilioSignature);
  });

  test("module-level state fallback produces consistent URLs across assistant and gateway", () => {
    // When no config.ingress.publicBaseUrl is set, the assistant falls back
    // to the module-level ingress state.
    setIngressPublicBaseUrl("https://env-tunnel.example.com");

    const config: IngressConfig = {};

    // Assistant resolves the base URL from module state
    const assistantBase = getPublicBaseUrl(config);
    expect(assistantBase).toBe("https://env-tunnel.example.com");

    // Gateway would read the same value from the workspace config file
    // via ConfigFileCache.getString("ingress", "publicBaseUrl").
    const gatewayIngressPublicBaseUrl = "https://env-tunnel.example.com";

    // Callback URL generated by assistant
    const callbackUrl = getTwilioVoiceWebhookUrl(config, "session-xyz");

    // Gateway canonical URL reconstruction
    const localUrl =
      "http://127.0.0.1:7830/webhooks/twilio/voice?callSessionId=session-xyz";
    const gatewayCanonical = reconstructGatewayCanonicalUrl(
      gatewayIngressPublicBaseUrl,
      localUrl,
    );

    expect(gatewayCanonical).toBe(callbackUrl);
  });

  test("trailing slashes are normalized consistently", () => {
    const config: IngressConfig = {
      ingress: { publicBaseUrl: "https://my-tunnel.ngrok.io///" },
    };

    const assistantBase = getPublicBaseUrl(config);
    expect(assistantBase).toBe("https://my-tunnel.ngrok.io");

    const callbackUrl = getTwilioVoiceWebhookUrl(config, "session-1");

    // Gateway would receive the normalized value (hatch.ts trims trailing slashes)
    const gatewayBase = "https://my-tunnel.ngrok.io";
    const localUrl =
      "http://127.0.0.1:7830/webhooks/twilio/voice?callSessionId=session-1";
    const gatewayCanonical = reconstructGatewayCanonicalUrl(
      gatewayBase,
      localUrl,
    );

    expect(gatewayCanonical).toBe(callbackUrl);
  });

  test("all Twilio webhook paths share the /webhooks/twilio/ prefix consistently", () => {
    const config: IngressConfig = {
      ingress: { publicBaseUrl: "https://consistent.example.com" },
    };
    const base = getPublicBaseUrl(config);

    // Document the path contract: all Twilio webhooks live under /webhooks/twilio/
    const voiceUrl = getTwilioVoiceWebhookUrl(config, "sess");
    const statusUrl = getTwilioStatusCallbackUrl(config);

    // Verify they all share the same base and prefix
    expect(voiceUrl).toStartWith(`${base}/webhooks/twilio/`);
    expect(statusUrl).toStartWith(`${base}/webhooks/twilio/`);
  });
});
