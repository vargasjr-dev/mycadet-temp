/**
 * Unit tests for the webhooks_register route handler's callback-URL
 * resolution order (LUM-2863).
 */

import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { useCloudIdentity } from "../../__tests__/helpers/cloud.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { useTestEnv } from "../../__tests__/helpers/test-env.js";
import { mockHttp, useGatewayRequests } from "../../__tests__/requests-mock.js";
import { InternalError, UnprocessableEntityError } from "./errors.js";

const seedCloud = useCloudIdentity();
const gateway = useGatewayRequests();

let localWebhookRouteRegistered = true;
let registrationFailed = false;
const { ROUTES } = await import("./webhook-routes.js");

const registerRoute = ROUTES.find(
  (r) => r.operationId === "webhooks_register",
)!;

const register = (body: Record<string, unknown>) =>
  registerRoute.handler({ body });

useTestEnv("IS_CLOUD");

describe("webhooks_register callback URL resolution", () => {
  beforeEach(() => {
    setConfig("ingress", {});
    seedCloud(null);
    localWebhookRouteRegistered = true;
    registrationFailed = false;
    gateway.on("register_webhook_route", () =>
      localWebhookRouteRegistered
        ? {
            disabled: false,
            route: {
              path: "/webhooks/telegram",
              type: "telegram",
              source: "@my_bot",
              match: "exact",
              createdAt: 1,
              lastRegisteredAt: 1,
            },
          }
        : { disabled: true },
    );
    mockHttp().on(
      "/v1/internal/gateway/callback-routes/register/",
      ({ body }) => {
        if (registrationFailed) {
          return new Response("Failed", { status: 502 });
        }
        const { callback_path } = z
          .object({ callback_path: z.string() })
          .parse(body);
        return Response.json({
          callback_url:
            "https://tunnel.mycadet.ai/assistant-123/" + callback_path,
        });
      },
    );
  });

  // The bug: a local assistant that IS connected to the cloud used to fall
  // through to the self-hosted branch and 422 when it had no public ingress.
  test("platform-connected local assistant with no ingress gets the cloud callback URL", async () => {
    seedCloud("assistant-123");

    expect(await register({ type: "telegram" })).toEqual({
      callbackUrl: "https://tunnel.mycadet.ai/assistant-123/webhooks/telegram",
      type: "telegram",
      path: "webhooks/telegram",
      mode: "platform",
    });
    expect(
      mockHttp()
        .calls()
        .map((c) => c.body),
    ).toEqual([
      expect.objectContaining({
        callback_path: "webhooks/telegram",
        type: "telegram",
      }),
    ]);
  });

  test("a pod claims the subpath and uses the published URL", async () => {
    process.env.IS_CLOUD = "true";
    seedCloud("assistant-123");
    setConfig("ingress", {
      publicBaseUrl: "https://tunnel.mycadet.ai/assistant-123",
    });

    expect(await register({ type: "telegram", source: "@my_bot" })).toEqual({
      callbackUrl: "https://tunnel.mycadet.ai/assistant-123/webhooks/telegram",
      type: "telegram",
      path: "webhooks/telegram",
      mode: "self-hosted",
    });
    expect(gateway.calls("register_webhook_route")[0].params).toMatchObject({
      type: "telegram",
      path: "/webhooks/telegram",
      source: "@my_bot",
    });
    expect(mockHttp().calls()).toHaveLength(0);
  });

  test("a refused claim falls back to the cloud", async () => {
    process.env.IS_CLOUD = "true";
    seedCloud("assistant-123");
    localWebhookRouteRegistered = false;
    setConfig("ingress", {
      publicBaseUrl: "https://tunnel.mycadet.ai/assistant-123",
    });

    expect(await register({ type: "telegram" })).toMatchObject({
      callbackUrl: "https://tunnel.mycadet.ai/assistant-123/webhooks/telegram",
      mode: "platform",
    });
    expect(gateway.calls("register_webhook_route")).toHaveLength(1);
  });

  test("a pod with no published URL still registers with the cloud", async () => {
    process.env.IS_CLOUD = "true";
    seedCloud("assistant-123");

    expect(await register({ type: "telegram" })).toMatchObject({
      callbackUrl: "https://tunnel.mycadet.ai/assistant-123/webhooks/telegram",
      mode: "platform",
    });
    expect(gateway.calls("register_webhook_route")).toHaveLength(0);
  });

  test("a pod with ingress disabled falls back to the cloud", async () => {
    process.env.IS_CLOUD = "true";
    seedCloud("assistant-123");
    setConfig("ingress", { enabled: false });

    expect(await register({ type: "telegram" })).toMatchObject({
      mode: "platform",
    });
    expect(gateway.calls("register_webhook_route")).toHaveLength(0);
  });

  test("disconnected local assistant uses the configured publicBaseUrl", async () => {
    setConfig("ingress", { publicBaseUrl: "https://abc.ngrok.io" });

    expect(await register({ type: "telegram" })).toEqual({
      callbackUrl: "https://abc.ngrok.io/webhooks/telegram",
      type: "telegram",
      path: "webhooks/telegram",
      mode: "self-hosted",
    });
    expect(mockHttp().calls()).toHaveLength(0);
    expect(gateway.calls("register_webhook_route")).toHaveLength(0);
  });

  test("disconnected local assistant with no ingress is still unprocessable", async () => {
    await expect(register({ type: "telegram" })).rejects.toBeInstanceOf(
      UnprocessableEntityError,
    );
  });

  // A logged-in local assistant holds platform credentials for the LLM proxy,
  // so credential presence must not override an explicitly configured tunnel.
  test("a configured publicBaseUrl wins over platform connectivity", async () => {
    seedCloud("assistant-123");
    setConfig("ingress", { publicBaseUrl: "https://abc.ngrok.io" });

    expect(await register({ type: "telegram" })).toMatchObject({
      callbackUrl: "https://abc.ngrok.io/webhooks/telegram",
      mode: "self-hosted",
    });
    expect(mockHttp().calls()).toHaveLength(0);
    expect(gateway.calls("register_webhook_route")).toHaveLength(0);
  });

  // The gateway publishes the Tunnel URL into ingress.publicBaseUrl, so
  // a tunneled platform-connected assistant already resolves to a stable
  // platform-owned URL through the ingress tier.
  test("a Tunnel-managed publicBaseUrl resolves through the ingress tier", async () => {
    seedCloud("assistant-123");
    setConfig("ingress", {
      publicBaseUrl: "https://tunnel.mycadet.ai/assistant-123",
      publicBaseUrlManagedBy: "tunnel",
    });

    expect(await register({ type: "twilio_voice" })).toEqual({
      callbackUrl:
        "https://tunnel.mycadet.ai/assistant-123/webhooks/twilio/voice",
      type: "twilio_voice",
      path: "webhooks/twilio/voice",
      mode: "self-hosted",
    });
  });

  test("explicitly disabled ingress is not routed around via the cloud", async () => {
    seedCloud("assistant-123");
    setConfig("ingress", { enabled: false });

    await expect(register({ type: "telegram" })).rejects.toBeInstanceOf(
      UnprocessableEntityError,
    );
    expect(mockHttp().calls()).toHaveLength(0);
  });

  test("the source identifier is forwarded to the cloud registration", async () => {
    seedCloud("assistant-123");

    await register({ type: "telegram", source: "@my_bot" });

    expect(mockHttp().calls()[0].body).toMatchObject({
      type: "telegram",
      callback_path: "webhooks/telegram",
      source_identifier: "@my_bot",
    });
  });

  test("a failed platform registration surfaces as a 500", async () => {
    seedCloud("assistant-123");
    registrationFailed = true;

    await expect(register({ type: "telegram" })).rejects.toBeInstanceOf(
      InternalError,
    );
  });

  test("a path override replaces the derived webhook path", async () => {
    seedCloud("assistant-123");

    expect(
      await register({ type: "custom", path: "webhooks/my-provider" }),
    ).toMatchObject({ path: "webhooks/my-provider" });
  });
});
