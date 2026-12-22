/**
 * Unit tests for the trust rule IPC proxy routes.
 */

import { beforeEach, describe, expect, test } from "bun:test";

import { useGatewayRequests } from "../../__tests__/requests-mock.js";

const gateway = useGatewayRequests();

import { ROUTES as trustRuleRoutes } from "./trust-rules-routes.js";

function findRoute(method: string) {
  const route = trustRuleRoutes.find((r) => r.operationId === method);
  if (!route) {
    throw new Error(`Route not found: ${method}`);
  }
  return route;
}

describe("trustRuleRoutes", () => {
  beforeEach(() => {
    gateway.on("trust_rules_list", { rules: [] });
  });

  describe("trust_rules_list", () => {
    test("no params calls trust_rules_list with empty params", async () => {
      const route = findRoute("trust_rules_list");
      await route.handler({ body: {} });

      expect(gateway.calls()).toEqual([
        { method: "trust_rules_list", params: {} },
      ]);
    });

    test("{ tool: 'bash' } is forwarded", async () => {
      const route = findRoute("trust_rules_list");
      await route.handler({ body: { tool: "bash" } });

      expect(gateway.calls()).toEqual([
        { method: "trust_rules_list", params: { tool: "bash" } },
      ]);
    });

    test("{ include_all: true } is forwarded", async () => {
      const route = findRoute("trust_rules_list");
      await route.handler({ body: { include_all: true } });

      expect(gateway.calls()).toEqual([
        { method: "trust_rules_list", params: { include_all: true } },
      ]);
    });

    test("{ origin: 'user_defined' } is forwarded", async () => {
      const route = findRoute("trust_rules_list");
      await route.handler({ body: { origin: "user_defined" } });

      expect(gateway.calls()).toEqual([
        {
          method: "trust_rules_list",
          params: { origin: "user_defined" },
        },
      ]);
    });

    test("returns the parsed gateway IPC response", async () => {
      const ipcResult = {
        rules: [
          {
            id: "rule-123",
            tool: "bash",
            pattern: "echo hello",
            risk: "low",
            description: "Allow echo hello",
            origin: "user_defined",
            userModified: false,
            deleted: false,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      };
      gateway.on("trust_rules_list", ipcResult);

      const route = findRoute("trust_rules_list");
      const result = await route.handler({ body: {} });

      expect(result).toEqual(ipcResult);
    });
  });

  describe("error path", () => {
    test("gateway IPC error is propagated", async () => {
      gateway.on("trust_rules_list", new Error("Gateway IPC call timed out"));

      const route = findRoute("trust_rules_list");
      await expect(route.handler({ body: {} })).rejects.toThrow(
        "Gateway IPC call timed out",
      );
    });
  });
});
