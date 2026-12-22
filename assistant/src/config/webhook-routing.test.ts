/**
 * Unit tests for `hasWebhookRoutingConfigured`'s resolution order (LUM-2882).
 *
 * The predicate has to agree with `handleWebhooksRegister` in
 * `runtime/routes/webhook-routes.ts` tier for tier. Where they disagree, the
 * status surfaces (channel readiness, the Telegram webhook health sweep) report
 * a state the registration path contradicts, which hides a broken registration
 * instead of surfacing it. The tier cases here mirror the ones in
 * `runtime/routes/webhook-routes.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { useTestEnv } from "../__tests__/helpers/test-env.js";
import { setCloudAssistantId } from "./env.js";
useMemorySecureKeys();

const { hasIngressConfigured, hasWebhookRoutingConfigured } =
  await import("./webhook-routing.js");

useTestEnv("IS_CLOUD", "ASSISTANT_API_KEY");
afterEach(() => setCloudAssistantId(undefined));

function connectToPlatform() {
  setCloudAssistantId("assistant-123");
  process.env.ASSISTANT_API_KEY = "secret";
}

describe("hasWebhookRoutingConfigured resolution order", () => {
  beforeEach(() => {
    setConfig("ingress", {});
  });

  // ── Tier 1: cloud pods ────────────────────────────────────────────────

  test("cloud pods use managed callbacks", async () => {
    process.env.IS_CLOUD = "true";

    expect(await hasWebhookRoutingConfigured(true)).toEqual({
      configured: true,
      usesCloudCallbacks: true,
    });
  });

  test("a pod with a published ingress URL reports it", async () => {
    process.env.IS_CLOUD = "true";
    setConfig("ingress", { publicBaseUrl: "https://tunnel.example.com" });

    expect(await hasWebhookRoutingConfigured(true)).toEqual({
      configured: true,
      usesCloudCallbacks: false,
    });
  });

  test("a pod with no published URL still reports managed", async () => {
    process.env.IS_CLOUD = "true";

    expect(await hasWebhookRoutingConfigured(true)).toEqual({
      configured: true,
      usesCloudCallbacks: true,
    });
  });

  test("a pod with ingress disabled falls back to managed", async () => {
    process.env.IS_CLOUD = "true";
    setConfig("ingress", { enabled: false });

    // Matches `resolveCallbackUrl` on pods: an owner toggling ingress off
    // must not lose webhooks entirely.
    expect(await hasWebhookRoutingConfigured(true)).toEqual({
      configured: true,
      usesCloudCallbacks: true,
    });
  });

  // ── Tier 2: a configured ingress wins ────────────────────────────────────

  test("ingress beats the cloud-connected fallback", async () => {
    connectToPlatform();
    setConfig("ingress", { publicBaseUrl: "https://tunnel.example.com" });

    // Any logged-in local assistant holds platform credentials for the LLM
    // proxy, so credential presence must not reroute an explicitly configured
    // self-hosted webhook through the cloud.
    expect(await hasWebhookRoutingConfigured(true)).toEqual({
      configured: true,
      usesCloudCallbacks: false,
    });
  });

  test("the twilio option resolves ingress before the fallback too", async () => {
    connectToPlatform();
    setConfig("ingress", { publicBaseUrl: "https://twilio.example.com" });

    expect(await hasWebhookRoutingConfigured(true, { twilio: true })).toEqual({
      configured: true,
      usesCloudCallbacks: false,
    });
  });

  test("the twilio option falls back to managed callbacks with no ingress", async () => {
    connectToPlatform();

    expect(await hasWebhookRoutingConfigured(true, { twilio: true })).toEqual({
      configured: true,
      usesCloudCallbacks: true,
    });
  });

  // ── Tier 3: platform-connected fallback ──────────────────────────────────

  test("a cloud-connected assistant with no ingress uses managed callbacks", async () => {
    connectToPlatform();

    // The LUM-2882 case: `webhooks register` hands back a cloud callback
    // URL here, so the status surfaces must not report missing ingress.
    expect(await hasWebhookRoutingConfigured(true)).toEqual({
      configured: true,
      usesCloudCallbacks: true,
    });
  });

  test("the fallback applies when the ingress URL is present but empty", async () => {
    connectToPlatform();
    setConfig("ingress", { publicBaseUrl: "" });

    expect(await hasWebhookRoutingConfigured(true)).toEqual({
      configured: true,
      usesCloudCallbacks: true,
    });
  });

  test("an explicit ingress.enabled false blocks the fallback", async () => {
    connectToPlatform();
    setConfig("ingress", { enabled: false });

    // Opting out is a decision not to accept inbound webhooks at all, not an
    // invitation to route them through the cloud instead.
    expect(await hasWebhookRoutingConfigured(true)).toEqual({
      configured: false,
      usesCloudCallbacks: false,
    });
  });

  test("ingress.enabled false blocks the fallback even with a URL configured", async () => {
    connectToPlatform();
    setConfig("ingress", {
      enabled: false,
      publicBaseUrl: "https://tunnel.example.com",
    });

    expect(await hasWebhookRoutingConfigured(true)).toEqual({
      configured: false,
      usesCloudCallbacks: false,
    });
  });

  // ── Tier 4: nothing configured ───────────────────────────────────────────

  test("no ingress and no platform connectivity is not configured", async () => {
    expect(await hasWebhookRoutingConfigured(true)).toEqual({
      configured: false,
      usesCloudCallbacks: false,
    });
  });

  // ── allowCloudCallbacks gating ─────────────────────────────────────────

  test("allowCloudCallbacks false hides the cloud-connected fallback", async () => {
    connectToPlatform();

    // Channels that can only be served by a self-hosted ingress pass `false`
    // and must never be told a cloud route stands in for one.
    expect(await hasWebhookRoutingConfigured(false)).toEqual({
      configured: false,
      usesCloudCallbacks: false,
    });
  });

  test("allowCloudCallbacks false hides the cloud-pod tier", async () => {
    process.env.IS_CLOUD = "true";

    expect(await hasWebhookRoutingConfigured(false)).toEqual({
      configured: false,
      usesCloudCallbacks: false,
    });
  });

  test("allowCloudCallbacks false still honors a configured ingress", async () => {
    setConfig("ingress", { publicBaseUrl: "https://tunnel.example.com" });

    expect(await hasWebhookRoutingConfigured(false)).toEqual({
      configured: true,
      usesCloudCallbacks: false,
    });
  });
});

describe("hasIngressConfigured", () => {
  beforeEach(() => {
    setConfig("ingress", {});
  });

  test("is unaffected by platform connectivity", () => {
    connectToPlatform();

    expect(hasIngressConfigured()).toBe(false);
  });

  test("treats an unset enabled flag with a URL as enabled", () => {
    setConfig("ingress", { publicBaseUrl: "https://tunnel.example.com" });

    expect(hasIngressConfigured()).toBe(true);
  });

  test("treats an explicit enabled false as not configured", () => {
    setConfig("ingress", {
      enabled: false,
      publicBaseUrl: "https://tunnel.example.com",
    });

    expect(hasIngressConfigured()).toBe(false);
  });
});
