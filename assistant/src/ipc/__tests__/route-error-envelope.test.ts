/**
 * Unit tests for the IPC error envelope built from `RouteError` instances.
 *
 * Asserts that the server's error-envelope builder forwards the full
 * `RouteError` shape — including the `details` field — into the IPC response
 * envelope so IPC clients (e.g. gateway→daemon) receive the same structured
 * payload as HTTP clients (e.g. `version_incompatible` migration imports).
 */

import { describe, expect, test } from "bun:test";

import { IpcConnectError } from "@mycadet/gateway-client/ipc-client";

import {
  RouteError,
  UnprocessableEntityError,
} from "../../runtime/routes/errors.js";
import { buildIpcErrorResponse } from "../assistant-server.js";

describe("AssistantIpcServer error envelope", () => {
  test("forwards RouteError message, statusCode, and code", () => {
    const err = new RouteError("boom", "BOOM", 418);
    const response = buildIpcErrorResponse("req-1", err);

    expect(response.id).toBe("req-1");
    expect(response.error).toBe("boom");
    expect(response.statusCode).toBe(418);
    expect(response.errorCode).toBe("BOOM");
    expect(response.errorDetails).toBeUndefined();
  });

  test("forwards RouteError.details into errorDetails when present", () => {
    const details = {
      reason: "version_incompatible" as const,
      bundle_compat: { engineMin: "0.7.0" },
      runtime_version: "0.6.0",
    };
    const err = new UnprocessableEntityError(
      "incompatible bundle version",
      details,
    );

    const response = buildIpcErrorResponse("req-1", err);

    expect(response.errorCode).toBe("UNPROCESSABLE_ENTITY");
    expect(response.statusCode).toBe(422);
    expect(response.errorDetails).toEqual(details);
  });

  test("omits errorDetails when RouteError has no details", () => {
    const err = new UnprocessableEntityError("plain validation failure");

    const response = buildIpcErrorResponse("req-1", err);

    expect(response.errorCode).toBe("UNPROCESSABLE_ENTITY");
    // `errorDetails` must be omitted entirely (not `undefined` value) so the
    // serialized JSON envelope stays minimal.
    expect("errorDetails" in response).toBe(false);
  });

  test("non-RouteError errors are stringified into `error`", () => {
    const response = buildIpcErrorResponse("req-1", new Error("raw"));

    expect(response.error).toBe("Error: raw");
    expect(response.errorCode).toBeUndefined();
    expect(response.errorDetails).toBeUndefined();
  });

  test("IpcConnectError surfaces as 503 SERVICE_UNAVAILABLE", () => {
    const response = buildIpcErrorResponse(
      "req-1",
      new IpcConnectError("connect ENOENT /path/to/assistant.sock"),
    );

    expect(response.statusCode).toBe(503);
    expect(response.errorCode).toBe("SERVICE_UNAVAILABLE");
  });
});
