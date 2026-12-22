import assert from "node:assert/strict";
/**
 * Tests for ipcCallPersistentValidated connect-failure mapping.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { IpcCallError } from "@mycadet/gateway-client/ipc-client";
import { z } from "zod";

import { useGatewayRequests } from "../__tests__/requests-mock.js";
import { ServiceUnavailableError } from "../runtime/routes/errors.js";

const gateway = useGatewayRequests();

const { ipcCallPersistentValidated } =
  await import("./gateway-validated-call.js");

const OkSchema = z.object({ ok: z.literal(true) });

describe("ipcCallPersistentValidated", () => {
  beforeEach(() => {
    gateway.on("ping", { ok: true });
  });

  test("returns a schema-valid response", async () => {
    const result = await ipcCallPersistentValidated("ping", {}, OkSchema);
    expect(result).toEqual({ ok: true });
  });

  test("propagates ServiceUnavailableError from ipcCallPersistent", async () => {
    gateway.on(
      "ping",
      new ServiceUnavailableError(
        "Gateway is not reachable over IPC: connect ENOENT",
      ),
    );

    await expect(
      ipcCallPersistentValidated("ping", {}, OkSchema),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  test("propagates IpcCallError unchanged", async () => {
    gateway.on(
      "ping",
      new IpcCallError("Invite not found", {
        statusCode: 404,
        errorCode: "NOT_FOUND",
      }),
    );

    try {
      await ipcCallPersistentValidated("ping", {}, OkSchema);
      throw new Error("expected throw");
    } catch (err) {
      assert(err instanceof IpcCallError, "Expected IpcCallError");
      expect(err.statusCode).toBe(404);
    }
  });
});
