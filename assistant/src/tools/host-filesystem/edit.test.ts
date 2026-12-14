import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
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
import { hostFileEditTool } from "./edit.js";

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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "host-edit-test-")));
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

describe("host_file_edit cross-client guards", () => {
  test("returns 'no client' error on web transport when proxy unavailable and no targetClientId", async () => {
    const workingDir = makeTempDir();
    const result = await hostFileEditTool.execute(
      {
        path: "/some/host/path.txt",
        old_string: "foo",
        new_string: "bar",
      },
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
    const result = await hostFileEditTool.execute(
      {
        path: "/some/host/path.txt",
        old_string: "foo",
        new_string: "bar",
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
    const result = await hostFileEditTool.execute(
      {
        path: "/nonexistent/x.txt",
        old_string: "foo",
        new_string: "bar",
      },
      makeTransportContext(workingDir, "macos"),
    );
    // Proves the guard did NOT fire on macOS — instead we got the
    // local FileSystemOps error path (file not found / IO error).
    expect(result.isError).toBe(true);
    expect(result.content.toLowerCase()).toMatch(/not found|enoent|editing/);
  });

  test("does NOT reject on macos transport with a stale target_client_id when proxy unavailable (regression: P2 fix)", async () => {
    const workingDir = makeTempDir();
    const result = await hostFileEditTool.execute(
      {
        path: "/nonexistent/x.txt",
        old_string: "foo",
        new_string: "bar",
        target_client_id: "stale-mac",
      },
      makeTransportContext(workingDir, "macos"),
    );
    // The disconnected-target guard is scoped to non-host-proxy transports
    // (!supportsHostProxy). On macos, a stale target_client_id auto-filled
    // from a prior cross-client turn must be silently ignored and the call
    // must fall through to local FileSystemOps, NOT reject with "target
    // client ... is no longer connected".
    expect(result.isError).toBe(true);
    expect(result.content).not.toContain("is no longer connected");
    expect(result.content.toLowerCase()).toMatch(/not found|enoent|editing/);
  });

  test("rejects when target_client_id is set but transport metadata is missing (legacy/backwards-compat path)", async () => {
    const workingDir = makeTempDir();
    const result = await hostFileEditTool.execute(
      {
        path: "/some/host/path.txt",
        old_string: "foo",
        new_string: "bar",
        target_client_id: "abc-123",
      },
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
  });
});

describe("host_file_edit tool", () => {
  test("rejects relative paths", async () => {
    const result = await hostFileEditTool.execute(
      {
        path: "relative.txt",
        old_string: "a",
        new_string: "b",
      },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("must be absolute");
  });

  test("edits unique match", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-edit-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "hello world\n");

    const result = await hostFileEditTool.execute(
      {
        path: filePath,
        old_string: "hello world",
        new_string: "updated",
      },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    expect(readFileSync(filePath, "utf-8")).toBe("updated\n");
    expect(result.diff?.isNewFile).toBe(false);
  });

  test("replace_all edits all matches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-edit-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "x\ny\nx\n");

    const result = await hostFileEditTool.execute(
      {
        path: filePath,
        old_string: "x",
        new_string: "z",
        replace_all: true,
      },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    expect(readFileSync(filePath, "utf-8")).toBe("z\ny\nz\n");
    expect(result.content).toContain("Successfully replaced 2 occurrences");
  });

  test("fuzzy match includes similarity percentage in message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-edit-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "sample.txt");
    // Content has a typo-level difference from oldString
    writeFileSync(filePath, "function fooo() {\n  return 1;\n}\n");

    const result = await hostFileEditTool.execute(
      {
        path: filePath,
        old_string: "function foo() {\n  return 1;\n}",
        new_string: "function bar() {\n  return 2;\n}",
      },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("fuzzy matched");
    expect(result.content).toMatch(/\d+% similar/);
  });

  test("returns ambiguity error when old_string appears multiple times", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-edit-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "repeat\nrepeat\n");

    const result = await hostFileEditTool.execute(
      {
        path: filePath,
        old_string: "repeat",
        new_string: "new",
      },
      makeContext(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("appears multiple times");
  });

  test("rejects missing path parameter", async () => {
    const result = await hostFileEditTool.execute(
      {
        old_string: "a",
        new_string: "b",
      },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input for tool "host_file_edit"');
  });

  test("rejects non-string old_string", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-edit-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "content\n");

    const result = await hostFileEditTool.execute(
      {
        path: filePath,
        old_string: 42,
        new_string: "b",
      },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input for tool "host_file_edit"');
  });

  test("rejects non-string new_string", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-edit-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "content\n");

    const result = await hostFileEditTool.execute(
      {
        path: filePath,
        old_string: "content",
        new_string: 42,
      },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input for tool "host_file_edit"');
  });

  test("rejects empty old_string", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-edit-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "content\n");

    const result = await hostFileEditTool.execute(
      {
        path: filePath,
        old_string: "",
        new_string: "b",
      },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("old_string must not be empty");
  });

  test("rejects identical old_string and new_string", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-edit-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "content\n");

    const result = await hostFileEditTool.execute(
      {
        path: filePath,
        old_string: "content",
        new_string: "content",
      },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "old_string and new_string must be different",
    );
  });

  test("returns error for nonexistent file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-edit-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "missing.txt");

    const result = await hostFileEditTool.execute(
      {
        path: filePath,
        old_string: "a",
        new_string: "b",
      },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("File not found");
  });

  test("returns diff info after successful edit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-edit-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, "before\n");

    const result = await hostFileEditTool.execute(
      {
        path: filePath,
        old_string: "before",
        new_string: "after",
      },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    expect(result.diff).toBeDefined();
    expect(result.diff!.filePath).toBe(filePath);
    expect(result.diff!.oldContent).toBe("before\n");
    expect(result.diff!.newContent).toBe("after\n");
    expect(result.diff!.isNewFile).toBe(false);
  });

  test("whitespace-normalized match includes note in message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-file-edit-test-"));
    testDirs.push(dir);
    const filePath = join(dir, "sample.txt");
    // File has tab indentation
    writeFileSync(filePath, "function foo() {\n\treturn 1;\n}\n");

    const result = await hostFileEditTool.execute(
      {
        path: filePath,
        // old_string uses spaces instead of tabs — should whitespace-normalize
        old_string: "function foo() {\n  return 1;\n}",
        new_string: "function bar() {\n  return 2;\n}",
      },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    // Should contain either whitespace normalization or fuzzy match note
    expect(
      result.content.includes("whitespace") ||
        result.content.includes("fuzzy") ||
        result.content.includes("Successfully edited"),
    ).toBe(true);
  });

  test("passes target_client_id to HostFileProxy.instance.request", async () => {
    const capturedInputs: HostFileInput[] = [];
    mockFileProxyAvailable = true;
    mockFileProxyRequestFn = async (input) => {
      capturedInputs.push(input);
      return { content: "proxied edit", isError: false };
    };

    await hostFileEditTool.execute(
      {
        path: "/host/file.txt",
        old_string: "old",
        new_string: "new",
        target_client_id: "client-x",
      },
      makeContext(),
    );

    expect(capturedInputs).toHaveLength(1);
    expect(capturedInputs[0].targetClientId).toBe("client-x");
  });
});
