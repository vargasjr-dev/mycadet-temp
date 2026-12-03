/**
 * Pins that the gateway registers NO assistant-scoped contact routes.
 *
 * The generated gateway SDK emits assistant-scoped URLs, but both deployment
 * boundaries flatten contact-family paths before the gateway routes them
 * (the cloud's runtime proxy; `rewriteForSelfHostedIngress` in
 * self-hosted), so the gateway serves only the flat contact routes and a
 * scoped contact request falls through to the runtime-proxy catch-all.
 */

import { describe, expect, mock, test } from "bun:test";

import "./test-preload.js";
import { setTestSigningKey } from "./helpers/signing-key.js";
import { initSigningKey, mintToken } from "../auth/token-service.js";
import { CURRENT_POLICY_EPOCH } from "../auth/policy.js";
type GatewayConfig = {
  assistantRuntimeBaseUrl?: string;
  tunnelBaseUrl?: string;
  port?: number;
};

setTestSigningKey();
initSigningKey();
const TOKEN = mintToken({
  aud: "cadet-gateway",
  sub: "actor:test-assistant:test-user",
  scope_profile: "actor_client_v1",
  policy_epoch: CURRENT_POLICY_EPOCH,
  ttlSeconds: 300,
});

// ---------------------------------------------------------------------------
// Behavioral — scoped contact writes fall through to the catch-all
// ---------------------------------------------------------------------------

type FetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

let fetchMock: ReturnType<typeof mock<FetchFn>> = mock(
  async () => new Response(null, { status: 200 }),
);

const actualFetch = await import("../fetch.js");
mock.module("../fetch.js", () => ({
  ...actualFetch,
  fetchImpl: (...args: Parameters<FetchFn>) => fetchMock(...args),
}));

let proxyConfig: GatewayConfig;

const actualConfig = await import("../config.js");
mock.module("../config.js", () => ({
  ...actualConfig,
  getAssistantRuntimeBaseUrl: () => proxyConfig?.assistantRuntimeBaseUrl ?? "http://127.0.0.1:7821",
      getTunnelBaseUrl: () => proxyConfig?.tunnelBaseUrl,
      getGatewayPort: () => proxyConfig?.port ?? 7830,
}));

function makeConfig(): GatewayConfig {
  return {
    assistantRuntimeBaseUrl: "http://localhost:7821",
    port: 7830,
  };
}

let capturedUrl: string | null = null;

const { dispatchRoute, expandRoute } = await import("../http/router.js");
const { ROUTES } = await import("../http/routes/index.js");

function captureDials() {
  fetchMock = mock(async (input) => {
    capturedUrl = String(input);
    return new Response(null, { status: 200 });
  });
}

/**
 * Dispatch through the real route table. Each dial gets its own client IP so
 * the shared auth rate limiter never ties suites together.
 */
async function dispatch(method: string, path: string) {
  const url = new URL(`http://gateway.local${path}`);
  const req = new Request(url, {
    method,
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  return dispatchRoute(req, url, { requestIP: () => null } as never);
}

const SCOPED_CONTACT_WRITES: Array<[string, string]> = [
  ["POST", "/v1/assistants/x/contacts"],
  ["POST", "/v1/assistants/x/contacts/prompt/submit"],
  ["POST", "/v1/assistants/x/contacts/record/submit"],
  ["POST", "/v1/assistants/x/contact-channels/ch-1/verify"],
  ["DELETE", "/v1/assistants/x/contacts/contact-1"],
];

describe("scoped contact writes fall through to the runtime proxy", () => {
  test.each(SCOPED_CONTACT_WRITES)(
    "%s %s → runtime-proxy catch-all, not the control plane",
    async (method, path) => {
      proxyConfig = makeConfig();
      captureDials();
      const res = await dispatch(method, path);
      expect(res?.status).toBe(200);
      // The catch-all flattens assistant-scoped paths onto the daemon's
      // flat surface; a control-plane route would have answered here.
      expect(capturedUrl).toContain("localhost:7821");
    },
  );

  test("daemon-only subpaths fall through to the runtime proxy", async () => {
    proxyConfig = makeConfig();
    captureDials();
    for (const path of ["/v1/contacts/search", "/v1/contacts/prompt"]) {
      await dispatch("POST", path);
      expect(capturedUrl).toContain("localhost:7821");
      capturedUrl = null;
    }
  });
});

// ---------------------------------------------------------------------------
// Registration-order invariants within the real expanded table
// ---------------------------------------------------------------------------

function firstMatch(
  method: string,
  path: string,
): { path: unknown; index: number } | null {
  const expanded = ROUTES.flatMap((route) => expandRoute(route));
  for (let i = 0; i < expanded.length; i++) {
    const entry = expanded[i]!;
    const source = entry.path;
    const pattern =
      source instanceof RegExp
        ? source
        : new RegExp(`^${String(source).replace(/\{[^}]+\}/g, "([^/]+)")}/?$`);
    if (!pattern.test(path)) continue;
    if (entry.method && entry.method.toLowerCase() !== method.toLowerCase())
      continue;
    return { path: source, index: i };
  }
  return null;
}

describe("registration-order invariants within the flat table", () => {
  test("flat POST /v1/contacts still hits the control-plane handler", () => {
    const matched = firstMatch("POST", "/contacts");
    expect(matched).not.toBeNull();
    expect(String(matched!.path)).toBe("/contacts");
  });

  test("POST /v1/contacts/record/submit reaches the record handler, not the :id catch-all", () => {
    expect(String(firstMatch("POST", "/contacts/record/submit")!.path)).toBe(
      "/contacts/record/submit",
    );
    // POST has no :id contact route: unknown ids are daemon-only, so the
    // catch-all is their first (and only) match.
    const withId = firstMatch("POST", "/contacts/any-id");
    expect(withId!.path).toEqual(/^\//);
  });

  test("DELETE /v1/contacts/invites/:id revokes the invite, not a contact", () => {
    expect(String(firstMatch("DELETE", "/contacts/invites/inv-1")!.path)).toBe(
      "/contacts/invites/{invite_id}",
    );
    const contact = firstMatch("DELETE", "/contacts/contact-1");
    expect(contact!.path).toBeInstanceOf(RegExp);
    expect(String(contact!.path)).toContain("(?<contact_id>");
  });
});
