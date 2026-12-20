import { beforeEach, describe, expect, it } from "bun:test";

import { Command } from "commander";

import { useCliRequests } from "../../__tests__/requests-mock.js";
import { registerWebhooksCommand } from "./webhooks.js";

const ipc = useCliRequests();

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerWebhooksCommand(program);
  return program;
}

describe("webhooks register", () => {
  beforeEach(() => {
    ipc.on("webhooks_register", {
      ok: true,
      result: {
        callbackUrl: "https://example.com/webhooks/telegram",
        type: "telegram",
        path: "webhooks/telegram",
        mode: "platform",
      },
    });
  });

  it("calls webhooks_register with type", async () => {
    const program = buildProgram();
    await program.parseAsync([
      "node",
      "assistant",
      "webhooks",
      "register",
      "telegram",
    ]);
    expect(ipc.callCount()).toBe(1);
    expect(ipc.calls()[0].method).toBe("webhooks_register");
    expect(ipc.calls()[0].params?.body).toHaveProperty("type", "telegram");
  });

  it("passes path override", async () => {
    const program = buildProgram();
    await program.parseAsync([
      "node",
      "assistant",
      "webhooks",
      "register",
      "twilio_voice",
      "--path",
      "webhooks/twilio/voice",
    ]);
    expect(ipc.calls()[0].params?.body).toHaveProperty(
      "path",
      "webhooks/twilio/voice",
    );
  });

  it("passes source label", async () => {
    const program = buildProgram();
    await program.parseAsync([
      "node",
      "assistant",
      "webhooks",
      "register",
      "resend",
      "--source",
      "@bot",
    ]);
    expect(ipc.calls()[0].params?.body).toHaveProperty("source", "@bot");
  });

  it("exits with the mapped code on error", async () => {
    ipc.on("webhooks_register", {
      ok: false,
      error: "not configured",
      statusCode: 422,
    });
    const program = buildProgram();
    await expect(
      program.parseAsync([
        "node",
        "assistant",
        "webhooks",
        "register",
        "telegram",
      ]),
    ).rejects.toThrow("process.exit(2)");
  });
});

describe("webhooks list", () => {
  beforeEach(() => {
    ipc.on("webhooks_list", { ok: true, result: { routes: [] } });
  });

  it("calls webhooks_list with no params", async () => {
    const program = buildProgram();
    await program.parseAsync(["node", "assistant", "webhooks", "list"]);
    expect(ipc.callCount()).toBe(1);
    expect(ipc.calls()[0].method).toBe("webhooks_list");
  });

  it("exits with the mapped code on error", async () => {
    ipc.on("webhooks_list", {
      ok: false,
      error: "daemon down",
      statusCode: undefined,
    });
    const program = buildProgram();
    await expect(
      program.parseAsync(["node", "assistant", "webhooks", "list"]),
    ).rejects.toThrow("process.exit(10)");
  });
});
