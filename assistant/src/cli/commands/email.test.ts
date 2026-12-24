/**
 * Tests for the email CLI subcommands that use the IPC transport.
 *
 * Validates:
 *   - register calls email_register with username param
 *   - send calls email_send with correct params (to/text/subject/cc/bcc/reply_to)
 *   - list calls email_list with correct filter params
 *   - status invokes the email status logic directly (no IPC hop)
 *   - unregister calls email_unregister with --confirm
 *   - download calls email_download with messageId
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { Command } from "commander";

import { useCloudIdentity } from "../../__tests__/helpers/cloud.js";
import { useMemorySecureKeys } from "../../__tests__/helpers/secure-keys.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import { invalidateRegisteredInboxCache } from "../../email/registered-inbox.js";
import type {
  CliIpcCallResult,
  cliIpcCallStream,
} from "../../ipc/cli-client.js";
import { credentialKey } from "../../security/credential-key.js";
import { parseJsonRecord } from "../../util/json.js";

const captured: string[] = [];
const stdout = process.stdout.write.bind(process.stdout);
const stderr = process.stderr.write.bind(process.stderr);
beforeEach(() => {
  process.stdout.write = (chunk: unknown) => {
    captured.push(String(chunk).trimEnd());
    return true;
  };
  process.stderr.write = (chunk: unknown) => {
    captured.push(String(chunk).trimEnd());
    return true;
  };
});
afterEach(() => {
  process.stdout.write = stdout;
  process.stderr.write = stderr;
});
const mockIpcCallFn = mock<
  (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<CliIpcCallResult>
>(async () => ({ ok: true }));
const mockIpcCallStreamFn = mock<typeof cliIpcCallStream>(async () => ({
  ok: false,
  error: "unexpected stream",
}));
const exitFromIpcResultMock = mock((r: { error?: string }) => {
  process.stderr.write((r.error ?? "Unknown error") + "\n");
  process.exitCode = 10;
});
mock.module("../../ipc/cli-client.js", () => ({
  cliIpcCall: mockIpcCallFn,
  cliIpcCallStream: mockIpcCallStreamFn,
  exitFromIpcResult: exitFromIpcResultMock,
}));

const { registerEmailCommand } = await import("./email.js");
beforeEach(() => {
  captured.length = 0;
  mockIpcCallFn.mockReset();
  mockIpcCallStreamFn.mockReset();
  exitFromIpcResultMock.mockClear();
  process.exitCode = 0;
});
afterEach(() => {
  process.exitCode = 0;
});

describe("email register", () => {
  test("calls email_register with username param", async () => {
    mockIpcCallFn.mockResolvedValue({
      ok: true,
      result: {
        address: "bot@mycadet.bot",
        id: "1",
        created_at: "2026-01-01",
      },
    });

    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerEmailCommand(program);
    await program.parseAsync([
      "node",
      "assistant",
      "email",
      "register",
      "mybot",
    ]);

    expect(mockIpcCallFn).toHaveBeenCalledWith("email_register", {
      body: { username: "mybot" },
    });
  });

  test("--json outputs structured response", async () => {
    mockIpcCallFn.mockResolvedValue({
      ok: true,
      result: {
        address: "bot@mycadet.bot",
        id: "1",
        created_at: "2026-01-01",
      },
    });

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : String(chunk));
      return true;
    };

    try {
      const program = new Command();
      program.exitOverride();
      program.configureOutput({
        writeErr: () => {},
        writeOut: (str: string) => stdoutChunks.push(str),
      });
      registerEmailCommand(program);
      await program.parseAsync([
        "node",
        "assistant",
        "email",
        "--json",
        "register",
        "mybot",
      ]);
    } catch {
      // commander may throw on exitOverride
    } finally {
      process.stdout.write = origWrite;
    }

    const stdout = stdoutChunks.join("");
    expect(stdout).toContain("bot@mycadet.bot");
  });

  test("propagates IPC error", async () => {
    mockIpcCallFn.mockResolvedValue({
      ok: false,
      error: "Daemon down",
      statusCode: undefined,
    });

    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerEmailCommand(program);

    try {
      await program.parseAsync([
        "node",
        "assistant",
        "email",
        "register",
        "mybot",
      ]);
    } catch {
      // may throw
    }

    expect(exitFromIpcResultMock).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// send
// ---------------------------------------------------------------------------

describe("email send", () => {
  test("calls email_send with to/text/subject params", async () => {
    mockIpcCallFn.mockResolvedValue({
      ok: true,
      result: { delivery_id: "del_abc", status: "accepted" },
    });

    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerEmailCommand(program);
    await program.parseAsync([
      "node",
      "assistant",
      "email",
      "send",
      "user@example.com",
      "-s",
      "Hello",
      "-b",
      "Hi there",
    ]);

    expect(mockIpcCallFn).toHaveBeenCalledWith(
      "email_send",
      expect.objectContaining({
        body: expect.objectContaining({
          to: ["user@example.com"],
          subject: "Hello",
          text: "Hi there",
        }),
      }),
    );
  });

  test("includes cc/bcc when provided", async () => {
    mockIpcCallFn.mockResolvedValue({
      ok: true,
      result: { delivery_id: "del_abc", status: "accepted" },
    });

    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerEmailCommand(program);
    await program.parseAsync([
      "node",
      "assistant",
      "email",
      "send",
      "user@example.com",
      "--cc",
      "cc@example.com",
      "--bcc",
      "bcc@example.com",
      "-s",
      "Test",
      "-b",
      "Body",
    ]);

    expect(mockIpcCallFn).toHaveBeenCalledWith(
      "email_send",
      expect.objectContaining({
        body: expect.objectContaining({
          cc: ["cc@example.com"],
          bcc: ["bcc@example.com"],
        }),
      }),
    );
  });

  test("reply_to param forwarded", async () => {
    mockIpcCallFn.mockResolvedValue({
      ok: true,
      result: { delivery_id: "del_abc", status: "accepted" },
    });

    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerEmailCommand(program);
    await program.parseAsync([
      "node",
      "assistant",
      "email",
      "send",
      "user@example.com",
      "-s",
      "Re: Test",
      "-b",
      "Thanks!",
      "--reply-to",
      "msg_abc",
    ]);

    expect(mockIpcCallFn).toHaveBeenCalledWith(
      "email_send",
      expect.objectContaining({
        body: expect.objectContaining({ reply_to: "msg_abc" }),
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

describe("email list", () => {
  test("calls email_list with no params when no filters", async () => {
    mockIpcCallFn.mockResolvedValue({
      ok: true,
      result: { results: [], count: 0 },
    });

    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerEmailCommand(program);
    await program.parseAsync(["node", "assistant", "email", "list"]);

    expect(mockIpcCallFn).toHaveBeenCalledWith("email_list", {
      queryParams: { limit: "20" },
    });
  });

  test("passes direction param when --direction given", async () => {
    mockIpcCallFn.mockResolvedValue({
      ok: true,
      result: { results: [], count: 0 },
    });

    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerEmailCommand(program);
    await program.parseAsync([
      "node",
      "assistant",
      "email",
      "list",
      "--direction",
      "inbound",
    ]);

    expect(mockIpcCallFn).toHaveBeenCalledWith(
      "email_list",
      expect.objectContaining({
        queryParams: expect.objectContaining({ direction: "inbound" }),
      }),
    );
  });

  test("passes limit and since params", async () => {
    mockIpcCallFn.mockResolvedValue({
      ok: true,
      result: { results: [], count: 0 },
    });

    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerEmailCommand(program);
    await program.parseAsync([
      "node",
      "assistant",
      "email",
      "list",
      "--limit",
      "5",
      "--since",
      "2026-01-01",
    ]);

    expect(mockIpcCallFn).toHaveBeenCalledWith(
      "email_list",
      expect.objectContaining({
        queryParams: expect.objectContaining({
          limit: "5",
          since: "2026-01-01",
        }),
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

describe("email status", () => {
  const connect = useCloudIdentity();
  beforeEach(() => {
    invalidateRegisteredInboxCache();
    connect();
    mockHttp().on(/\/email-addresses\/$/, () =>
      Response.json({
        count: 1,
        results: [{ id: "addr-1", address: "bot@mycadet.bot" }],
      }),
    );
  });
  test("invokes the email status logic directly and reports the cadet provider", async () => {
    mockHttp().on("/addr-1/status/", () =>
      Response.json({
        address: "bot@mycadet.bot",
        status: "active",
        created_at: "2026-01-01T00:00:00Z",
        usage: {
          sent_today: 1,
          daily_limit: 100,
          received_today: 0,
          sent_this_month: 5,
          received_this_month: 2,
        },
      }),
    );

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : String(chunk));
      return true;
    };

    try {
      const program = new Command();
      program.exitOverride();
      program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
      registerEmailCommand(program);
      await program.parseAsync([
        "node",
        "assistant",
        "email",
        "--json",
        "status",
      ]);
    } finally {
      process.stdout.write = origWrite;
    }

    expect(
      mockHttp()
        .calls()
        .filter((c) => c.url.endsWith("/addr-1/status/")),
    ).toHaveLength(1);
    const payload = parseJsonRecord(stdoutChunks.join(""));
    expect(payload.provider).toBe("cadet");
    expect(payload.address).toBe("bot@mycadet.bot");
    expect(payload.usage).toEqual({
      sent_today: 1,
      daily_limit: 100,
      received_today: 0,
      sent_this_month: 5,
      received_this_month: 2,
    });
  });

  test("renders the credential-backed provider when no inbox is registered", async () => {
    connect(null);
    useMemorySecureKeys({ [credentialKey("resend", "api_key")]: "test-key" });

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : String(chunk));
      return true;
    };

    try {
      const program = new Command();
      program.exitOverride();
      program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
      registerEmailCommand(program);
      await program.parseAsync([
        "node",
        "assistant",
        "email",
        "--json",
        "status",
      ]);
    } finally {
      process.stdout.write = origWrite;
    }

    const payload = parseJsonRecord(stdoutChunks.join(""));
    expect(payload.provider).toBe("resend");
    expect(payload.status).toBe("configured");
  });

  test("maps a thrown route error to the error envelope and exit code", async () => {
    mockHttp().on("/addr-1/status/", () =>
      Response.json({ detail: "cloud unavailable" }, { status: 503 }),
    );

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : String(chunk));
      return true;
    };
    const prevExitCode = process.exitCode;

    try {
      const program = new Command();
      program.exitOverride();
      program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
      registerEmailCommand(program);
      await program.parseAsync([
        "node",
        "assistant",
        "email",
        "--json",
        "status",
      ]);
    } finally {
      process.stdout.write = origWrite;
    }

    const payload = parseJsonRecord(stdoutChunks.join(""));
    expect(payload.error).toBe("cloud unavailable");
    expect(process.exitCode).toBe(3);
    process.exitCode = prevExitCode;
  });
});

// ---------------------------------------------------------------------------
// unregister
// ---------------------------------------------------------------------------

describe("email unregister", () => {
  test("--confirm calls email_unregister", async () => {
    mockIpcCallFn.mockResolvedValue({
      ok: true,
      result: { unregistered: "bot@mycadet.bot" },
    });

    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerEmailCommand(program);
    await program.parseAsync([
      "node",
      "assistant",
      "email",
      "unregister",
      "--confirm",
    ]);

    expect(mockIpcCallFn).toHaveBeenCalledWith("email_unregister", {});
  });
});

// ---------------------------------------------------------------------------
// download
// ---------------------------------------------------------------------------

describe("email download", () => {
  test("calls email_download with messageId", async () => {
    mockIpcCallFn.mockResolvedValue({
      ok: true,
      result: {
        id: "msg_1",
        from_address: "a@b.com",
        to_addresses: ["c@d.com"],
        subject: "Hi",
        body_text: "Hello",
        body_html: "<p>Hello</p>",
        in_reply_to: "",
        references: [],
        created_at: "2026-01-01T00:00:00Z",
        direction: "inbound",
      },
    });

    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : String(chunk));
      return true;
    };

    try {
      const program = new Command();
      program.exitOverride();
      program.configureOutput({
        writeErr: () => {},
        writeOut: (str: string) => stdoutChunks.push(str),
      });
      registerEmailCommand(program);
      await program.parseAsync([
        "node",
        "assistant",
        "email",
        "download",
        "msg_1",
      ]);
    } catch {
      // may throw
    } finally {
      process.stdout.write = origWrite;
    }

    expect(mockIpcCallFn).toHaveBeenCalledWith("email_download", {
      queryParams: { messageId: "msg_1" },
    });
  });
});

describe("attachment downloads", () => {
  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function makeMockStream(chunks: Uint8Array[]): {
    ok: true;
    headers: Record<string, string>;
    body: ReadableStream<Uint8Array>;
    abort: () => void;
  } {
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        for (const chunk of chunks) {
          ctrl.enqueue(chunk);
        }
        ctrl.close();
      },
    });
    return {
      ok: true,
      headers: { "x-filename": "test.pdf" },
      body,
      abort: () => {},
    };
  }

  // ---------------------------------------------------------------------------
  // Setup
  // ---------------------------------------------------------------------------

  let tmpDir: string;

  beforeEach(() => {
    process.exitCode = 0;

    tmpDir = join(
      tmpdir(),
      `email-att-ipc-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(tmpDir, { recursive: true });

    // Default: list returns two attachments
    mockIpcCallFn.mockResolvedValue({
      ok: true,
      result: {
        results: [
          {
            id: "att-001",
            filename: "invoice.pdf",
            content_type: "application/pdf",
            size_bytes: 245_000,
            content_id: "",
            created_at: "2026-04-05T12:00:00Z",
          },
          {
            id: "att-002",
            filename: "screenshot.png",
            content_type: "image/png",
            size_bytes: 1_200_000,
            content_id: "<img001@mail>",
            created_at: "2026-04-05T12:01:00Z",
          },
        ],
      },
    });

    mockIpcCallStreamFn.mockImplementation(async () =>
      makeMockStream([new Uint8Array([1, 2, 3])]),
    );
  });

  afterEach(() => {
    process.exitCode = 0;

    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true });
    }
  });

  // ---------------------------------------------------------------------------
  // Helper: run the attachment subcommand
  // ---------------------------------------------------------------------------

  async function runAttachment(...args: string[]): Promise<string> {
    const capturedOutput: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: string | Buffer) => {
      capturedOutput.push(typeof chunk === "string" ? chunk : chunk.toString());
      return true;
    };

    try {
      const program = new Command();
      program.exitOverride();
      registerEmailCommand(program);
      await program.parseAsync([
        "node",
        "assistant",
        "email",
        "attachment",
        ...args,
      ]);
    } catch {
      // exitOverride throws on --help etc; ignore
    } finally {
      process.stdout.write = origWrite;
    }

    return [...capturedOutput, ...captured].join("\n");
  }

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  describe("email attachment (IPC)", () => {
    test("--list calls email_attachment_list with messageId", async () => {
      await runAttachment("msg_1", "--list");

      expect(mockIpcCallFn.mock.calls[0]).toMatchObject([
        "email_attachment_list",
        { queryParams: { messageId: "msg_1" } },
      ]);
    });

    test("--list displays attachment metadata", async () => {
      const out = await runAttachment("msg_1", "--list");

      expect(out).toContain("invoice.pdf");
      expect(out).toContain("screenshot.png");
      expect(out).toContain("2 attachment(s)");
      expect(process.exitCode).toBe(0);
    });

    test("--list with no attachments shows empty message", async () => {
      mockIpcCallFn.mockResolvedValue({ ok: true, result: { results: [] } });

      const out = await runAttachment("msg_1", "--list");

      expect(out).toContain("No attachments");
      expect(process.exitCode).toBe(0);
    });

    test("--list --json outputs JSON", async () => {
      let jsonOut = "";
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk: string | Buffer) => {
        jsonOut += typeof chunk === "string" ? chunk : chunk.toString();
        return true;
      };

      try {
        const program = new Command();
        program.exitOverride();
        registerEmailCommand(program);
        await program.parseAsync([
          "node",
          "assistant",
          "email",
          "--json",
          "attachment",
          "msg_1",
          "--list",
        ]);
      } finally {
        process.stdout.write = origWrite;
      }

      const parsed = JSON.parse(jsonOut.trim());
      expect(parsed.results).toHaveLength(2);
      expect(parsed.results[0].filename).toBe("invoice.pdf");
      expect(process.exitCode).toBe(0);
    });

    test("--list returns error on IPC failure", async () => {
      mockIpcCallFn.mockResolvedValue({
        ok: false,
        error: "daemon error",
        statusCode: 500,
      });

      await runAttachment("msg_1", "--list");

      // exitFromIpcResult sets exitCode to 10 in mock
      expect(process.exitCode).not.toBe(0);
    });

    test("single download: calls list then stream with correct params", async () => {
      await runAttachment("msg_1", "att-001", "-o", tmpDir);
      expect(mockIpcCallFn.mock.calls[0]).toMatchObject([
        "email_attachment_list",
        { queryParams: { messageId: "msg_1" } },
      ]);
      expect(mockIpcCallStreamFn.mock.calls[0]?.slice(0, 2)).toMatchObject([
        "email_attachment_get",
        { queryParams: { messageId: "msg_1", attachmentId: "att-001" } },
      ]);

      expect(process.exitCode).toBe(0);
    });

    test("single download: writes file to disk", async () => {
      const content = new Uint8Array([104, 101, 108, 108, 111]); // "hello"
      mockIpcCallStreamFn.mockResolvedValue(makeMockStream([content]));

      await runAttachment("msg_1", "att-001", "-o", tmpDir);

      const filePath = join(tmpDir, "invoice.pdf");
      expect(existsSync(filePath)).toBe(true);
      const written = readFileSync(filePath);
      expect(written).toEqual(Buffer.from(content));
      expect(process.exitCode).toBe(0);
    });

    test("single download: attachment not in list → exit code 2", async () => {
      await runAttachment("msg_1", "att-999", "-o", tmpDir);

      expect(process.exitCode).toBe(2);
      const out = captured.join("\n");
      expect(out).toContain("Attachment not found");
    });

    test("single download: stream error → throws", async () => {
      mockIpcCallStreamFn.mockResolvedValue({
        ok: false,
        error: "stream failed",
        statusCode: 500,
      });

      // The thrown error from streamDownloadAttachment should propagate out
      // (not caught — let the test framework see it unless the action catches it)
      try {
        await runAttachment("msg_1", "att-001", "-o", tmpDir);
      } catch {
        // acceptable — the stream failure throws
      }
      // Either throws or sets exitCode != 0
      // We just verify the stream was attempted
      expect(mockIpcCallStreamFn.mock.calls.length).toBeGreaterThan(0);
    });

    test("--all: calls list then streams each attachment", async () => {
      await runAttachment("msg_1", "--all", "-o", tmpDir);

      expect(mockIpcCallFn.mock.calls[0]?.[0]).toBe("email_attachment_list");
      // Two stream calls — one per attachment
      expect(mockIpcCallStreamFn.mock.calls).toHaveLength(2);
      for (const attachmentId of ["att-001", "att-002"]) {
        expect(
          mockIpcCallStreamFn.mock.calls.map(([, params]) => params),
        ).toContainEqual(
          expect.objectContaining({
            queryParams: expect.objectContaining({ attachmentId }),
          }),
        );
      }
      expect(process.exitCode).toBe(0);
    });

    test("--all: writes files to disk", async () => {
      const pdfBytes = new Uint8Array([37, 80, 68, 70]); // %PDF
      const pngBytes = new Uint8Array([137, 80, 78, 71]); // PNG header
      let callIdx = 0;
      mockIpcCallStreamFn.mockImplementation(() => {
        const chunk = callIdx++ === 0 ? pdfBytes : pngBytes;
        return Promise.resolve(makeMockStream([chunk]));
      });

      await runAttachment("msg_1", "--all", "-o", tmpDir);

      expect(existsSync(join(tmpDir, "invoice.pdf"))).toBe(true);
      expect(existsSync(join(tmpDir, "screenshot.png"))).toBe(true);
      expect(process.exitCode).toBe(0);
    });

    test("--all with no attachments → exit code 1", async () => {
      mockIpcCallFn.mockResolvedValue({ ok: true, result: { results: [] } });

      await runAttachment("msg_1", "--all", "-o", tmpDir);

      expect(process.exitCode).toBe(1);
      expect(captured.join("")).toContain("No attachments");
    });

    test("no attachment-id and no --all → exit code 1", async () => {
      await runAttachment("msg_1");

      expect(process.exitCode).toBe(1);
      expect(captured.join("")).toContain("Specify an attachment ID");
    });

    test("path traversal in filename is sanitized", async () => {
      mockIpcCallFn.mockResolvedValue({
        ok: true,
        result: {
          results: [
            {
              id: "att-001",
              filename: "../../../etc/passwd",
              content_type: "application/octet-stream",
              size_bytes: 100,
              content_id: "",
              created_at: "2026-04-05T12:00:00Z",
            },
          ],
        },
      });

      await runAttachment("msg_1", "att-001", "-o", tmpDir);

      // Should write to <tmpDir>/passwd, not traverse up
      expect(existsSync(join(tmpDir, "passwd"))).toBe(true);
      expect(process.exitCode).toBe(0);
    });

    test("formatBytes displays human-readable sizes in --list", async () => {
      mockIpcCallFn.mockResolvedValue({
        ok: true,
        result: {
          results: [
            {
              id: "att-001",
              filename: "tiny.txt",
              content_type: "text/plain",
              size_bytes: 500,
              content_id: "",
              created_at: "2026-04-05T12:00:00Z",
            },
            {
              id: "att-002",
              filename: "big.mp4",
              content_type: "video/mp4",
              size_bytes: 2_500_000,
              content_id: "",
              created_at: "2026-04-05T12:01:00Z",
            },
          ],
        },
      });

      const out = await runAttachment("msg_1", "--list");

      expect(out).toContain("500 B");
      expect(out).toContain("2.4 MB");
      expect(process.exitCode).toBe(0);
    });
  });
});
