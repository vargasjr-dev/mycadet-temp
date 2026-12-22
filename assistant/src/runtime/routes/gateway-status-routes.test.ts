/**
 * Unit tests for the gateway_status route handler.
 */

import { describe, expect, test } from "bun:test";

import { useGatewayRequests } from "../../__tests__/requests-mock.js";
import { ServiceUnavailableError } from "./errors.js";

const gateway = useGatewayRequests();

import { ROUTES } from "./gateway-status-routes.js";

const gatewayStatusRoute = ROUTES.find(
  (r) => r.operationId === "gateway_status",
)!;

describe("gateway_status route", () => {
  test("route is registered with correct operationId, method, and endpoint", () => {
    expect(gatewayStatusRoute).toBeDefined();
    expect(gatewayStatusRoute.operationId).toBe("gateway_status");
    expect(gatewayStatusRoute.method).toBe("GET");
    expect(gatewayStatusRoute.endpoint).toBe("gateway/status");
  });

  test("returns the tunnel URL when a tunnel is connected", async () => {
    gateway.on("get_tunnel_status", {
      connected: true,
      publicUrl: "https://abc123.mycadet.ai",
    });

    const result = await gatewayStatusRoute.handler({});

    expect(result).toEqual({ tunnel: "https://abc123.mycadet.ai" });
  });

  test("returns {} when the tunnel is disconnected", async () => {
    gateway.on("get_tunnel_status", { connected: false, publicUrl: null });

    const result = await gatewayStatusRoute.handler({});

    expect(result).toEqual({});
  });

  test("returns {} when connected but no public URL is registered yet", async () => {
    gateway.on("get_tunnel_status", { connected: true, publicUrl: null });

    const result = await gatewayStatusRoute.handler({});

    expect(result).toEqual({});
  });

  test("errors with 503 when the gateway is unreachable", async () => {
    gateway.on("get_tunnel_status", null);

    await expect(gatewayStatusRoute.handler({})).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );
  });

  test("errors when the gateway IPC connection fails (gateway not running)", async () => {
    gateway.on(
      "get_tunnel_status",
      new Error("Gateway IPC socket disconnected"),
    );

    await expect(gatewayStatusRoute.handler({})).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(gateway.callCount("get_tunnel_status")).toBe(1);
  });
});
