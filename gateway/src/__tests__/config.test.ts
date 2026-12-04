import { describe, test, expect } from "bun:test";

import {
  getAssistantRuntimeBaseUrl,
  getGatewayInternalBaseUrl,
  getGatewayPort,
  getRuntimeTimeoutMs,
  getTunnelBaseUrl,
} from "../config.js";

describe("config: hardcoded defaults", () => {
  test("GATEWAY_PORT defaults to 7830", () => {
    const saved = process.env.GATEWAY_PORT;
    delete process.env.GATEWAY_PORT;
    try {
      expect(getGatewayPort()).toBe(7830);
    } finally {
      if (saved !== undefined) process.env.GATEWAY_PORT = saved;
    }
  });

  test("getGatewayPort rejects a malformed GATEWAY_PORT", () => {
    const saved = process.env.GATEWAY_PORT;
    process.env.GATEWAY_PORT = "not-a-port";
    try {
      expect(() => getGatewayPort()).toThrow(
        "GATEWAY_PORT must be a valid port number",
      );
    } finally {
      if (saved !== undefined) process.env.GATEWAY_PORT = saved;
      else delete process.env.GATEWAY_PORT;
    }
  });

  test("assistantRuntimeBaseUrl derives from RUNTIME_HTTP_PORT", () => {
    const saved = process.env.RUNTIME_HTTP_PORT;
    process.env.RUNTIME_HTTP_PORT = "9999";
    try {
      expect(getAssistantRuntimeBaseUrl()).toBe("http://127.0.0.1:9999");
    } finally {
      if (saved !== undefined) process.env.RUNTIME_HTTP_PORT = saved;
      else delete process.env.RUNTIME_HTTP_PORT;
    }
  });

  test("tunnelBaseUrl is undefined without TUNNEL_BASE_URL and trimmed with it", () => {
    const saved = process.env.TUNNEL_BASE_URL;
    delete process.env.TUNNEL_BASE_URL;
    try {
      expect(getTunnelBaseUrl()).toBeUndefined();
      process.env.TUNNEL_BASE_URL = "  https://tunnel.example.test/  ";
      expect(getTunnelBaseUrl()).toBe("https://tunnel.example.test/");
    } finally {
      if (saved !== undefined) process.env.TUNNEL_BASE_URL = saved;
      else delete process.env.TUNNEL_BASE_URL;
    }
  });

  test("getRuntimeTimeoutMs is configurable via env var", () => {
    const saved = process.env.RUNTIME_TIMEOUT_MS;
    process.env.RUNTIME_TIMEOUT_MS = "300000";
    try {
      expect(getRuntimeTimeoutMs()).toBe(300000);
    } finally {
      if (saved !== undefined) process.env.RUNTIME_TIMEOUT_MS = saved;
      else delete process.env.RUNTIME_TIMEOUT_MS;
    }
  });

  test("runtimeTimeoutMs rejects invalid env var", () => {
    const saved = process.env.RUNTIME_TIMEOUT_MS;
    process.env.RUNTIME_TIMEOUT_MS = "0";
    try {
      expect(() => getRuntimeTimeoutMs()).toThrow(
        "RUNTIME_TIMEOUT_MS must be a positive integer",
      );
    } finally {
      if (saved !== undefined) process.env.RUNTIME_TIMEOUT_MS = saved;
      else delete process.env.RUNTIME_TIMEOUT_MS;
    }
  });

  test("getGatewayInternalBaseUrl derives from GATEWAY_PORT", () => {
    const saved = process.env.GATEWAY_PORT;
    process.env.GATEWAY_PORT = "8080";
    try {
      expect(getGatewayInternalBaseUrl()).toBe("http://127.0.0.1:8080");
    } finally {
      if (saved !== undefined) process.env.GATEWAY_PORT = saved;
      else delete process.env.GATEWAY_PORT;
    }
  });
});
