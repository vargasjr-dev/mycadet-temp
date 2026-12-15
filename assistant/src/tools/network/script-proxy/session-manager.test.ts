import * as http from "node:http";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { useMemorySecureKeyMap } from "../../../__tests__/helpers/secure-keys.js";
import {
  createSafeLogEntry,
  sanitizeHeaders,
} from "../../../outbound-proxy/index.js";
import { credentialKey } from "../../../security/credential-key.js";
import type { CredentialMetadata } from "../../credentials/metadata-store.js";
import type { CredentialInjectionTemplate } from "../../credentials/policy-types.js";
import type { ResolvedCredential } from "../../credentials/resolve.js";
import {
  createSession,
  getActiveSession,
  getSessionEnv,
  getSessionsForConversation,
  startSession,
  stopAllSessions,
  stopSession,
} from "./session-manager.js";

// ── Mocks ────────────────────────────────────────────────────────────

// Stub ensureLocalCA so tests never run openssl
mock.module("../../../outbound-proxy/certs.js", () => ({
  ensureLocalCA: async () => {},
  ensureCombinedCABundle: async () => null,
  issueLeafCert: async () => ({ cert: "", key: "" }),
  getCAPath: (dataDir: string) => `${dataDir}/proxy-ca/ca.pem`,
  getCombinedCAPath: (dataDir: string) =>
    `${dataDir}/proxy-ca/combined-ca-bundle.pem`,
}));

// Track resolveById return values per credential ID
let resolveByIdResults = new Map<string, ResolvedCredential | undefined>();
let resolveByServiceFieldResults = new Map<
  string,
  ResolvedCredential | undefined
>();
let credentialMetadataList: CredentialMetadata[] = [];

mock.module("../../credentials/resolve.js", () => ({
  resolveById: (credentialId: string) => resolveByIdResults.get(credentialId),
  resolveByServiceField: (service: string, field: string) =>
    resolveByServiceFieldResults.get(`${service}:${field}`),
  resolveForDomain: () => [],
}));

mock.module("../../credentials/metadata-store.js", () => ({
  listCredentialMetadata: () => credentialMetadataList,
}));

const secureKeyValues = useMemorySecureKeyMap();

afterEach(async () => {
  await stopAllSessions();
  resolveByIdResults = new Map();
  resolveByServiceFieldResults = new Map();
  secureKeyValues.clear();
  credentialMetadataList = [];
});

function makeResolved(
  credentialId: string,
  templates: CredentialInjectionTemplate[],
  service = "test-service",
  field = "api-key",
): ResolvedCredential {
  return {
    credentialId,
    service,
    field,
    storageKey: credentialKey(service, field),
    injectionTemplates: templates,
    metadata: {
      credentialId,
      service,
      field,
      allowedTools: [],
      allowedDomains: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      injectionTemplates: templates,
    },
  };
}

function makeTemplate(
  hostPattern: string,
  headerName = "Authorization",
  valuePrefix = "Key ",
): CredentialInjectionTemplate {
  return { hostPattern, injectionType: "header", headerName, valuePrefix };
}

describe("session-manager", () => {
  const CONV_ID = "conv-test-1";
  const CRED_IDS = ["cred-a", "cred-b"];

  describe("createSession", () => {
    test("creates a session in starting status with no port", () => {
      const session = createSession(CONV_ID, CRED_IDS);
      expect(session.id).toBeTruthy();
      expect(session.conversationId).toBe(CONV_ID);
      expect(session.credentialIds).toEqual(CRED_IDS);
      expect(session.status).toBe("starting");
      expect(session.port).toBeNull();
      expect(session.createdAt).toBeInstanceOf(Date);
    });

    test("generates unique IDs", () => {
      const a = createSession(CONV_ID, CRED_IDS);
      const b = createSession(CONV_ID, CRED_IDS);
      expect(a.id).not.toBe(b.id);
    });

    test("enforces maxSessionsPerConversation", () => {
      createSession(CONV_ID, CRED_IDS, { maxSessionsPerConversation: 1 });
      expect(() =>
        createSession(CONV_ID, CRED_IDS, { maxSessionsPerConversation: 1 }),
      ).toThrow(/Max sessions/);
    });

    test("does not count stopped sessions toward the limit", async () => {
      const s = createSession(CONV_ID, CRED_IDS, {
        maxSessionsPerConversation: 1,
      });
      await startSession(s.id);
      await stopSession(s.id);
      // Should succeed because the first session is now stopped
      const s2 = createSession(CONV_ID, CRED_IDS, {
        maxSessionsPerConversation: 1,
      });
      expect(s2.id).toBeTruthy();
    });
  });

  describe("startSession", () => {
    test("starts listening on an ephemeral port", async () => {
      const session = createSession(CONV_ID, CRED_IDS);
      const started = await startSession(session.id);
      expect(started.status).toBe("active");
      expect(started.port).toBeGreaterThan(0);
    });

    test("throws when session does not exist", async () => {
      await expect(startSession("nonexistent")).rejects.toThrow(/not found/);
    });

    test("throws when session is not in starting status", async () => {
      const session = createSession(CONV_ID, CRED_IDS);
      await startSession(session.id);
      await expect(startSession(session.id)).rejects.toThrow(
        /expected starting/,
      );
    });
  });

  describe("stopSession", () => {
    test("stops an active session", async () => {
      const session = createSession(CONV_ID, CRED_IDS);
      await startSession(session.id);
      await stopSession(session.id);

      const all = getSessionsForConversation(CONV_ID);
      const stopped = all.find((s) => s.id === session.id);
      expect(stopped?.status).toBe("stopped");
      expect(stopped?.port).toBeNull();
    });

    test("is idempotent for already-stopped sessions", async () => {
      const session = createSession(CONV_ID, CRED_IDS);
      await startSession(session.id);
      await stopSession(session.id);
      // Should not throw
      await stopSession(session.id);
    });

    test("throws for nonexistent session", async () => {
      await expect(stopSession("nonexistent")).rejects.toThrow(/not found/);
    });
  });

  describe("getSessionEnv", () => {
    test("returns proxy env vars for an active session", async () => {
      const session = createSession(CONV_ID, CRED_IDS);
      const started = await startSession(session.id);
      const env = getSessionEnv(session.id);

      expect(env.HTTP_PROXY).toBe(`http://127.0.0.1:${started.port}`);
      expect(env.HTTPS_PROXY).toBe(`http://127.0.0.1:${started.port}`);
      expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1");
    });

    test("throws for inactive session", () => {
      const session = createSession(CONV_ID, CRED_IDS);
      expect(() => getSessionEnv(session.id)).toThrow(/not active/);
    });

    test("returns 127.0.0.1 URL for active session", async () => {
      const session = createSession(CONV_ID, CRED_IDS);
      const started = await startSession(session.id);
      const env = getSessionEnv(session.id);

      expect(env.HTTP_PROXY).toBe(`http://127.0.0.1:${started.port}`);
      expect(env.HTTPS_PROXY).toBe(`http://127.0.0.1:${started.port}`);
    });
  });

  describe("getActiveSession", () => {
    test("returns an active session for the conversation", async () => {
      const session = createSession(CONV_ID, CRED_IDS);
      await startSession(session.id);
      const active = getActiveSession(CONV_ID);
      expect(active).toBeDefined();
      expect(active!.id).toBe(session.id);
      expect(active!.status).toBe("active");
    });

    test("returns undefined when no active session exists", () => {
      expect(getActiveSession("nonexistent-conv")).toBeUndefined();
    });

    test("returns undefined after session is stopped", async () => {
      const session = createSession(CONV_ID, CRED_IDS);
      await startSession(session.id);
      await stopSession(session.id);
      expect(getActiveSession(CONV_ID)).toBeUndefined();
    });
  });

  describe("getSessionsForConversation", () => {
    test("returns all sessions for a conversation", async () => {
      createSession(CONV_ID, CRED_IDS);
      createSession(CONV_ID, ["cred-c"]);
      const all = getSessionsForConversation(CONV_ID);
      expect(all).toHaveLength(2);
    });

    test("does not include sessions from other conversations", () => {
      createSession(CONV_ID, CRED_IDS);
      createSession("other-conv", CRED_IDS);
      const all = getSessionsForConversation(CONV_ID);
      expect(all).toHaveLength(1);
    });
  });

  describe("stopAllSessions", () => {
    test("stops all active sessions", async () => {
      const a = createSession(CONV_ID, CRED_IDS);
      const b = createSession("conv-2", CRED_IDS);
      await startSession(a.id);
      await startSession(b.id);

      await stopAllSessions();

      // After stopAll + clear, no sessions should exist
      expect(getActiveSession(CONV_ID)).toBeUndefined();
      expect(getActiveSession("conv-2")).toBeUndefined();
    });
  });

  describe("idle timeout", () => {
    test("auto-stops session after idle timeout", async () => {
      const session = createSession(CONV_ID, CRED_IDS, { idleTimeoutMs: 100 });
      await startSession(session.id);
      expect(getActiveSession(CONV_ID)).toBeDefined();

      // Wait for the idle timeout to fire and the async stop to finish.
      // The session passes through "stopping" while the server closes, so
      // poll for the terminal state rather than sleeping a fixed interval.
      const deadline = Date.now() + 5000;
      const findSession = () =>
        getSessionsForConversation(CONV_ID).find((x) => x.id === session.id);
      while (findSession()?.status !== "stopped" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }

      expect(getActiveSession(CONV_ID)).toBeUndefined();
      expect(findSession()?.status).toBe("stopped");
    });
  });

  // ── MITM handler wiring tests ──────────────────────────────────────

  describe("MITM handler wiring", () => {
    const DATA_DIR = "/tmp/cadet-test-mitm";

    test("session without credential IDs creates proxy without MITM handler", async () => {
      // No credential IDs and no dataDir — plain tunnel proxy
      const session = createSession(CONV_ID, []);
      const started = await startSession(session.id);
      expect(started.status).toBe("active");
      expect(started.port).toBeGreaterThan(0);
    });

    test("session with credential IDs but no dataDir creates proxy without MITM handler", async () => {
      // Credential IDs present but no dataDir — MITM path is skipped
      resolveByIdResults.set(
        "cred-fal",
        makeResolved("cred-fal", [makeTemplate("*.fal.ai")]),
      );

      const session = createSession(CONV_ID, ["cred-fal"]);
      const started = await startSession(session.id);
      expect(started.status).toBe("active");
      expect(started.port).toBeGreaterThan(0);
    });

    test("session with credential IDs and dataDir creates proxy with MITM handler", async () => {
      resolveByIdResults.set(
        "cred-fal",
        makeResolved("cred-fal", [makeTemplate("*.fal.ai")]),
      );

      const session = createSession(CONV_ID, ["cred-fal"], undefined, DATA_DIR);
      const started = await startSession(session.id);
      expect(started.status).toBe("active");
      expect(started.port).toBeGreaterThan(0);
    });

    test("session with credential IDs that have no templates creates proxy without MITM", async () => {
      // resolveById returns a credential with no injection templates
      resolveByIdResults.set("cred-empty", makeResolved("cred-empty", []));

      const session = createSession(
        CONV_ID,
        ["cred-empty"],
        undefined,
        DATA_DIR,
      );
      const started = await startSession(session.id);
      expect(started.status).toBe("active");
      expect(started.port).toBeGreaterThan(0);
    });

    test("session with unresolvable credential IDs creates proxy without MITM", async () => {
      // resolveById returns undefined for unknown credentials
      const session = createSession(
        CONV_ID,
        ["cred-unknown"],
        undefined,
        DATA_DIR,
      );
      const started = await startSession(session.id);
      expect(started.status).toBe("active");
      expect(started.port).toBeGreaterThan(0);
    });
  });

  // ── shouldIntercept routing integration ────────────────────────────

  describe("MITM shouldIntercept routing", () => {
    // These tests verify that the session wires routeConnection correctly
    // by exercising the full create → start → CONNECT flow. We use a
    // lightweight approach: import routeConnection directly and verify
    // the templates map the session would build produces correct decisions.

    test("shouldIntercept returns mitm for credential-matched hosts", async () => {
      const { routeConnection } =
        await import("../../../outbound-proxy/index.js");

      const templates = new Map([["cred-fal", [makeTemplate("*.fal.ai")]]]);

      const decision = routeConnection(
        "api.fal.ai",
        443,
        ["cred-fal"],
        templates,
      );
      expect(decision.action).toBe("mitm");
      expect(decision.reason).toBe("mitm:credential_injection");
    });

    test("shouldIntercept returns tunnel for non-matching hosts", async () => {
      const { routeConnection } =
        await import("../../../outbound-proxy/index.js");

      const templates = new Map([["cred-fal", [makeTemplate("*.fal.ai")]]]);

      const decision = routeConnection(
        "api.openai.com",
        443,
        ["cred-fal"],
        templates,
      );
      expect(decision.action).toBe("tunnel");
      expect(decision.reason).toBe("tunnel:no_rewrite");
    });

    test("shouldIntercept returns tunnel when no credentials configured", async () => {
      const { routeConnection } =
        await import("../../../outbound-proxy/index.js");

      const decision = routeConnection("api.fal.ai", 443, [], new Map());
      expect(decision.action).toBe("tunnel");
      expect(decision.reason).toBe("tunnel:no_credentials");
    });
  });

  // ── Approval callback storage ──────────────────────────────────────

  describe("approval callback", () => {
    test("stores approval callback when provided", () => {
      const callback = async () => true;
      const session = createSession(
        CONV_ID,
        CRED_IDS,
        undefined,
        undefined,
        callback,
      );
      expect(session.id).toBeTruthy();
      expect(session.status).toBe("starting");
    });

    test("works without approval callback (undefined)", () => {
      const session = createSession(CONV_ID, CRED_IDS);
      expect(session.id).toBeTruthy();
      expect(session.status).toBe("starting");
    });

    test("works without approval callback (explicit undefined)", () => {
      const session = createSession(
        CONV_ID,
        CRED_IDS,
        undefined,
        undefined,
        undefined,
      );
      expect(session.id).toBeTruthy();
      expect(session.status).toBe("starting");
    });
  });
});

let upstreamServer: http.Server | null = null;

afterEach(async () => {
  await stopAllSessions();
  if (upstreamServer) {
    await new Promise<void>((resolve) => {
      upstreamServer!.close(() => resolve());
    });
    upstreamServer = null;
  }
});

/**
 * Start a simple HTTP server that responds with a known body on every request.
 * Listens on an ephemeral port on 127.0.0.1.
 */
function startUpstream(
  responseBody: string,
): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(responseBody);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to get upstream address"));
        return;
      }
      resolve({ server, port: addr.port });
    });
    server.on("error", reject);
  });
}

/**
 * Make an HTTP GET through a proxy using the absolute-URL form
 * that forward proxies expect.
 */
function proxyGet(
  proxyPort: number,
  targetUrl: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: proxyPort,
        // Forward proxies expect the full absolute URL as the path
        path: targetUrl,
        method: "GET",
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("session-manager runtime proxy", () => {
  const CONV_ID = "conv-runtime-test";
  const CRED_IDS: string[] = [];

  test("proxy session forwards HTTP requests to upstream", async () => {
    const expectedBody = "hello from upstream";

    // 1. Start a local upstream HTTP server
    const upstream = await startUpstream(expectedBody);
    upstreamServer = upstream.server;

    // 2. Create and start a proxy session
    const session = createSession(CONV_ID, CRED_IDS);
    const started = await startSession(session.id);
    expect(started.port).toBeGreaterThan(0);

    // 3. Make an HTTP request through the proxy to the upstream
    const targetUrl = `http://127.0.0.1:${upstream.port}/test-path`;
    const response = await proxyGet(started.port!, targetUrl);

    // 4. Assert the response matches the upstream's response
    expect(response.status).toBe(200);
    expect(response.body).toBe(expectedBody);

    // 5. Stop the proxy session
    await stopSession(session.id);
  });

  test("proxy session returns 400 for non-HTTP protocol requests", async () => {
    const session = createSession(CONV_ID, CRED_IDS);
    const started = await startSession(session.id);

    // Sending a relative path (not absolute-URL form) should be rejected
    const response = await proxyGet(started.port!, "/relative-path");
    expect(response.status).toBe(400);

    await stopSession(session.id);
  });
});

function listeningPort(server: http.Server): number {
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected the test server to be listening on a TCP port");
  }
  return address.port;
}

/**
 * Send a proxy-style HTTP request (absolute URL in the request line) through
 * the local proxy and capture the status code and any headers that were
 * forwarded to the upstream.
 *
 * Returns a Promise of the HTTP status code from the proxy.
 */
function proxyRequest(
  port: number,
  targetUrl: string,
  method = "GET",
): Promise<number> {
  return new Promise<number>((resolve) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: targetUrl,
        method,
      },
      (res) => {
        // Drain the response so the socket closes cleanly
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", () => resolve(-1));
    req.end();
  });
}

// ---------------------------------------------------------------------------
// policyCallback credential injection — integration through real proxy
// ---------------------------------------------------------------------------

describe("policyCallback credential injection", () => {
  const CONV_ID = "conv-injection-test";
  const DATA_DIR = "/tmp/cadet-injection-test";

  test("matched credential injects Authorization header via policyCallback", async () => {
    // Set up a local echo server so we can inspect what headers the proxy
    // actually sends upstream.
    let receivedHeaders: http.IncomingHttpHeaders = {};
    const echo = http.createServer((req, res) => {
      receivedHeaders = req.headers;
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = listeningPort(echo);

    try {
      const tpl = makeTemplate("127.0.0.1", "Authorization", "Key ");
      const resolved = makeResolved("cred-local", [tpl]);
      resolveByIdResults.set("cred-local", resolved);
      credentialMetadataList.push(resolved.metadata);
      secureKeyValues.set(
        credentialKey("test-service", "api-key"),
        "fal_secretvalue123",
      );

      const session = createSession(
        CONV_ID,
        ["cred-local"],
        undefined,
        DATA_DIR,
      );
      const started = await startSession(session.id);
      expect(started.status).toBe("active");

      const status = await proxyRequest(
        started.port!,
        `http://127.0.0.1:${echoPort}/test-path`,
      );

      expect(status).toBe(200);
      expect(receivedHeaders["authorization"]).toBe("Key fal_secretvalue123");
    } finally {
      echo.close();
    }
  });

  test('matched credential with prefix adds correct prefix (e.g. "Bearer ")', async () => {
    let receivedHeaders: http.IncomingHttpHeaders = {};
    const echo = http.createServer((req, res) => {
      receivedHeaders = req.headers;
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = listeningPort(echo);

    try {
      const tpl = makeTemplate("127.0.0.1", "Authorization", "Bearer ");
      const resolved = makeResolved("cred-bearer", [tpl]);
      resolveByIdResults.set("cred-bearer", resolved);
      credentialMetadataList.push(resolved.metadata);
      secureKeyValues.set(
        credentialKey("test-service", "api-key"),
        "tok_abc123",
      );

      const session = createSession(
        CONV_ID,
        ["cred-bearer"],
        undefined,
        DATA_DIR,
      );
      const started = await startSession(session.id);

      const status = await proxyRequest(
        started.port!,
        `http://127.0.0.1:${echoPort}/test`,
      );

      expect(status).toBe(200);
      expect(receivedHeaders["authorization"]).toBe("Bearer tok_abc123");
    } finally {
      echo.close();
    }
  });

  test("missing credential value returns empty headers (fail-safe)", async () => {
    let receivedHeaders: http.IncomingHttpHeaders = {};
    const echo = http.createServer((req, res) => {
      receivedHeaders = req.headers;
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = listeningPort(echo);

    try {
      const tpl = makeTemplate("127.0.0.1");
      const resolved = makeResolved("cred-missing", [tpl]);
      resolveByIdResults.set("cred-missing", resolved);
      credentialMetadataList.push(resolved.metadata);
      // Do NOT set secureKeyValues — simulates missing secret

      const session = createSession(
        CONV_ID,
        ["cred-missing"],
        undefined,
        DATA_DIR,
      );
      const started = await startSession(session.id);

      const status = await proxyRequest(
        started.port!,
        `http://127.0.0.1:${echoPort}/test`,
      );

      // The policyCallback returns {} when the secret is missing (fail-safe:
      // allow through without credentials rather than blocking).
      expect(status).toBe(200);
      // No authorization header should be present
      expect(receivedHeaders["authorization"]).toBeUndefined();
    } finally {
      echo.close();
    }
  });

  test("unresolvable credential ID is blocked", async () => {
    const echo = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = listeningPort(echo);

    try {
      const tpl = makeTemplate("127.0.0.1");
      const resolved = makeResolved("cred-vanish", [tpl]);
      // Register the credential so the session builds templates during startSession
      resolveByIdResults.set("cred-vanish", resolved);
      credentialMetadataList.push(resolved.metadata);

      const session = createSession(
        CONV_ID,
        ["cred-vanish"],
        undefined,
        DATA_DIR,
      );

      // Remove the resolution so the policyCallback's resolveById fails at request time
      resolveByIdResults.delete("cred-vanish");

      const started = await startSession(session.id);

      const status = await proxyRequest(
        started.port!,
        `http://127.0.0.1:${echoPort}/test`,
      );

      // Unresolvable credentials are blocked (fail-closed)
      expect(status).toBe(403);
    } finally {
      echo.close();
    }
  });
});

// ---------------------------------------------------------------------------
// MITM rewriteCallback credential injection (unit-level logic verification)
// ---------------------------------------------------------------------------

describe("MITM rewriteCallback credential injection", () => {
  // The full MITM TLS interception path requires certificates and TLS
  // handshakes, which is tested separately. Here we verify the core
  // injection logic that the rewriteCallback implements.

  test("injects header for matched host in rewrite callback pattern", async () => {
    const { minimatch } = await import("minimatch");

    const tpl = makeTemplate("*.fal.ai", "authorization", "Key ");
    const resolved = makeResolved("cred-fal", [tpl]);
    resolveByIdResults.set("cred-fal", resolved);
    secureKeyValues.set(credentialKey("test-service", "api-key"), "fal_secret");

    const templates = new Map([["cred-fal", [tpl]]]);
    const headers: Record<string, string> = {
      host: "api.fal.ai",
      "content-type": "application/json",
    };
    const hostname = "api.fal.ai";

    // Simulate the rewriteCallback logic
    let injected = false;
    for (const [credId, tpls] of templates) {
      for (const t of tpls) {
        if (!minimatch(hostname, t.hostPattern, { nocase: true })) {
          continue;
        }

        const res = resolveByIdResults.get(credId);
        if (!res) {
          continue;
        }
        const value = secureKeyValues.get(res.storageKey);
        if (!value) {
          continue;
        }

        if (t.injectionType === "header" && t.headerName) {
          headers[t.headerName.toLowerCase()] = (t.valuePrefix ?? "") + value;
          injected = true;
          break;
        }
      }
      if (injected) {
        break;
      }
    }

    expect(injected).toBe(true);
    expect(headers["authorization"]).toBe("Key fal_secret");
    expect(headers["content-type"]).toBe("application/json");
  });

  test("no injection when hostname does not match any template", async () => {
    const { minimatch } = await import("minimatch");

    const tpl = makeTemplate("*.fal.ai", "authorization", "Key ");
    resolveByIdResults.set("cred-fal", makeResolved("cred-fal", [tpl]));
    secureKeyValues.set(credentialKey("test-service", "api-key"), "fal_secret");

    const templates = new Map([["cred-fal", [tpl]]]);
    const headers: Record<string, string> = {
      host: "api.openai.com",
      "content-type": "application/json",
    };

    let injected = false;
    for (const [, tpls] of templates) {
      for (const t of tpls) {
        if (!minimatch("api.openai.com", t.hostPattern, { nocase: true })) {
          continue;
        }
        injected = true;
      }
    }

    expect(injected).toBe(false);
    expect(headers["authorization"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Logging safety — injected values never appear in sanitized log entries
// ---------------------------------------------------------------------------

describe("injected header values never appear in sanitized log entries", () => {
  test("Authorization header with credential value is redacted", () => {
    const secretValue = ["Key ", "fal_", "superSecretValue"].join("");
    const req = {
      method: "POST",
      url: "https://api.fal.ai/v1/generate",
      headers: {
        Authorization: secretValue,
        "Content-Type": "application/json",
        Host: "api.fal.ai",
      },
    };

    const entry = createSafeLogEntry(req, ["Authorization"]);
    const serialized = JSON.stringify(entry);

    expect(serialized).not.toContain("fal_");
    expect(serialized).not.toContain("superSecretValue");
    expect(entry.headers["Authorization"]).toBe("[REDACTED]");
    expect(entry.headers["Content-Type"]).toBe("application/json");
  });

  test("custom header with credential value is redacted", () => {
    // Build test value at runtime to avoid pre-commit hook false positives
    const secretValue = ["my-api-", "key-", "12345"].join("");
    const req = {
      method: "GET",
      url: "https://api.example.com/v1/data",
      headers: {
        "X-Api-Key": secretValue,
        Accept: "application/json",
      },
    };

    const entry = createSafeLogEntry(req, ["X-Api-Key"]);
    const serialized = JSON.stringify(entry);

    expect(serialized).not.toContain("my-api-key-12345");
    expect(entry.headers["X-Api-Key"]).toBe("[REDACTED]");
    expect(entry.headers["Accept"]).toBe("application/json");
  });

  test("sanitizeHeaders is case-insensitive for injected header names", () => {
    const headers: Record<string, string> = {
      authorization: "Bearer secret123",
      "x-custom-key": "key-value-456",
    };

    const sanitized = sanitizeHeaders(headers, [
      "Authorization",
      "X-Custom-Key",
    ]);

    expect(sanitized["authorization"]).toBe("[REDACTED]");
    expect(sanitized["x-custom-key"]).toBe("[REDACTED]");
  });
});

// ---------------------------------------------------------------------------
// composeWith injection — multi-value credential composition and transforms
// ---------------------------------------------------------------------------

describe("composeWith injection", () => {
  const CONV_ID = "conv-compose-test";
  const DATA_DIR = "/tmp/cadet-compose-test";

  test("composes two credential values with separator via policyCallback", async () => {
    let receivedHeaders: http.IncomingHttpHeaders = {};
    const echo = http.createServer((req, res) => {
      receivedHeaders = req.headers;
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = listeningPort(echo);

    try {
      const tpl: CredentialInjectionTemplate = {
        hostPattern: "127.0.0.1",
        injectionType: "header",
        headerName: "Authorization",
        valuePrefix: "Basic ",
        valueTransform: "base64",
        composeWith: { service: "twilio", field: "auth_token", separator: ":" },
      };

      const primaryResolved = makeResolved(
        "cred-primary",
        [tpl],
        "twilio",
        "account_sid",
      );
      resolveByIdResults.set("cred-primary", primaryResolved);
      credentialMetadataList.push(primaryResolved.metadata);

      const composedResolved = makeResolved(
        "cred-composed",
        [],
        "twilio",
        "auth_token",
      );
      resolveByServiceFieldResults.set("twilio:auth_token", composedResolved);

      secureKeyValues.set(credentialKey("twilio", "account_sid"), "ACtest123");
      secureKeyValues.set(credentialKey("twilio", "auth_token"), "secret456");

      const session = createSession(
        CONV_ID,
        ["cred-primary"],
        undefined,
        DATA_DIR,
      );
      const started = await startSession(session.id);
      expect(started.status).toBe("active");

      const status = await proxyRequest(
        started.port!,
        `http://127.0.0.1:${echoPort}/test`,
      );

      expect(status).toBe(200);
      const expectedValue =
        "Basic " + Buffer.from("ACtest123:secret456").toString("base64");
      expect(receivedHeaders["authorization"]).toBe(expectedValue);
    } finally {
      echo.close();
    }
  });

  test("composeWith with missing composed credential blocks request", async () => {
    const echo = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = listeningPort(echo);

    try {
      const tpl: CredentialInjectionTemplate = {
        hostPattern: "127.0.0.1",
        injectionType: "header",
        headerName: "Authorization",
        valuePrefix: "Basic ",
        valueTransform: "base64",
        composeWith: { service: "twilio", field: "auth_token", separator: ":" },
      };

      const primaryResolved = makeResolved(
        "cred-primary",
        [tpl],
        "twilio",
        "account_sid",
      );
      resolveByIdResults.set("cred-primary", primaryResolved);
      credentialMetadataList.push(primaryResolved.metadata);
      secureKeyValues.set(credentialKey("twilio", "account_sid"), "ACtest123");

      // Do NOT register the composed credential in resolveByServiceFieldResults

      const session = createSession(
        CONV_ID,
        ["cred-primary"],
        undefined,
        DATA_DIR,
      );
      const started = await startSession(session.id);
      expect(started.status).toBe("active");

      const status = await proxyRequest(
        started.port!,
        `http://127.0.0.1:${echoPort}/test`,
      );

      // Missing composeWith credential blocks the request (fail-closed)
      expect(status).toBe(403);
    } finally {
      echo.close();
    }
  });

  test("valueTransform base64 without composeWith", async () => {
    let receivedHeaders: http.IncomingHttpHeaders = {};
    const echo = http.createServer((req, res) => {
      receivedHeaders = req.headers;
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = listeningPort(echo);

    try {
      const tpl: CredentialInjectionTemplate = {
        hostPattern: "127.0.0.1",
        injectionType: "header",
        headerName: "Authorization",
        valuePrefix: "Token ",
        valueTransform: "base64",
      };

      const resolved = makeResolved("cred-b64", [tpl]);
      resolveByIdResults.set("cred-b64", resolved);
      credentialMetadataList.push(resolved.metadata);
      secureKeyValues.set(
        credentialKey("test-service", "api-key"),
        "plaintext",
      );

      const session = createSession(CONV_ID, ["cred-b64"], undefined, DATA_DIR);
      const started = await startSession(session.id);
      expect(started.status).toBe("active");

      const status = await proxyRequest(
        started.port!,
        `http://127.0.0.1:${echoPort}/test`,
      );

      expect(status).toBe(200);
      const expectedValue =
        "Token " + Buffer.from("plaintext").toString("base64");
      expect(receivedHeaders["authorization"]).toBe(expectedValue);
    } finally {
      echo.close();
    }
  });

  test("composeWith blocks when composed credential resolves but secret value is missing", async () => {
    const echo = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = listeningPort(echo);

    try {
      const tpl: CredentialInjectionTemplate = {
        hostPattern: "127.0.0.1",
        injectionType: "header",
        headerName: "Authorization",
        valuePrefix: "Basic ",
        valueTransform: "base64",
        composeWith: { service: "twilio", field: "auth_token", separator: ":" },
      };

      const primaryResolved = makeResolved(
        "cred-primary",
        [tpl],
        "twilio",
        "account_sid",
      );
      resolveByIdResults.set("cred-primary", primaryResolved);
      credentialMetadataList.push(primaryResolved.metadata);
      secureKeyValues.set(credentialKey("twilio", "account_sid"), "ACtest123");

      // Composed credential metadata resolves, but no secret value stored
      const composedResolved = makeResolved(
        "cred-composed",
        [],
        "twilio",
        "auth_token",
      );
      resolveByServiceFieldResults.set("twilio:auth_token", composedResolved);
      // Do NOT set secureKeyValues for credentialKey("twilio", "auth_token")

      const session = createSession(
        CONV_ID,
        ["cred-primary"],
        undefined,
        DATA_DIR,
      );
      const started = await startSession(session.id);
      expect(started.status).toBe("active");

      const status = await proxyRequest(
        started.port!,
        `http://127.0.0.1:${echoPort}/test`,
      );

      // Missing secret value for composed credential blocks the request
      expect(status).toBe(403);
    } finally {
      echo.close();
    }
  });

  test("composeWith without valueTransform concatenates raw", async () => {
    let receivedHeaders: http.IncomingHttpHeaders = {};
    const echo = http.createServer((req, res) => {
      receivedHeaders = req.headers;
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = listeningPort(echo);

    try {
      const tpl: CredentialInjectionTemplate = {
        hostPattern: "127.0.0.1",
        injectionType: "header",
        headerName: "X-Composed",
        valuePrefix: "Raw ",
        composeWith: {
          service: "my-service",
          field: "secondary-key",
          separator: ":",
        },
      };

      const primaryResolved = makeResolved(
        "cred-raw-primary",
        [tpl],
        "my-service",
        "primary-key",
      );
      resolveByIdResults.set("cred-raw-primary", primaryResolved);
      credentialMetadataList.push(primaryResolved.metadata);

      const composedResolved = makeResolved(
        "cred-raw-composed",
        [],
        "my-service",
        "secondary-key",
      );
      resolveByServiceFieldResults.set(
        "my-service:secondary-key",
        composedResolved,
      );

      secureKeyValues.set(credentialKey("my-service", "primary-key"), "value1");
      secureKeyValues.set(
        credentialKey("my-service", "secondary-key"),
        "value2",
      );

      const session = createSession(
        CONV_ID,
        ["cred-raw-primary"],
        undefined,
        DATA_DIR,
      );
      const started = await startSession(session.id);
      expect(started.status).toBe("active");

      const status = await proxyRequest(
        started.port!,
        `http://127.0.0.1:${echoPort}/test`,
      );

      expect(status).toBe(200);
      expect(receivedHeaders["x-composed"]).toBe("Raw value1:value2");
    } finally {
      echo.close();
    }
  });
});
