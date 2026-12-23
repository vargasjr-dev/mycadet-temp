import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Command } from "commander";

import { ipcError, useCliRequests } from "../../__tests__/requests-mock.js";
const ipc = useCliRequests();
beforeEach(() => {
  process.exitCode = 0;
});

afterEach(() => {
  process.exitCode = 0;
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function runDomainCommand(...args: string[]) {
  const { registerDomainCommand } = await import("./domain.js");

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
    registerDomainCommand(program);
    await program.parseAsync(["node", "assistant", ...args]);
  } finally {
    process.stdout.write = origWrite;
  }

  return stdoutChunks.join("");
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

function mockDomainStatusWithVerification() {
  ipc.on("domain_status", {
    results: [
      {
        id: "550e8400-e29b-41d4-a716-446655440000",
        subdomain: "becky",
        domain: "becky.mycadet.bot",
        status: "active",
        verified: true,
        created_at: "2026-04-15T19:00:00Z",
      },
    ],
  });
  ipc.on("domain_verification_status", {
    domain: "becky.mycadet.bot",
    status: "verified",
    message: "DNS records have been verified.",
  });
}
describe("assistant domain status", () => {
  test("calls domain_status and domain_verification_status", async () => {
    mockDomainStatusWithVerification();

    await runDomainCommand("domain", "status", "becky");

    expect(ipc.calls().map((call) => call.method)).toEqual([
      "domain_status",
      "domain_verification_status",
    ]);
    expect(process.exitCode).toBe(0);
  });

  test("--json outputs structured response", async () => {
    mockDomainStatusWithVerification();

    const output = await runDomainCommand(
      "domain",
      "--json",
      "status",
      "becky",
    );

    const parsed = JSON.parse(output.trim());
    expect(parsed.domain.domain).toBe("becky.mycadet.bot");
    expect(parsed.verification.status).toBe("verified");
    expect(process.exitCode).toBe(0);
  });

  test("no domain registered shows helpful message", async () => {
    ipc.on("domain_status", { results: [] });

    await runDomainCommand("domain", "status", "becky");
    expect(process.exitCode).toBe(1);
  });

  test("IPC error with --json outputs error envelope", async () => {
    ipc.on(
      "domain_status",
      ipcError("Service unavailable", { statusCode: 503 }),
    );

    const output = await runDomainCommand(
      "domain",
      "--json",
      "status",
      "becky",
    );

    expect(process.exitCode).not.toBe(0);
    const parsed = JSON.parse(output.trim());
    expect(parsed.error).toContain("Service unavailable");
  });

  test("IPC error without --json calls exitFromIpcResult", async () => {
    ipc.on(
      "domain_status",
      ipcError("Platform credentials not configured", { statusCode: 401 }),
    );

    await expect(runDomainCommand("domain", "status", "becky")).rejects.toThrow(
      "process.exit(2)",
    );
    expect(process.exitCode).toBe(2);
  });
});

describe("assistant domain register", () => {
  test("calls domain_register with subdomain param", async () => {
    ipc.on("domain_register", {
      id: "550e8400-e29b-41d4-a716-446655440000",
      domain: "becky.mycadet.bot",
      status: "active",
      verified: true,
      created_at: "2026-04-15T19:00:00Z",
    });

    await runDomainCommand("domain", "register", "becky");

    expect(ipc.lastCall()?.params).toEqual({
      body: { subdomain: "becky" },
    });
    expect(process.exitCode).toBe(0);
  });

  test("registration without subdomain sends empty body", async () => {
    ipc.on("domain_register", {
      id: "550e8400-e29b-41d4-a716-446655440000",
      domain: "my-assistant.mycadet.bot",
      status: "active",
      verified: true,
      created_at: "2026-04-15T19:00:00Z",
    });

    await runDomainCommand("domain", "register");

    expect(ipc.lastCall()?.params).toEqual({
      body: {},
    });
    expect(process.exitCode).toBe(0);
  });

  test("--json outputs structured response", async () => {
    ipc.on("domain_register", {
      id: "550e8400-e29b-41d4-a716-446655440000",
      domain: "becky.mycadet.bot",
      status: "active",
      verified: true,
      created_at: "2026-04-15T19:00:00Z",
    });

    const output = await runDomainCommand(
      "domain",
      "--json",
      "register",
      "becky",
    );

    const parsed = JSON.parse(output.trim());
    expect(parsed.domain).toBe("becky.mycadet.bot");
    expect(parsed.verified).toBe(true);
    expect(process.exitCode).toBe(0);
  });

  test("IPC error with --json outputs error envelope", async () => {
    ipc.on(
      "domain_register",
      ipcError("This assistant already has a registered domain.", {
        statusCode: 400,
      }),
    );

    const output = await runDomainCommand(
      "domain",
      "--json",
      "register",
      "becky",
    );

    expect(process.exitCode).not.toBe(0);
    const parsed = JSON.parse(output.trim());
    expect(parsed.error).toContain("already has a registered domain");
  });

  test("IPC error without --json calls exitFromIpcResult", async () => {
    ipc.on(
      "domain_register",
      ipcError("Platform credentials not configured", { statusCode: 401 }),
    );

    await expect(
      runDomainCommand("domain", "register", "velly"),
    ).rejects.toThrow("process.exit(2)");
    expect(process.exitCode).toBe(2);
  });

  test("--email-username is included in IPC body", async () => {
    ipc.on("domain_register", {
      id: "550e8400-e29b-41d4-a716-446655440000",
      domain: "velly.mycadet.bot",
      status: "active",
      verified: true,
    });

    await runDomainCommand(
      "domain",
      "register",
      "velly",
      "--email-username",
      "hello",
    );

    expect(ipc.lastCall()?.params).toEqual({
      body: { subdomain: "velly", email_username: "hello" },
    });
    expect(process.exitCode).toBe(0);
  });

  test("email error in response is surfaced as warning", async () => {
    ipc.on("domain_register", {
      id: "550e8400-e29b-41d4-a716-446655440000",
      domain: "velly.mycadet.bot",
      status: "active",
      verified: true,
      email_error: {
        detail: "MX records not ready",
        code: "email_setup_failed",
      },
    });

    await runDomainCommand(
      "domain",
      "register",
      "velly",
      "--email-username",
      "hello",
    );

    expect(process.exitCode).toBe(0);
  });

  test("--json includes email_error in output", async () => {
    ipc.on("domain_register", {
      id: "550e8400-e29b-41d4-a716-446655440000",
      domain: "velly.mycadet.bot",
      status: "active",
      verified: true,
      email_error: {
        detail: "MX records not ready",
        code: "email_setup_failed",
      },
    });

    const output = await runDomainCommand(
      "domain",
      "--json",
      "register",
      "velly",
      "--email-username",
      "hello",
    );

    const parsed = JSON.parse(output.trim());
    expect(parsed.email_error).toEqual({
      detail: "MX records not ready",
      code: "email_setup_failed",
    });
    expect(process.exitCode).toBe(0);
  });

  test("without --email-username behavior is unchanged", async () => {
    ipc.on("domain_register", {
      id: "550e8400-e29b-41d4-a716-446655440000",
      domain: "velly.mycadet.bot",
      status: "active",
      verified: true,
    });

    await runDomainCommand("domain", "register", "velly");

    expect(ipc.lastCall()?.params).toEqual({
      body: { subdomain: "velly" },
    });
    expect(process.exitCode).toBe(0);
  });
});
