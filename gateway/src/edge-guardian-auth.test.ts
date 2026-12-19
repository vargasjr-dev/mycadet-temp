import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import "./__tests__/test-preload.js";
let mockFindCadetGuardian = mock(
  async (): Promise<{ principalId: string } | null> => null,
);
mock.module("./auth/guardian-bootstrap.js", () => ({
  findCadetGuardian: () => mockFindCadetGuardian(),
}));

let mockValidateEdgeToken = mock(
  (
    _token: string,
  ):
    | { ok: true; claims: { sub: string; scope_profile: string } }
    | { ok: false; reason: string } => ({
    ok: false,
    reason: "noop",
  }),
);
mock.module("./auth/token-exchange.js", () => ({
  validateEdgeToken: (token: string) => mockValidateEdgeToken(token),
}));

const { __resetAuthRateLimiterForTests } =
  await import("./auth-rate-limiter.js");
const { createAuthMiddleware } = await import("./http/middleware/auth.js");

const GUARDIAN_PRINCIPAL = "actor-guardian-xyz";

function makeMiddleware() {
  __resetAuthRateLimiterForTests();
  return createAuthMiddleware();
}

function makeLoopbackServer(address = "127.0.0.1") {
  return {
    requestIP: () => ({ address, port: 12345 }),
  } as never;
}

function makeReq(headers: Record<string, string> = {}): Request {
  return new Request("http://gateway.local/v1/contact-channels/abc/verify", {
    method: "POST",
    headers,
  });
}

beforeEach(() => {
  mockFindCadetGuardian = mock(async () => null);
  mockValidateEdgeToken = mock(() => ({ ok: false, reason: "noop" }));
});

afterEach(() => {
  delete process.env.IS_CLOUD;
});

describe("requireEdgeGuardianAuth — actor principal mode", () => {
  test("rejects edge-forwarded loopback requests when Authorization header is absent", async () => {
    const { requireEdgeGuardianAuth } = makeMiddleware();
    const res = await requireEdgeGuardianAuth(
      makeReq({ "x-cadet-edge-forwarded": "1" }),
      makeLoopbackServer(),
    );
    expect(res?.status).toBe(401);
    expect(mockValidateEdgeToken).not.toHaveBeenCalled();
    expect(mockFindCadetGuardian).not.toHaveBeenCalled();
  });

  test("returns 503 when findCadetGuardian throws (transient assistant DB outage)", async () => {
    mockValidateEdgeToken = mock(() => ({
      ok: true,
      claims: {
        sub: `actor:test-assistant:${GUARDIAN_PRINCIPAL}`,
        scope_profile: "actor_client_v1",
      },
    }));
    mockFindCadetGuardian = mock(async () => {
      throw new Error("assistant DB IPC failed");
    });
    const { requireEdgeGuardianAuth } = makeMiddleware();
    const res = await requireEdgeGuardianAuth(
      makeReq({ authorization: "Bearer fake-jwt" }),
      makeLoopbackServer(),
    );
    expect(res?.status).toBe(503);
  });

  test("returns 403 when actor principal does not match the bound guardian", async () => {
    mockValidateEdgeToken = mock(() => ({
      ok: true,
      claims: {
        sub: `actor:test-assistant:some-other-actor`,
        scope_profile: "actor_client_v1",
      },
    }));
    mockFindCadetGuardian = mock(async () => ({
      principalId: GUARDIAN_PRINCIPAL,
    }));
    const { requireEdgeGuardianAuth } = makeMiddleware();
    const res = await requireEdgeGuardianAuth(
      makeReq({ authorization: "Bearer fake-jwt" }),
      makeLoopbackServer(),
    );
    expect(res?.status).toBe(403);
  });

  test("returns null (auth ok) when actor principal matches the bound guardian", async () => {
    mockValidateEdgeToken = mock(() => ({
      ok: true,
      claims: {
        sub: `actor:test-assistant:${GUARDIAN_PRINCIPAL}`,
        scope_profile: "actor_client_v1",
      },
    }));
    mockFindCadetGuardian = mock(async () => ({
      principalId: GUARDIAN_PRINCIPAL,
    }));
    const { requireEdgeGuardianAuth } = makeMiddleware();
    const res = await requireEdgeGuardianAuth(
      makeReq({ authorization: "Bearer fake-jwt" }),
      makeLoopbackServer(),
    );
    expect(res).toBeNull();
  });
});

describe("browser access-cookie fallback (cookie custody)", () => {
  /**
   * The served web UI holds no credential in JS: its access token rides an
   * HttpOnly cookie the gateway minted at pairing, and a bearer-less
   * request authenticates through the same pipeline with the cookie
   * standing in for the header.
   */
  test("a bearer-less request with a valid access cookie authenticates", async () => {
    mockValidateEdgeToken = mock(() => ({
      ok: true,
      claims: {
        sub: `actor:test-assistant:${GUARDIAN_PRINCIPAL}`,
        scope_profile: "actor_client_v1",
      },
    }));
    mockFindCadetGuardian = mock(async () => ({
      principalId: GUARDIAN_PRINCIPAL,
    }));
    const { requireEdgeGuardianAuth } = makeMiddleware();
    const req = makeReq({ cookie: "cadet_web_access=fake-jwt" });
    const res = await requireEdgeGuardianAuth(req, makeLoopbackServer());
    expect(res).toBeNull();
    expect(mockValidateEdgeToken).toHaveBeenCalledWith("fake-jwt");
  });

  test("a bearer header wins over the cookie", async () => {
    mockValidateEdgeToken = mock(() => ({
      ok: true,
      claims: {
        sub: `actor:test-assistant:${GUARDIAN_PRINCIPAL}`,
        scope_profile: "actor_client_v1",
      },
    }));
    mockFindCadetGuardian = mock(async () => ({
      principalId: GUARDIAN_PRINCIPAL,
    }));
    const { requireEdgeGuardianAuth } = makeMiddleware();
    const res = await requireEdgeGuardianAuth(
      makeReq({
        authorization: "Bearer header-jwt",
        cookie: "cadet_web_access=cookie-jwt",
      }),
      makeLoopbackServer(),
    );
    expect(res).toBeNull();
    expect(mockValidateEdgeToken).toHaveBeenCalledWith("header-jwt");
  });

  test("a garbage access cookie records an auth failure and 401s like a bad bearer", async () => {
    mockValidateEdgeToken = mock(() => ({
      ok: false,
      reason: "token_validation_failed",
    }));
    const { requireEdgeGuardianAuth } = makeMiddleware();
    const res = await requireEdgeGuardianAuth(
      makeReq({ cookie: "cadet_web_access=garbage" }),
      makeLoopbackServer(),
    );
    expect(res?.status).toBe(401);
  });

  test("no bearer and no cookie still 401s (missing authorization)", async () => {
    const { requireEdgeGuardianAuth } = makeMiddleware();
    const res = await requireEdgeGuardianAuth(makeReq(), makeLoopbackServer());
    expect(res?.status).toBe(401);
  });
});
