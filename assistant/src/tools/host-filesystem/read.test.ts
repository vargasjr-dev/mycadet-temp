import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, mock, test } from "bun:test";

import {
  minimalValidJpeg,
  minimalValidPng,
} from "../../__tests__/fixtures/image-structure-fixtures.js";
import type { HostFileInput } from "../../daemon/host-file-proxy.js";
import {
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
} from "../../runtime/assistant-event-hub.js";
import { READ_CHAR_BUDGET } from "../shared/filesystem/file-ops-service.js";
import type { ToolContext, ToolExecutionResult } from "../types.js";
import { hostFileReadTool } from "./read.js";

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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "host-read-test-")));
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

describe("host_file_read cross-client guards", () => {
  test("returns 'no client' error on web transport when proxy unavailable and no targetClientId", async () => {
    const workingDir = makeTempDir();
    const result = await hostFileReadTool.execute(
      { path: "/some/host/path.txt" },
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
    const result = await hostFileReadTool.execute(
      { path: "/some/host/path.txt", target_client_id: "abc-123" },
      makeTransportContext(workingDir, "web"),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      'target client "abc-123" is no longer connected',
    );
  });

  test("falls through to local fs on macos transport when proxy unavailable and path is non-image", async () => {
    const workingDir = makeTempDir();
    const result = await hostFileReadTool.execute(
      { path: "/nonexistent/x.txt" },
      makeTransportContext(workingDir, "macos"),
    );
    // Proves the guard did NOT fire on macOS — instead we got the
    // local FileSystemOps NOT_FOUND error.
    expect(result.isError).toBe(true);
    expect(result.content).toContain("File not found");
  });

  test("does NOT reject on macos transport with a stale target_client_id when proxy unavailable (regression: P2 fix)", async () => {
    const workingDir = makeTempDir();
    const result = await hostFileReadTool.execute(
      { path: "/nonexistent/x.txt", target_client_id: "stale-mac" },
      makeTransportContext(workingDir, "macos"),
    );
    // The disconnected-target guard is scoped to non-host-proxy transports
    // (!supportsHostProxy). On macos, a stale target_client_id auto-filled
    // from a prior cross-client turn must be silently ignored and the call
    // must fall through to local FileSystemOps (NOT_FOUND for a fake path),
    // NOT reject with "target client ... is no longer connected".
    expect(result.isError).toBe(true);
    expect(result.content).toContain("File not found");
    expect(result.content).not.toContain("is no longer connected");
  });

  test("rejects when target_client_id is set but transport metadata is missing (legacy/backwards-compat path)", async () => {
    const workingDir = makeTempDir();
    const result = await hostFileReadTool.execute(
      { path: "/some/host/path.txt", target_client_id: "abc-123" },
      // transportInterface intentionally undefined (legacy callers).
      makeTransportContext(workingDir, undefined),
    );
    // When transport metadata is missing we cannot rule out a non-host-proxy
    // turn, so falling through to local fs would silently target the daemon
    // container. The guard fires for both undefined transport AND
    // non-host-proxy transports — only macos turns skip it.
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      'target client "abc-123" is no longer connected',
    );
  });
});

describe("host_file_read tool", () => {
  test("rejects relative paths", async () => {
    const result = await hostFileReadTool.execute(
      { path: "relative.txt" },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("must be absolute");
  });

  test("reads a character window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-read-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "first\nsecond\nthird\n");

    const result = await hostFileReadTool.execute(
      { path: filePath, start_index: 6, max_chars: 6 },
      makeContext(),
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("second");
    expect(result.content).not.toContain("first");
  });

  test("returns error when file does not exist", async () => {
    const filePath = join(tmpdir(), `host-file-read-missing-${Date.now()}.txt`);
    const result = await hostFileReadTool.execute(
      { path: filePath },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("File not found");
  });

  test("returns error when path is a directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-read-test-"));
    testDirs.push(dir);
    const nestedDir = join(dir, "nested");
    mkdirSync(nestedDir, { recursive: true });

    const result = await hostFileReadTool.execute(
      { path: nestedDir },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("is not a regular file");
  });

  test("rejects missing path parameter", async () => {
    const result = await hostFileReadTool.execute({}, makeContext());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input for tool "host_file_read"');
  });

  test("rejects non-string path", async () => {
    const result = await hostFileReadTool.execute({ path: 42 }, makeContext());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input for tool "host_file_read"');
  });

  test("reads the whole file when no window is specified", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-read-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "full.txt");
    writeFileSync(filePath, "line1\nline2\nline3\n");

    const result = await hostFileReadTool.execute(
      { path: filePath },
      makeContext(),
    );
    expect(result.isError).toBe(false);
    expect(result.content).toBe("line1\nline2\nline3\n");
  });

  test("handles empty file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-read-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "empty.txt");
    writeFileSync(filePath, "");

    const result = await hostFileReadTool.execute(
      { path: filePath },
      makeContext(),
    );
    expect(result.isError).toBe(false);
  });

  test("start_index is 0-indexed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-read-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "lines.txt");
    writeFileSync(filePath, "a\nb\nc\nd\ne\n");

    const result = await hostFileReadTool.execute(
      { path: filePath, start_index: 4, max_chars: 1 },
      makeContext(),
    );
    expect(result.isError).toBe(false);
    const [body] = result.content.split("\n\n[Truncated:");
    expect(body).toBe("c");
  });

  test("reads a file with symlinks resolved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-read-test-"));
    testDirs.push(dir);
    const realFile = join(dir, "real.txt");
    const linkFile = join(dir, "link.txt");
    writeFileSync(realFile, "symlink-content\n");
    const { symlinkSync } = await import("node:fs");
    symlinkSync(realFile, linkFile);

    const result = await hostFileReadTool.execute(
      { path: linkFile },
      makeContext(),
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("symlink-content");
  });
});

describe("host_file_read image support", () => {
  test("uses host proxy for image reads when available", async () => {
    const requests: Array<{
      input: HostFileInput;
      conversationId: string;
      signal?: AbortSignal;
    }> = [];
    mockFileProxyAvailable = true;
    mockFileProxyRequestFn = async (input, conversationId, signal) => {
      requests.push({ input, conversationId, signal });
      return {
        content: "Image loaded: /host/screenshot.png",
        isError: false,
        contentBlocks: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: minimalValidPng().toString("base64"),
            },
          },
        ],
      };
    };
    const proxyContext: ToolContext = {
      ...makeContext(),
    };

    const result = await hostFileReadTool.execute(
      { path: "/host/screenshot.png" },
      proxyContext,
    );

    expect(result.isError).toBe(false);
    expect(result.contentBlocks).toHaveLength(1);
    // The proxied request carries the resolved default window, so a host read
    // is bounded by the same budget as a local one rather than streaming a
    // whole file across the bridge.
    expect(requests).toEqual([
      {
        input: {
          operation: "read",
          path: "/host/screenshot.png",
          startIndex: undefined,
          maxChars: READ_CHAR_BUDGET,
        },
        conversationId: "test-conversation",
        signal: undefined,
      },
    ]);
  });

  test("returns image content block for .png file", async () => {
    const dir = makeTempDir();
    const filePath = join(dir, "screenshot.png");
    writeFileSync(filePath, minimalValidPng());

    const result = await hostFileReadTool.execute(
      { path: filePath },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Image loaded");
    expect(result.content).toContain("image/png");
    expect(result.contentBlocks?.[0]).toMatchObject({
      type: "image",
      source: { media_type: "image/png" },
    });
  });

  test("returns correct media type for .jpg file", async () => {
    const dir = makeTempDir();
    const filePath = join(dir, "photo.jpg");
    writeFileSync(filePath, minimalValidJpeg());

    const result = await hostFileReadTool.execute(
      { path: filePath },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Image loaded");
    expect(result.content).toContain("image/jpeg");
    expect(result.contentBlocks?.[0]).toMatchObject({
      type: "image",
      source: { media_type: "image/jpeg" },
    });
  });

  test("returns error for non-existent image path", async () => {
    const filePath = join(tmpdir(), `host-file-read-missing-${Date.now()}.png`);
    const result = await hostFileReadTool.execute(
      { path: filePath },
      makeContext(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("file not found");
  });

  test("text file still works as before (regression)", async () => {
    const dir = makeTempDir();
    const filePath = join(dir, "notes.txt");
    writeFileSync(filePath, "hello world\nsecond line\n");

    const result = await hostFileReadTool.execute(
      { path: filePath },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("hello world");
    expect(result.content).toContain("second line");
    expect(result.contentBlocks).toBeUndefined();
  });

  test("passes target_client_id to HostFileProxy.instance.request", async () => {
    const capturedInputs: HostFileInput[] = [];
    mockFileProxyAvailable = true;
    mockFileProxyRequestFn = async (input) => {
      capturedInputs.push(input);
      return { content: "proxied", isError: false };
    };

    await hostFileReadTool.execute(
      { path: "/host/notes.txt", target_client_id: "client-x" },
      makeContext(),
    );

    expect(capturedInputs).toHaveLength(1);
    expect(capturedInputs[0].targetClientId).toBe("client-x");
  });
});
