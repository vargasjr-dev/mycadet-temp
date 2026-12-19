import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  actorIdentityHeaders,
  gatewayIdentityHeaders,
  requireHttpAuth,
} from "../__tests__/runtime-ws-test-utils.js";
import { DAEMON_INTERNAL_ASSISTANT_ID } from "../assistant-scope.js";
import { authenticateRequest } from "./middleware.js";

function messageRequest(headers?: HeadersInit): Request {
  return new Request("http://localhost/v1/messages", {
    method: "POST",
    headers,
  });
}

describe("authenticateRequest", () => {
  let restoreAuth: () => void;

  beforeEach(() => {
    restoreAuth = requireHttpAuth();
  });
  afterEach(() => restoreAuth());

  test.each([
    ["no identity headers are present", {}],
    [
      "only a bearer token is present",
      { Authorization: "Bearer whatever.relic.token" },
    ],
    ["the subject does not parse", { "x-cadet-subject": "garbage" }],
    [
      "the principal type disagrees with the subject",
      {
        "x-cadet-subject": "actor:self:principal-test",
        "x-cadet-principal-type": "svc_gateway",
      },
    ],
  ] satisfies [string, HeadersInit][])("returns 401 when %s", (_, headers) => {
    const result = authenticateRequest(messageRequest(headers));

    expect(result).toMatchObject({ ok: false, response: { status: 401 } });
  });

  test("returns the actor and chat scopes for a forwarded actor identity", () => {
    const result = authenticateRequest(messageRequest(actorIdentityHeaders));

    assert(result.ok);
    expect(result.context).toMatchObject({
      subject: "actor:self:user-123",
      principalType: "actor",
      assistantId: DAEMON_INTERNAL_ASSISTANT_ID,
      actorPrincipalId: "user-123",
      scopeProfile: "actor_client_v1",
    });
    expect(result.context.scopes.has("chat.read")).toBe(true);
    expect(result.context.scopes.has("chat.write")).toBe(true);
  });

  test("grants ingress access to a forwarded gateway service identity", () => {
    const req = new Request("http://localhost/v1/channels/inbound", {
      method: "POST",
      headers: gatewayIdentityHeaders,
    });

    const result = authenticateRequest(req);

    assert(result.ok);
    expect(result.context.principalType).toBe("svc_gateway");
    expect(result.context.scopes.has("ingress.write")).toBe(true);
  });

  test("grants no scopes for an unrecognized scope profile", () => {
    const req = messageRequest({
      ...actorIdentityHeaders,
      "x-cadet-scope-profile": "future_profile_v9",
    });

    const result = authenticateRequest(req);

    assert(result.ok);
    expect(result.context.scopes.size).toBe(0);
  });

  describe("with HTTP auth disabled", () => {
    beforeEach(() => {
      process.env.DISABLE_HTTP_AUTH = "true";
    });

    test("returns the synthetic actor when identity headers are absent", () => {
      const result = authenticateRequest(messageRequest());

      assert(result.ok);
      expect(result.context).toMatchObject({
        principalType: "actor",
        actorPrincipalId: "dev-bypass",
        scopeProfile: "actor_client_v1",
      });
      expect(result.context.scopes.has("chat.read")).toBe(true);
    });

    test("prefers a valid forwarded identity over the synthetic actor", () => {
      const result = authenticateRequest(messageRequest(actorIdentityHeaders));

      assert(result.ok);
      expect(result.context.actorPrincipalId).toBe("user-123");
    });

    test("rejects a malformed forwarded identity even when bypass is enabled", () => {
      const req = messageRequest({ "x-cadet-subject": "garbage" });

      const result = authenticateRequest(req);

      expect(result).toMatchObject({ ok: false, response: { status: 401 } });
    });
  });
});
