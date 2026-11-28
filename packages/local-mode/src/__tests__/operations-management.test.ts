import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

// Snapshot the real modules before mocking so the module-scoped `afterAll`
// below can restore them — bun runs every test file in one process with a
// shared loader, and `mock.restore()` does not undo `mock.module()`.
const realCloudAuth = { ...(await import("../cloud-auth")) };
const realLoopbackFetch = { ...(await import("../loopback-fetch")) };
const realLookup = { ...(await import("../operations/lookup")) };
const realShared = { ...(await import("@mycadet/shared")) };

const fetchMock = mock<
  (url: string | URL | Request, init?: RequestInit) => Promise<Response>
>(async () => new Response());

mock.module("../loopback-fetch", () => ({
  ...realLoopbackFetch,
  loopbackSafeFetch: (...args: Parameters<typeof fetch>) => fetchMock(...args),
}));

const credentialState: {
  token: string | null;
  cloudUrl: string;
  organizationId?: string;
} = { token: "op-token", cloudUrl: "https://test-cloud.mycadet.ai" };

mock.module("@mycadet/shared", () => ({
  ...realShared,
  getCloudBaseUrl: () => credentialState.cloudUrl,
}));
mock.module("../cloud-auth", () => ({
  ...realCloudAuth,
  readCloudToken: () => credentialState.token,
  authHeadersForKnownOrganization: (token: string, organizationId: string) => ({
    "X-Session-Token": token,
    "Cadet-Organization-Id": organizationId,
  }),
}));

const ENTRY = {
  assistantId: "test-assistant",
  cloud: "local",
  port: 7830,
  cloudAssistantId: "33333333-3333-4333-8333-333333333333",
  cloudOrganizationId: "org-123",
};

mock.module("../operations/lookup", () => ({
  ...realLookup,
  findAssistant: (name: string) => (name === ENTRY.assistantId ? ENTRY : null),
}));

const { forwardOperatorRequest } = await import("../operations/routes");

const CLOUD_ASSISTANT_ID = ENTRY.cloudAssistantId;

let calls: Array<{ url: string; init: RequestInit | undefined }> = [];
const REAL_FETCH = globalThis.fetch;

beforeEach(() => {
  calls = [];
  fetchMock.mockImplementation(async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  globalThis.fetch = REAL_FETCH;
});

afterEach(() => {
  fetchMock.mockReset();
});

afterAll(() => {
  globalThis.fetch = REAL_FETCH;
});

/** Dispatch a management dial through the real dispatcher. */
const dial = async (
  method: string,
  path: string,
  body?: string,
): Promise<Response> => {
  const request = new Request(`https://served.test${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body,
  });
  const response = await forwardOperatorRequest(request);
  if (!response) {
    throw new Error(`no operator row matched ${method} ${path}`);
  }
  return response;
};

describe("the assistants-management rows", () => {
  test("the health dial forwards verbatim on the operator's credentials", async () => {
    const response = await dial("GET", "/v1/assistants/test-assistant/health");
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      `https://test-cloud.mycadet.ai/v1/assistants/${CLOUD_ASSISTANT_ID}/health`,
    );
    expect(new Headers(calls[0]!.init?.headers).get("X-Session-Token")).toBe(
      "op-token",
    );
  });

  test("the backups list keeps the caller's trailing slash and query", async () => {
    await dial("GET", "/v1/assistants/test-assistant/backups/");
    expect(calls[0]!.url).toBe(
      `https://test-cloud.mycadet.ai/v1/assistants/${CLOUD_ASSISTANT_ID}/backups/`,
    );

    await dial("GET", "/v1/assistants/test-assistant/backups?limit=5");
    expect(calls[1]!.url).toBe(
      `https://test-cloud.mycadet.ai/v1/assistants/${CLOUD_ASSISTANT_ID}/backups?limit=5`,
    );
  });

  test("the backup create forwards the body", async () => {
    await dial("POST", "/v1/assistants/test-assistant/backups/", "{}");
    expect(calls[0]!.init?.method).toBe("POST");
    expect(await new Response(calls[0]!.init?.body).text()).toBe("{}");
  });

  test("the restore dial names the snapshot", async () => {
    await dial(
      "POST",
      "/v1/assistants/test-assistant/backups/snap-1/restore/",
      "{}",
    );
    expect(calls[0]!.url).toBe(
      `https://test-cloud.mycadet.ai/v1/assistants/${CLOUD_ASSISTANT_ID}/backups/snap-1/restore/`,
    );
    expect(calls[0]!.init?.method).toBe("POST");
  });

  test("the admin-access flag rides PATCH", async () => {
    await dial(
      "PATCH",
      "/v1/assistants/test-assistant/admin-access/",
      JSON.stringify({ enabled: true }),
    );
    expect(calls[0]!.init?.method).toBe("PATCH");
    expect(calls[0]!.url).toBe(
      `https://test-cloud.mycadet.ai/v1/assistants/${CLOUD_ASSISTANT_ID}/admin-access/`,
    );
  });

  test("unmanaged tails still ride the entry's gateway, not the cloud", async () => {
    // The scoped catch-all keeps its old job for every tail the management
    // surface doesn't claim: its dial goes to the entry's own gateway
    // (unreachable here), never to the cloud.
    await dial("GET", "/v1/assistants/test-assistant/status").catch(
      () => undefined,
    );
    const cloudCalls = calls.filter((c) => c.url.includes("test-cloud"));
    expect(cloudCalls).toEqual([]);
  });
});
