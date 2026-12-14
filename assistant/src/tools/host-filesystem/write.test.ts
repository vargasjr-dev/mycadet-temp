import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, mock, test } from "bun:test";

import type { HostFileInput } from "../../daemon/host-file-proxy.js";
import {
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
} from "../../runtime/assistant-event-hub.js";
import type { ToolContext, ToolExecutionResult } from "../types.js";
import { hostFileWriteTool } from "./write.js";

// Mock HostFileProxy singleton so proxy delegation tests can control it.
let mockFileProxyAvailable = false;
let mockFileProxyRequestFn: (
  input: HostFileInput,
  conversationId: string,
  signal?: AbortSignal,
) => Promise<ToolExecutionResult> = () =>
  Promise.resolve({ content: "", isError: false });

mock.module("../../daemon/host-file-proxy.js", () => ({
  HostFileProxy: {
    get instance() {
      return {
        isAvailable: () => mockFileProxyAvailable,
        request: mockFileProxyRequestFn,
      };
    },
  },
}));

const testDirs: string[] = [];

function makeContext(): ToolContext {
  return {
    workingDir: "/tmp",
    conversationId: "test-conversation",
    trustClass: "guardian",
  };
}

afterEach(() => {
  for (const dir of testDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  mockFileProxyAvailable = false;
  mockFileProxyRequestFn = () =>
    Promise.resolve({ content: "", isError: false });
});

setBroadcastOverrideForTesting(() => {});
setHubClientsForTesting({
  listClientsByCapability: () => [],
});

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "host-write-test-")));
  testDirs.push(dir);
  return dir;
}

function makeTransportContext(
  workingDir: string,
  transportInterface: ToolContext["transportInterface"],
): ToolContext {
  return {
    workingDir,
    conversationId: "test-conv",
    trustClass: "guardian",
    transportInterface,
  };
}

describe("host_file_write cross-client guards", () => {
  test("returns 'no client' error on web transport when proxy unavailable and no targetClientId", async () => {
    const workingDir = makeTempDir();
    const result = await hostFileWriteTool.execute(
      { path: "/some/host/path.txt", content: "hello" },
      makeTransportContext(workingDir, "web"),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "The Cadet desktop app is needed to access files on your computer",
    );
    expect(result.content).toContain("https://mycadet.ai/downloads");
  });

  test("returns 'specified client disconnected' error when targetClientId set but proxy unavailable on web", async () => {
    const workingDir = makeTempDir();
    const result = await hostFileWriteTool.execute(
      {
        path: "/some/host/path.txt",
        content: "hello",
        target_client_id: "abc-123",
      },
      makeTransportContext(workingDir, "web"),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      'target client "abc-123" is no longer connected',
    );
  });

  test("falls through to local fs on macos transport when proxy unavailable", async () => {
    const workingDir = makeTempDir();
    const destFile = join(workingDir, "out.txt");
    const result = await hostFileWriteTool.execute(
      { path: destFile, content: "hello" },
      makeTransportContext(workingDir, "macos"),
    );
    // Proves the guard did NOT fire on macOS — local write succeeded.
    expect(result.isError).toBe(false);
    expect(existsSync(destFile)).toBe(true);
  });

  test("does NOT reject on macos transport with a stale target_client_id when proxy unavailable (regression: P2 fix)", async () => {
    const workingDir = makeTempDir();
    const destFile = join(workingDir, "stale-target.txt");
    const result = await hostFileWriteTool.execute(
      { path: destFile, content: "hello", target_client_id: "stale-mac" },
      makeTransportContext(workingDir, "macos"),
    );
    // The disconnected-target guard is scoped to non-host-proxy transports
    // (!supportsHostProxy). On macos, a stale target_client_id auto-filled
    // from a prior cross-client turn must be silently ignored and the local
    // write must succeed, NOT reject with "target client ... is no longer
    // connected".
    expect(result.isError).toBe(false);
    expect(existsSync(destFile)).toBe(true);
  });

  test("rejects when target_client_id is set but transport metadata is missing (legacy/backwards-compat path)", async () => {
    const workingDir = makeTempDir();
    const destFile = join(workingDir, "should-not-exist.txt");
    const result = await hostFileWriteTool.execute(
      { path: destFile, content: "hello", target_client_id: "abc-123" },
      // transportInterface intentionally undefined (legacy callers).
      makeTransportContext(workingDir, undefined),
    );
    // Without transport metadata, falling through to local fs would
    // silently target the daemon container. The guard fires for undefined
    // transport AND non-host-proxy transports — only macos turns skip it.
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      'target client "abc-123" is no longer connected',
    );
    expect(existsSync(destFile)).toBe(false);
  });
});

describe("host_file_write tool", () => {
  test("rejects relative paths", async () => {
    const result = await hostFileWriteTool.execute(
      { path: "relative.txt", content: "hi" },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("must be absolute");
  });

  test("rejects non-string content", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-write-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "out.txt");

    const result = await hostFileWriteTool.execute(
      { path: filePath, content: 42 },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      'Invalid input for tool "host_file_write"',
    );
  });

  test("writes new file and returns diff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-write-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "nested", "new.txt");

    const result = await hostFileWriteTool.execute(
      { path: filePath, content: "new content" },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, "utf-8")).toBe("new content");
    expect(result.diff).toEqual({
      filePath,
      oldContent: "",
      newContent: "new content",
      isNewFile: true,
    });
  });

  test("overwrites existing file and returns previous content in diff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-write-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "existing.txt");

    await hostFileWriteTool.execute(
      { path: filePath, content: "old" },
      makeContext(),
    );
    const result = await hostFileWriteTool.execute(
      { path: filePath, content: "updated" },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    expect(readFileSync(filePath, "utf-8")).toBe("updated");
    expect(result.diff).toEqual({
      filePath,
      oldContent: "old",
      newContent: "updated",
      isNewFile: false,
    });
  });

  test("rejects missing path parameter", async () => {
    const result = await hostFileWriteTool.execute(
      { content: "data" },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      'Invalid input for tool "host_file_write"',
    );
  });

  test("rejects non-string path", async () => {
    const result = await hostFileWriteTool.execute(
      { path: 123, content: "data" },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      'Invalid input for tool "host_file_write"',
    );
  });

  test("success message contains the file path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-write-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "msg-check.txt");

    const result = await hostFileWriteTool.execute(
      { path: filePath, content: "check" },
      makeContext(),
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain(`Successfully wrote to ${filePath}`);
  });

  test("new file message includes line count", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-write-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "lines.txt");

    const result = await hostFileWriteTool.execute(
      {
        path: filePath,
        content: "line1\nline2\nline3",
      },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("new file");
    expect(result.content).toContain("3 lines");
  });

  test("writes empty string content", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-write-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "empty.txt");

    const result = await hostFileWriteTool.execute(
      { path: filePath, content: "" },
      makeContext(),
    );
    expect(result.isError).toBe(false);
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, "utf-8")).toBe("");
  });

  test("creates nested parent directories", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-write-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "a", "b", "c", "deep.txt");

    const result = await hostFileWriteTool.execute(
      { path: filePath, content: "deep" },
      makeContext(),
    );
    expect(result.isError).toBe(false);
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, "utf-8")).toBe("deep");
  });

  test("passes target_client_id to HostFileProxy.instance.request", async () => {
    const capturedInputs: HostFileInput[] = [];
    mockFileProxyAvailable = true;
    mockFileProxyRequestFn = async (input) => {
      capturedInputs.push(input);
      return { content: "proxied write", isError: false };
    };

    await hostFileWriteTool.execute(
      {
        path: "/host/output.txt",
        content: "hello",
        target_client_id: "client-x",
      },
      makeContext(),
    );

    expect(capturedInputs).toHaveLength(1);
    expect(capturedInputs[0].targetClientId).toBe("client-x");
  });
});
