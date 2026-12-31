import { Socket } from "node:net";
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { writeMessage } from "@mycadet/ipc-server-utils";

import { useCompletedMigrations } from "../__tests__/helpers/completed-migrations.js";
import { useSuiteEnv } from "../__tests__/helpers/test-env.js";
import { ipcError, useCliRequests } from "../__tests__/requests-mock.js";
import { AssistantIpcServer } from "./assistant-server.js";
import {
  cliIpcCall,
  cliIpcCallBinary,
  cliIpcCallStream,
  exitFromIpcResult,
} from "./cli-client.js";

// Ensure tests use a workspace-based socket path rather than any pre-existing
// system socket (e.g. stale root-owned /run/assistant-ipc/assistant.sock).
useSuiteEnv("ASSISTANT_IPC_SOCKET_DIR", undefined);

// ---------------------------------------------------------------------------
// Fixture routes
// ---------------------------------------------------------------------------

const STREAM_FIXTURE_ROUTE = {
  operationId: "stream_fixture",
  handler: async () => ({
    stream: new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode("chunk1"));
        ctrl.enqueue(new TextEncoder().encode("chunk2"));
        ctrl.close();
      },
    }),
    headers: { "x-fixture": "streaming" },
  }),
};

const BINARY_FIXTURE_ROUTE = {
  operationId: "binary_fixture",
  handler: async () => ({
    binary: new TextEncoder().encode("hello"),
    headers: { "content-type": "application/octet-stream" },
  }),
};

let slowStreamAborted = false;
const SLOW_STREAM_FIXTURE_ROUTE = {
  operationId: "slow_stream_fixture",
  // Delays 50 ms before returning the stream so the test can destroy the
  // socket first, exercising the sendStreamingResponse early-return path.
  handler: async (params: { abortSignal?: AbortSignal }) => {
    slowStreamAborted = false;
    const signal = params.abortSignal;
    signal?.addEventListener(
      "abort",
      () => {
        slowStreamAborted = true;
      },
      { once: true },
    );
    await new Promise((r) => setTimeout(r, 50));
    return {
      stream: new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.close();
        },
      }),
      headers: {} satisfies Record<string, string>,
    };
  },
};

let cancelAborted = false;
const CANCEL_FIXTURE_ROUTE = {
  operationId: "cancel_fixture",
  // Returns a stream immediately that holds open until the abortSignal fires.
  // This lets cliIpcCallStream resolve (opening envelope arrives), then the
  // test can call abort() and verify the signal is delivered to the handler.
  handler: async (params: { abortSignal?: AbortSignal }) => {
    cancelAborted = false;
    const signal = params.abortSignal;
    return {
      stream: new ReadableStream<Uint8Array>({
        start(ctrl) {
          if (signal?.aborted) {
            cancelAborted = true;
            ctrl.error(new DOMException("Aborted", "AbortError"));
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              cancelAborted = true;
              ctrl.error(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
          // Hold open — no close() until aborted
        },
      }),
      headers: {} satisfies Record<string, string>,
    };
  },
};

let server: AssistantIpcServer | null = null;

async function startServer(): Promise<void> {
  server = new AssistantIpcServer({ watchdogIntervalMs: 0 });
  for (const route of [
    STREAM_FIXTURE_ROUTE,
    BINARY_FIXTURE_ROUTE,
    CANCEL_FIXTURE_ROUTE,
    SLOW_STREAM_FIXTURE_ROUTE,
  ]) {
    server["methods"].set(route.operationId, route.handler);
  }
  await server.start();
  await new Promise((r) => setTimeout(r, 50));
}

afterEach(() => {
  server?.stop();
  server = null;
  cancelAborted = false;
  slowStreamAborted = false;
});

// ---------------------------------------------------------------------------
// cliIpcCallStream tests
// ---------------------------------------------------------------------------

useCompletedMigrations();

describe("cliIpcCallStream", () => {
  test("resolves ok with correct headers", async () => {
    await startServer();
    const r = await cliIpcCallStream("stream_fixture");
    expect(r.ok).toBe(true);
    if (!r.ok) {
      return;
    }
    expect(r.headers["x-fixture"]).toBe("streaming");
    // Drain the body to avoid resource leaks
    const reader = r.body.getReader();
    while (true) {
      const { done } = await reader.read();
      if (done) {
        break;
      }
    }
  });

  test("chunks arrive in order", async () => {
    await startServer();
    const r = await cliIpcCallStream("stream_fixture");
    expect(r.ok).toBe(true);
    if (!r.ok) {
      return;
    }

    const chunks: string[] = [];
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(dec.decode(value));
    }
    expect(chunks.join("")).toBe("chunk1chunk2");
  });

  test("abort() cancels mid-stream", async () => {
    await startServer();
    const r = await cliIpcCallStream("cancel_fixture");
    expect(r.ok).toBe(true);
    if (!r.ok) {
      return;
    }

    const bodyReader = r.body.getReader();
    r.abort();

    // The stream should error after abort — either DOMException or connection close
    try {
      await bodyReader.read();
    } catch (err) {
      expect(err).toBeDefined();
    }

    // Give the server a tick to process the $cancel envelope
    await new Promise((res) => setTimeout(res, 200));
    expect(cancelAborted).toBe(true);
  });

  test("returns ok: false when no server", async () => {
    const r = await cliIpcCallStream("stream_fixture");
    expect(r.ok).toBe(false);
  });

  test("body.cancel() sends $cancel to server (Fix F)", async () => {
    await startServer();
    const r = await cliIpcCallStream("cancel_fixture");
    expect(r.ok).toBe(true);
    if (!r.ok) {
      return;
    }

    // Cancel the ReadableStream body — the cancel() callback should call abort()
    // which sends $cancel on the wire and ends the socket.
    await r.body.cancel();

    // Give the server a tick to process the $cancel envelope
    await new Promise((res) => setTimeout(res, 200));
    expect(cancelAborted).toBe(true);
  });

  test("abortController cleaned up when socket destroyed before stream starts (Fix E)", async () => {
    await startServer();
    const socketPath = server!.getSocketPath();

    // Use a raw socket so we can destroy it immediately after sending the
    // request, before slow_stream_fixture's 50ms handler delay expires.
    const rawSocket = new Socket();
    await new Promise<void>((res) => rawSocket.connect(socketPath, res));
    writeMessage(rawSocket, {
      id: crypto.randomUUID(),
      method: "slow_stream_fixture",
      params: {},
    });
    rawSocket.destroy();

    // Wait for the handler to complete and sendStreamingResponse to run
    await new Promise((res) => setTimeout(res, 200));

    // Handler's abortSignal fired → confirms abort+delete ran in the
    // sendStreamingResponse early-return (socket already destroyed) path.
    expect(slowStreamAborted).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// cliIpcCallBinary tests
// ---------------------------------------------------------------------------

describe("cliIpcCallBinary", () => {
  test("returns bytes from binary route", async () => {
    await startServer();
    const r = await cliIpcCallBinary("binary_fixture");
    expect(r.ok).toBe(true);
    if (!r.ok) {
      return;
    }
    expect(new TextDecoder().decode(r.bytes)).toBe("hello");
    expect(r.headers["content-type"]).toBe("application/octet-stream");
  });

  test("returns ok: false when no server", async () => {
    const r = await cliIpcCallBinary("binary_fixture");
    expect(r.ok).toBe(false);
  });
});

/**
 * Unit tests for exitFromIpcResult exit-code matrix and daemon-down message.
 */

// ---------------------------------------------------------------------------
// Exit-code matrix tests
// ---------------------------------------------------------------------------

describe("exitFromIpcResult", () => {
  let exitSpy: ReturnType<typeof spyOn>;
  let stderrSpy: ReturnType<typeof spyOn>;

  const setupSpies = () => {
    exitSpy = spyOn(process, "exit").mockImplementation((code?: number) => {
      throw new Error(`exit:${code}`);
    });
    stderrSpy = spyOn(process.stderr, "write").mockImplementation(() => true);
  };

  afterEach(() => {
    exitSpy?.mockRestore();
    stderrSpy?.mockRestore();
  });

  test("statusCode undefined → exit 10 (transport error)", () => {
    setupSpies();
    expect(() =>
      exitFromIpcResult({ ok: false, error: "Can't connect" }),
    ).toThrow("exit:10");
  });

  test("statusCode 404 → exit 2 (4xx)", () => {
    setupSpies();
    expect(() =>
      exitFromIpcResult({ ok: false, error: "Not found", statusCode: 404 }),
    ).toThrow("exit:2");
  });

  test("statusCode 422 → exit 2 (4xx boundary)", () => {
    setupSpies();
    expect(() =>
      exitFromIpcResult({ ok: false, error: "Unprocessable", statusCode: 422 }),
    ).toThrow("exit:2");
  });

  test("statusCode 500 → exit 3 (5xx)", () => {
    setupSpies();
    expect(() =>
      exitFromIpcResult({ ok: false, error: "Server error", statusCode: 500 }),
    ).toThrow("exit:3");
  });

  test("statusCode 503 → exit 3 (5xx boundary)", () => {
    setupSpies();
    expect(() =>
      exitFromIpcResult({ ok: false, error: "Unavailable", statusCode: 503 }),
    ).toThrow("exit:3");
  });

  test("statusCode 302 → exit 1 (generic fallback)", () => {
    setupSpies();
    expect(() =>
      exitFromIpcResult({ ok: false, error: "Redirect", statusCode: 302 }),
    ).toThrow("exit:1");
  });

  test("writes error message to stderr", () => {
    setupSpies();
    expect(() =>
      exitFromIpcResult({
        ok: false,
        error: "Something went wrong",
        statusCode: 404,
      }),
    ).toThrow();
    expect(stderrSpy).toHaveBeenCalledWith("Something went wrong\n");
  });

  test("falls back to 'Unknown error' when error is undefined", () => {
    setupSpies();
    expect(() => exitFromIpcResult({ ok: false })).toThrow("exit:10");
    expect(stderrSpy).toHaveBeenCalledWith("Unknown error\n");
  });
});

// ---------------------------------------------------------------------------
// Daemon-down message test
// ---------------------------------------------------------------------------

describe("daemon-down message", () => {
  test("contains socket path and assistant status hint", async () => {
    // Attempt to connect to a non-existent socket and check the error message

    const r = await cliIpcCall("any_method", {}, { timeoutMs: 100 });
    expect(r.ok).toBe(false);
    if (r.ok) {
      return;
    }
    expect(r.error).toContain("connect to the assistant at ");
    expect(r.error).toContain("assistant status");
  });
});
describe("CLI requests against a temporary daemon", () => {
  const ipc = useCliRequests();

  test("matches serialized requests and falls back after the response queue runs out", async () => {
    ipc.on("read", { value: 3 });
    ipc.on({ method: "read", params: { key: "a" } }, [
      { value: 1 },
      { value: 2 },
    ]);
    for (const value of [1, 2, 3]) {
      expect(
        await cliIpcCall("read", { key: "a", missing: undefined }),
      ).toEqual({
        ok: true,
        result: { value },
      });
    }
    expect(ipc.calls()).toHaveLength(3);
    expect(ipc.calls()[0]).toStrictEqual({
      method: "read",
      params: { key: "a" },
    });
  });

  test("returns structured daemon errors", async () => {
    const error = ipcError("conflict", {
      statusCode: 409,
      errorCode: "CONFLICT",
      errorDetails: { key: "a" },
    });
    ipc.on("write", error);
    expect(await cliIpcCall("write")).toEqual({
      ok: false,
      error: "conflict",
      statusCode: 409,
      errorCode: "CONFLICT",
      errorDetails: { key: "a" },
    });
  });

  test("serves binary and chunked responses", async () => {
    const bytes = new Uint8Array([0, 255, 1]);
    ipc.on("download", bytes);
    const binary = await cliIpcCallBinary("download");
    expect(binary.ok).toBe(true);
    if (binary.ok) {
      expect(Array.from(binary.bytes)).toEqual(Array.from(bytes));
    }
    ipc.on("watch", { stream: ["one", "two"] });
    const stream = await cliIpcCallStream("watch");
    expect(stream.ok).toBe(true);
    if (stream.ok) {
      expect(await new Response(stream.body).text()).toBe("onetwo");
    }
  });
});
