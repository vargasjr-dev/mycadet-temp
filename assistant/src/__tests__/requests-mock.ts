/**
 * requests_mock-style test helper for HTTP and IPC calls.
 *
 * Replaces hand-rolled `mock.module` stubs of `ipc/cli-client.js` and inline
 * `globalThis.fetch` swaps with one declarative pattern: a test registers the
 * requests it expects and the responses it assumes, exercises the code under
 * test, then asserts on the recorded calls.
 *
 *   const ipc = useCliRequests();
 *   ipc.on("apps_refresh", { appId: "app-1", compiled: true });
 *   ipc.on({ method: "apps_refresh", params: { pathParams: { id: "x" } } }, { ... });
 *
 *   const http = mockHttp();
 *   http.on("GET", "/v1/apps", { status: 200, body: [] });
 *
 * Semantics (requests_mock-style):
 * - The newest matching registration wins (LIFO). A registration whose
 *   sequence is exhausted falls through to older registrations.
 * - A single response repeats on every matching call; an array response is a
 *   sequence consumed FIFO, one entry per call.
 * - CLI errors travel back as daemon error responses. HTTP errors throw.
 * - A function response receives the recorded request and returns the
 *   response dynamically.
 * - An unmatched CLI request fails the test at teardown, even if the command
 *   catches the error. HTTP throws NoMockMatchError. The gateway transport is
 *   the exception: it answers every method — registrations are consulted
 *   first, then per-test transport defaults, then a kernel
 *   `get_feature_flags` sentinel — because incidental `get_feature_flags`
 *   calls are ubiquitous in this suite.
 *
 * Channels reset automatically after each test. Register responses inside
 * a test or in `beforeEach`.
 *
 * Call useCliRequests() at suite scope. Each test gets a temporary daemon
 * socket so the real CLI client handles framing, responses and exit codes.
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock } from "bun:test";

import {
  IpcFrameReader,
  ipcListenOptions,
  resolveIpcEndpoint,
  writeMessage,
  writeStreamChunk,
  writeStreamEnd,
} from "@mycadet/ipc-server-utils";

import { getObjectProperty, isPlainObject } from "../util/object.js";

// ---------------------------------------------------------------------------
// Shared matching kernel
// ---------------------------------------------------------------------------

/** A recorded CLI/gateway IPC request. */
export interface IpcCallRecord {
  timeoutMs?: number;
  method: string;
  params?: Record<string, unknown>;
}

/** A recorded HTTP request (body is the JSON-parsed request body when parseable). */
export interface HttpRequestRecord {
  signal?: AbortSignal;
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

export class NoMockMatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoMockMatchError";
  }
}

/**
 * Response forms every channel accepts: a bare value, a `Response` (HTTP),
 * an `Error` (thrown), a function of the request, or an array (sequence).
 * See the file docblock for semantics.
 */
export type MockResponse<I> =
  | ((req: I) => unknown)
  | Error
  | MockResponse<I>[]
  | Response
  | Record<string, unknown>
  | Uint8Array
  | string
  | number
  | boolean
  | null;

/** Subset match: every key in `expected` must deep-match the same key in `actual`. */
function deepMatches(expected: unknown, actual: unknown): boolean {
  if (expected === actual) {
    return true;
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    return (
      expected.length === actual.length &&
      expected.every((entry, index) => deepMatches(entry, actual[index]))
    );
  }
  if (!isPlainObject(expected) || !isPlainObject(actual)) {
    return false;
  }
  return Object.keys(expected).every(
    (key) => key in actual && deepMatches(expected[key], actual[key]),
  );
}

interface CompiledMatcher<I> {
  match: (req: I) => boolean;
  describe: string;
}

interface Registration<I> {
  match: (req: I) => boolean;
  describe: string;
  /** FIFO sequence; empty = exhausted (no longer matches). */
  queue?: MockResponse<I>[];
  /** Single repeating response resolver. Present when queue is undefined. */
  respond?: (req: I) => unknown;
}

class MockChannel<I> {
  private registrations: Registration<I>[] = [];
  private callHistory: I[] = [];

  constructor(
    private readonly compileMatcher: (matcher: unknown) => CompiledMatcher<I>,
    private readonly describeRequest: (req: I) => string,
  ) {}

  on(matcher: unknown, response: MockResponse<I>): void {
    const { match, describe } = this.compileMatcher(matcher);
    if (typeof response === "function") {
      this.registrations.push({
        match,
        describe,
        respond: (req) => {
          const result = response(req);
          if (result instanceof Error) {
            throw result;
          }
          return result;
        },
      });
      return;
    }
    if (response instanceof Error) {
      this.registrations.push({
        match,
        describe,
        respond: () => {
          throw response;
        },
      });
      return;
    }
    if (Array.isArray(response)) {
      this.registrations.push({ match, describe, queue: [...response] });
      return;
    }
    this.registrations.push({ match, describe, respond: () => response });
  }

  dispatch(req: I, fallback?: () => unknown): unknown {
    for (let i = this.registrations.length - 1; i >= 0; i--) {
      const registration = this.registrations[i];
      if (registration.queue !== undefined && registration.queue.length === 0) {
        continue; // sequence exhausted — fall through to older registrations
      }
      if (!registration.match(req)) {
        continue;
      }
      this.callHistory.push(req);
      if (registration.queue !== undefined) {
        const next = registration.queue.shift();
        if (next !== undefined) {
          return this.resolve(next, req);
        }
        continue;
      }
      return registration.respond!(req);
    }
    if (fallback) {
      // Include calls answered by transport defaults in negative assertions.
      this.callHistory.push(req);
      return fallback();
    }
    throw new NoMockMatchError(this.unmatchedMessage(req));
  }

  history(): readonly I[] {
    return this.callHistory;
  }

  reset(): void {
    this.registrations = [];
    this.callHistory = [];
  }

  private resolve(response: MockResponse<I>, req: I): unknown {
    if (typeof response === "function") {
      const result = response(req);
      if (result instanceof Error) {
        throw result;
      }
      return result;
    }
    if (response instanceof Error) {
      throw response;
    }
    return response;
  }

  private unmatchedMessage(req: I): string {
    const lines = this.registrations
      .slice()
      .reverse()
      .map((registration, index) => {
        const remaining =
          registration.queue === undefined
            ? "repeats"
            : `${registration.queue.length} left`;
        return `  ${index + 1}. ${registration.describe} (${remaining})`;
      });
    const registered =
      lines.length > 0
        ? `\nRegistered handlers (newest first):\n${lines.join("\n")}`
        : "\nNo handlers registered.";
    return (
      `No mock registered for ${this.describeRequest(req)}.${registered}` +
      `\nRegister a response before the call, e.g. ipc.on(...) or mockHttp().on(...).`
    );
  }
}

// ---------------------------------------------------------------------------
// IPC channels (CLI daemon + gateway)
// ---------------------------------------------------------------------------

export type IpcMatcher =
  | string
  | RegExp
  | { method?: string; params?: Record<string, unknown> }
  | ((req: IpcCallRecord) => boolean);

function compileIpcMatcher(matcher: unknown): CompiledMatcher<IpcCallRecord> {
  if (typeof matcher === "string") {
    return { match: (req) => req.method === matcher, describe: matcher };
  }
  if (matcher instanceof RegExp) {
    return {
      match: (req) => matcher.test(req.method),
      describe: String(matcher),
    };
  }
  if (typeof matcher === "function") {
    return { match: (req) => matcher(req), describe: "(predicate)" };
  }
  const spec = isPlainObject(matcher) ? matcher : {};
  const method = typeof spec.method === "string" ? spec.method : undefined;
  const params = isPlainObject(spec.params) ? spec.params : undefined;
  return {
    match: (req) =>
      (method === undefined || req.method === method) &&
      (params === undefined ||
        (isPlainObject(req.params) && deepMatches(params, req.params))),
    describe: JSON.stringify(matcher),
  };
}

function describeIpcRequest(req: IpcCallRecord): string {
  return `IPC ${req.method} ${JSON.stringify(req.params ?? {})}`;
}

const unmatchedGatewayRequest = Symbol("unmatched gateway request");
const gatewayChannel = new MockChannel<IpcCallRecord>(
  compileIpcMatcher,
  describeIpcRequest,
);

function filterIpcCalls(
  channel: MockChannel<IpcCallRecord>,
  method: string | undefined,
): IpcCallRecord[] {
  const history = channel.history();
  if (method === undefined) {
    return [...history];
  }
  return history.filter((req) => req.method === method);
}

export interface IpcMockController {
  /** Register a response for matching IPC calls. Newest registration wins. */
  on(matcher: IpcMatcher, response: MockResponse<IpcCallRecord>): void;
  calls(method?: string): IpcCallRecord[];
  callCount(method?: string): number;
  lastCall(method?: string): IpcCallRecord | undefined;
}

/**
 * Transport-level controls unique to the gateway channel. The fake answers
 * every method (it never throws `NoMockMatchError` — incidental gateway
 * calls are ubiquitous in the suite), so tests shape what the transport says
 * to UN-registered requests instead.
 */
export interface GatewayTransportControls {
  /**
   * Results answered for methods no `.on` registration claimed. A key mapped
   * to `undefined` suppresses even the `get_feature_flags` sentinel for that
   * method. Replaces any previously set defaults.
   */
  setDefaults(results: Record<string, unknown>): void;
  /**
   * Simulate a failed socket connect: the persistent client throws
   * `IpcConnectError`, the one-shot `ipcCall` returns `undefined` (mirroring
   * the real module).
   */
  failConnect(opts?: { code?: string }): void;
  /**
   * Throw a transient (retryable) connect error for the first `n`
   * persistent-client calls; with `ipcCallError`, a non-retryable
   * `IpcCallError` instead. Consulted AFTER `.on` registrations, so a
   * registered response is never "failed" by these knobs.
   */
  failFirstN(n: number, opts?: { ipcCallError?: boolean }): void;
  /** Persistent-client `.call` invocations for `method` since the last reset. */
  persistentCallCount(method: string): number;
}

function ipcController(target: MockChannel<IpcCallRecord>): IpcMockController {
  return {
    on: (matcher, response) => target.on(matcher, response),
    calls: (method) => filterIpcCalls(target, method),
    callCount: (method) => filterIpcCalls(target, method).length,
    lastCall: (method) => {
      const list = filterIpcCalls(target, method);
      return list[list.length - 1];
    },
  };
}

/** The preload installs the transport and resets registrations after every test. */
export function useGatewayRequests(): IpcMockController &
  GatewayTransportControls {
  return {
    ...ipcController(gatewayChannel),
    setDefaults: (results) => {
      gatewayDefaults = { ...results };
    },
    failConnect: (opts) => {
      gatewayConnectError = true;
      if (opts?.code !== undefined) {
        gatewayConnectErrorCode = opts.code;
      }
    },
    failFirstN: (n, opts) => {
      gatewayFailFirstN = n;
      gatewayFailFirstNIpcCallError = opts?.ipcCallError ?? false;
    },
    persistentCallCount: (method) => gatewayPersistentCallCounts[method] ?? 0,
  };
}

/**
 * Build a `ok: false` IPC response with the typed failure fields
 * (`statusCode` / `errorCode` / `errorDetails` mirror the daemon's
 * RouteError envelope).
 */
export function ipcError(
  error: string,
  fields?: {
    statusCode?: number;
    errorCode?: string;
    errorDetails?: unknown;
  },
): Record<string, unknown> {
  const result: Record<string, unknown> = { ok: false, error };
  if (fields?.statusCode !== undefined) {
    result.statusCode = fields.statusCode;
  }
  if (fields?.errorCode !== undefined) {
    result.errorCode = fields.errorCode;
  }
  if (fields?.errorDetails !== undefined) {
    result.errorDetails = fields.errorDetails;
  }
  return result;
}

/**
 * Hook for the gateway transport fake (below): consult the gateway channel
 * FIRST, falling through to the per-test transport defaults when nothing
 * matches. An `Error`-instance response comes back as the resolved value so
 * the caller can apply the one-shot/persistent failure contract.
 */
export function dispatchGatewayIpcRequest(
  method: string,
  params?: Record<string, unknown>,
  timeoutMs?: number,
): { handled: boolean; value?: unknown } {
  try {
    const value = gatewayChannel.dispatch(
      {
        method,
        params,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      },
      () => unmatchedGatewayRequest,
    );
    return value === unmatchedGatewayRequest
      ? { handled: false }
      : { handled: true, value };
  } catch (error) {
    return { handled: true, value: error };
  }
}

// ---------------------------------------------------------------------------
// Gateway transport fake (installed globally once by test-preload.ts)
// ---------------------------------------------------------------------------

/**
 * Sentinel answered for `get_feature_flags` when neither a registration nor
 * a per-test default covers it. Keeps the response non-empty so
 * `initFeatureFlagOverrides()` does not enter its 7.75 s empty-result retry
 * loop in tests that build the CLI program or otherwise trigger flag
 * initialization. The key starts with a double underscore so it cannot
 * collide with any real registry-declared flag.
 */
const GET_FEATURE_FLAGS_SENTINEL: Record<string, boolean> = {
  __test_default__: false,
};

class FakeIpcCallError extends Error {
  readonly statusCode?: number;
  readonly errorCode?: string;
  readonly errorDetails?: unknown;

  constructor(
    message: string,
    fields: {
      statusCode?: number;
      errorCode?: string;
      errorDetails?: unknown;
    } = {},
  ) {
    super(message);
    this.name = "IpcCallError";
    if (fields.statusCode !== undefined) {
      this.statusCode = fields.statusCode;
    }
    if (fields.errorCode !== undefined) {
      this.errorCode = fields.errorCode;
    }
    if (fields.errorDetails !== undefined) {
      this.errorDetails = fields.errorDetails;
    }
  }
}

class FakeIpcConnectError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "IpcConnectError";
    if (code !== undefined) {
      this.code = code;
    }
  }
}

const RETRYABLE_CONNECT_CODES = new Set(["ENOENT", "ECONNREFUSED"]);

function isRetryableIpcConnectError(err: unknown): boolean {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = getObjectProperty(err, "code");
    return typeof code === "string" && RETRYABLE_CONNECT_CODES.has(code);
  }
  return false;
}

// Per-test transport state — cleared by resetRequestMockChannels.
let gatewayDefaults: Record<string, unknown> = {};
let gatewayConnectError = false;
let gatewayConnectErrorCode: string | undefined;
let gatewayFailFirstN = 0;
let gatewayFailFirstNIpcCallError = false;
const gatewayPersistentCallCounts: Record<string, number> = {};

function mockConnectError(): FakeIpcConnectError {
  return new FakeIpcConnectError(
    "Mock IPC socket error",
    gatewayConnectErrorCode ?? "ENOENT",
  );
}

/** The transport's answer for a method no `.on` registration claimed. */
function gatewayDefaultAnswer(method: string): unknown {
  if (method in gatewayDefaults) {
    return gatewayDefaults[method];
  }
  if (method === "get_feature_flags") {
    return GET_FEATURE_FLAGS_SENTINEL;
  }
  return undefined;
}

class FakePersistentIpcClient extends EventEmitter {
  async call(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    gatewayPersistentCallCounts[method] =
      (gatewayPersistentCallCounts[method] ?? 0) + 1;
    const dispatched = dispatchGatewayIpcRequest(method, params, timeoutMs);
    if (dispatched.handled) {
      if (dispatched.value instanceof Error) {
        throw dispatched.value;
      }
      return dispatched.value;
    }
    if (gatewayFailFirstN > 0) {
      gatewayFailFirstN--;
      if (gatewayFailFirstNIpcCallError) {
        throw new FakeIpcCallError("Mock deterministic gateway error");
      }
      throw mockConnectError();
    }
    if (gatewayConnectError) {
      throw mockConnectError();
    }
    return gatewayDefaultAnswer(method);
  }

  destroy(): void {
    /* no-op */
  }
}

/**
 * Swap `@mycadet/gateway-client/ipc-client` for the channel-backed fake.
 * Registered once in the test preload so every test file gets a no-op IPC
 * layer by default — no test accidentally connects to a real gateway socket.
 */
export function installGatewayIpcMock(): void {
  // Named exports here must cover every ipc-client symbol the package barrel
  // re-exports. Bun's mock replaces that module for relative and package
  // imports, so a missing name fails assistant tests at load time.
  mock.module("@mycadet/gateway-client/ipc-client", () => ({
    ipcCall: async (
      _socketPath: string,
      method: string,
      params?: Record<string, unknown>,
      _logger?: unknown,
      timeoutMs?: number,
    ): Promise<unknown> => {
      const dispatched = dispatchGatewayIpcRequest(method, params, timeoutMs);
      if (dispatched.handled) {
        // Real ipcCall returns undefined on failure — mirror that behavior.
        return dispatched.value instanceof Error ? undefined : dispatched.value;
      }
      if (gatewayConnectError) {
        // Real ipcCall returns undefined on failure — mirror that behavior.
        return undefined;
      }
      return gatewayDefaultAnswer(method);
    },
    IpcCallError: FakeIpcCallError,
    IpcConnectError: FakeIpcConnectError,
    isRetryableIpcConnectError,
    PersistentIpcClient: FakePersistentIpcClient,
  }));
}

// ---------------------------------------------------------------------------
// CLI daemon fixture
// ---------------------------------------------------------------------------

export function useCliRequests(): IpcMockController {
  const channel = new MockChannel<IpcCallRecord>(
    compileIpcMatcher,
    describeIpcRequest,
  );

  let cleanup: (() => Promise<void>) | undefined;
  let unmatched: NoMockMatchError | undefined;
  beforeEach(async () => {
    const sockets = new Set<Socket>();
    const previousDir = process.env.ASSISTANT_IPC_SOCKET_DIR;
    const originalExit = process.exit;
    const originalExitCode = process.exitCode;
    const dir = mkdtempSync(join(tmpdir(), "cadet-cli-"));
    process.env.ASSISTANT_IPC_SOCKET_DIR = dir;
    const { path } = resolveIpcEndpoint("assistant", {
      workspaceDir: process.env.CADET_WORKSPACE_DIR!,
    });
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      const reader = new IpcFrameReader(
        ({ id, method, params }) => {
          try {
            if (!method) {
              throw new Error("Missing IPC method");
            }
            const response = channel.dispatch({ method, params });
            replyToCli(socket, id, response);
          } catch (err) {
            // A command may catch an IPC failure. Still fail the test on an unregistered request.
            if (err instanceof NoMockMatchError) {
              unmatched = err;
            }
            writeMessage(socket, {
              id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        },
        () => socket.destroy(),
      );
      socket.on("data", (chunk) => reader.push(Buffer.from(chunk)));
    });
    cleanup = async () => {
      process.exit = originalExit;
      process.exitCode = originalExitCode;
      if (previousDir === undefined) {
        delete process.env.ASSISTANT_IPC_SOCKET_DIR;
      } else {
        process.env.ASSISTANT_IPC_SOCKET_DIR = previousDir;
      }
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
      channel.reset();
    };
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(ipcListenOptions(path), resolve);
    });
    // Stop the command at the real exit boundary without terminating Bun.
    process.exit = (code): never => {
      process.exitCode = Number(code ?? process.exitCode ?? 0);
      throw new Error(`process.exit(${process.exitCode})`);
    };
  });
  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
    if (unmatched) {
      const error = unmatched;
      unmatched = undefined;
      throw error;
    }
  });
  return ipcController(channel);
}

function replyToCli(socket: Socket, id: string, value: unknown): void {
  const payload = isPlainObject(value) ? value : {};
  const headers = isPlainObject(payload.headers) ? payload.headers : {};
  const bytes = value instanceof Uint8Array ? value : payload.bytes;
  if (bytes instanceof Uint8Array) {
    writeMessage(
      socket,
      {
        id,
        headers: { ...headers, "content-length": String(bytes.byteLength) },
      },
      bytes,
    );
    return;
  }
  if ("stream" in payload) {
    writeMessage(socket, {
      id,
      headers: { ...headers, "transfer-encoding": "chunked" },
    });
    const chunks = Array.isArray(payload.stream)
      ? payload.stream
      : [payload.stream];
    for (const chunk of chunks) {
      writeStreamChunk(socket, encodeChunk(chunk));
    }
    writeStreamEnd(socket);
    return;
  }
  writeMessage(socket, { ...normalizeCliResponse(value), id });
}

function normalizeCliResponse(value: unknown): Record<string, unknown> {
  if (isPlainObject(value)) {
    if (typeof value.error === "string") {
      const result: Record<string, unknown> = { ok: false, error: value.error };
      if (typeof value.statusCode === "number") {
        result.statusCode = value.statusCode;
      }
      if (typeof value.errorCode === "string") {
        result.errorCode = value.errorCode;
      }
      if (value.errorDetails !== undefined) {
        result.errorDetails = value.errorDetails;
      }
      return result;
    }
    if (
      typeof value.ok === "boolean" &&
      ("result" in value || "error" in value)
    ) {
      // Full CliIpcCallResult passthrough. A bare result that merely CONTAINS
      // an `ok` field (APIs echo ok:true in their payloads) must still be
      // wrapped, so requiring a result/error key disambiguates the envelope.
      return value;
    }
  }
  return { ok: true, result: value };
}

function encodeChunk(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (typeof value === "string") {
    return new TextEncoder().encode(value);
  }
  return new TextEncoder().encode(JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// HTTP channel (globalThis.fetch)
// ---------------------------------------------------------------------------

export type HttpMatcher =
  | string
  | RegExp
  | { method?: string; url?: string; path?: string; body?: unknown }
  | ((req: HttpRequestRecord) => boolean);

function compileHttpMatcher(
  matcher: unknown,
): CompiledMatcher<HttpRequestRecord> {
  if (typeof matcher === "string") {
    return { match: (req) => req.url.includes(matcher), describe: matcher };
  }
  if (matcher instanceof RegExp) {
    return {
      match: (req) => matcher.test(req.url),
      describe: String(matcher),
    };
  }
  if (typeof matcher === "function") {
    return { match: (req) => matcher(req), describe: "(predicate)" };
  }
  const spec = isPlainObject(matcher) ? matcher : {};
  const method =
    typeof spec.method === "string" ? spec.method.toUpperCase() : undefined;
  const url = typeof spec.url === "string" ? spec.url : undefined;
  const path = typeof spec.path === "string" ? spec.path : undefined;
  const body = spec.body;
  return {
    match: (req) =>
      (method === undefined || req.method === method) &&
      (url === undefined || req.url.includes(url)) &&
      (path === undefined || req.url.includes(path)) &&
      (body === undefined ||
        (req.body !== undefined && deepMatches(body, req.body))),
    describe: JSON.stringify(matcher),
  };
}

function describeHttpRequest(req: HttpRequestRecord): string {
  return `${req.method} ${req.url}`;
}

function headersToRecord(
  headers: HeadersInit | undefined,
): Record<string, string> {
  if (headers === undefined) {
    return {};
  }
  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  if (Array.isArray(headers)) {
    const record: Record<string, string> = {};
    for (const entry of headers) {
      const key = entry[0];
      const value = entry[1];
      if (key !== undefined && value !== undefined) {
        record[key] = value;
      }
    }
    return record;
  }
  return { ...headers };
}

function toHttpRequestRecord(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): HttpRequestRecord {
  const url = input instanceof Request ? input.url : String(input);
  const method = (
    init?.method ?? (input instanceof Request ? input.method : "GET")
  ).toUpperCase();
  const headers = headersToRecord(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  const rawBody = init?.body;
  let body: unknown;
  if (typeof rawBody === "string") {
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = rawBody;
    }
  } else if (rawBody !== undefined) {
    body = rawBody;
  }
  const signal =
    init?.signal ?? (input instanceof Request ? input.signal : undefined);
  return { url, method, headers, body, ...(signal ? { signal } : {}) };
}

function isResponseEnvelope(value: Record<string, unknown>): boolean {
  return (
    typeof value.status === "number" || "body" in value || "headers" in value
  );
}

function toResponse(value: unknown): Response {
  if (value instanceof Response) {
    return value;
  }
  if (isPlainObject(value) && isResponseEnvelope(value)) {
    const status = typeof value.status === "number" ? value.status : 200;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (isPlainObject(value.headers)) {
      for (const [key, headerValue] of Object.entries(value.headers)) {
        headers[key] = String(headerValue);
      }
    }
    const payload = "body" in value ? value.body : undefined;
    const text =
      typeof payload === "string"
        ? payload
        : payload === undefined
          ? "null"
          : JSON.stringify(payload);
    return new Response(text, { status, headers });
  }
  if (typeof value === "string") {
    return new Response(value, { status: 200 });
  }
  return new Response(JSON.stringify(value ?? null), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

let httpChannel: MockChannel<HttpRequestRecord> | undefined;
let originalFetch: typeof globalThis.fetch | undefined;

const mockedFetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const channel = httpChannel;
    const real = originalFetch;
    if (channel === undefined || real === undefined) {
      throw new Error(
        "mockHttp() channel is not active — did resetRequestMockChannels() run mid-test?",
      );
    }
    const value = channel.dispatch(toHttpRequestRecord(input, init));
    return toResponse(await value);
  },
  { preconnect: () => {} },
);

function filterHttpCalls(
  channel: MockChannel<HttpRequestRecord>,
  method: string | undefined,
): HttpRequestRecord[] {
  const history = channel.history();
  if (method === undefined) {
    return [...history];
  }
  const upper = method.toUpperCase();
  return history.filter((req) => req.method === upper);
}

export interface HttpMockController {
  /** Register a response for matching requests. Newest registration wins. */
  on(matcher: HttpMatcher, response: MockResponse<HttpRequestRecord>): void;
  on(
    method: string,
    url: string,
    response: MockResponse<HttpRequestRecord>,
  ): void;
  calls(method?: string): HttpRequestRecord[];
  callCount(method?: string): number;
  lastCall(method?: string): HttpRequestRecord | undefined;
}

/** Mock HTTP at the `globalThis.fetch` boundary. Restored on channel reset. */
export function mockHttp(): HttpMockController {
  if (httpChannel === undefined) {
    httpChannel = new MockChannel<HttpRequestRecord>(
      compileHttpMatcher,
      describeHttpRequest,
    );
  }
  if (originalFetch === undefined) {
    originalFetch = globalThis.fetch;
    globalThis.fetch = mockedFetch;
  }
  const channel = httpChannel;
  return {
    on: (
      ...args:
        | [matcher: HttpMatcher, response: MockResponse<HttpRequestRecord>]
        | [
            method: string,
            url: string,
            response: MockResponse<HttpRequestRecord>,
          ]
    ) => {
      if (args.length === 3) {
        channel.on({ method: args[0], url: args[1] }, args[2]);
        return;
      }
      channel.on(args[0], args[1]);
    },
    calls: (method) => filterHttpCalls(channel, method),
    callCount: (method) => filterHttpCalls(channel, method).length,
    lastCall: (method) => {
      const list = filterHttpCalls(channel, method);
      return list[list.length - 1];
    },
  };
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/**
 * Clear the gateway and HTTP channels and restore the real fetch. Registered
 * once as a global `afterEach` in test-preload.ts — per-test isolation is
 * automatic; tests never call this themselves.
 */
export function resetRequestMockChannels(): void {
  gatewayChannel.reset();
  gatewayDefaults = {};
  gatewayConnectError = false;
  gatewayConnectErrorCode = undefined;
  gatewayFailFirstN = 0;
  gatewayFailFirstNIpcCallError = false;
  for (const key of Object.keys(gatewayPersistentCallCounts)) {
    delete gatewayPersistentCallCounts[key];
  }
  if (originalFetch !== undefined) {
    globalThis.fetch = originalFetch;
    originalFetch = undefined;
  }
  httpChannel = undefined;
}
