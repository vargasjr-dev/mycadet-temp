import { beforeEach, describe, expect, test } from "bun:test";

import { useGatewayRequests } from "../../__tests__/requests-mock.js";

const gateway = useGatewayRequests();

import { ROUTES } from "./credential-request-routes.js";

const route = ROUTES.find(
  (r) => r.operationId === "credential_requests_create",
);

describe("credential-requests mint route", () => {
  beforeEach(() => {
    gateway.on("create_credential_request", {
      ok: true,
      token: "tok",
      url: "https://x.test/assistant/credentials/enter?token=tok",
      expiresAt: 123,
    });
  });

  test("relays the gateway mint result", async () => {
    const result = await route!.handler({
      body: { service: "github", field: "api_token", label: "GitHub" },
    });

    expect(result).toMatchObject({
      ok: true,
      url: "https://x.test/assistant/credentials/enter?token=tok",
    });
    expect(gateway.calls()).toEqual([
      {
        method: "create_credential_request",
        params: { service: "github", field: "api_token", label: "GitHub" },
      },
    ]);
  });

  test("maps gateway error codes to user-facing messages", async () => {
    gateway.on("create_credential_request", {
      ok: false,
      error: "no_public_base_url",
    });
    const result = await route!.handler({
      body: { service: "github", field: "api_token" },
    });

    expect(result).toMatchObject({
      ok: false,
      error:
        "No public ingress URL is configured — set ingress.publicBaseUrl first",
    });
  });

  test("reports an unreachable gateway distinctly", async () => {
    gateway.on("create_credential_request", () => undefined);
    const result = await route!.handler({
      body: { service: "github", field: "api_token" },
    });

    expect(result).toMatchObject({
      ok: false,
      error: "The gateway is not reachable",
    });
  });
});
