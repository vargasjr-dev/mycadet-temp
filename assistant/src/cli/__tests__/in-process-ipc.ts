import { spyOn } from "bun:test";

import type { CliIpcCallResult } from "../../ipc/cli-client.js";
import * as cliClient from "../../ipc/cli-client.js";
import type {
  RouteDefinition,
  RouteHandlerArgs,
} from "../../runtime/routes/types.js";
import { reportIpcFailureWithoutExiting } from "./run-assistant-command.js";

/** Exercise CLI requests through the daemon's route handlers without opening a socket. */
export function installIpcDispatch(routes: readonly RouteDefinition[]) {
  let online = true;
  async function call(
    method: string,
    params: RouteHandlerArgs = {},
  ): Promise<CliIpcCallResult> {
    if (!online) {
      return {
        ok: false,
        error: "Gateway is not reachable over IPC: connect ENOENT",
      };
    }
    const route = routes.find((r) => r.operationId === method);
    if (!route) {
      return { ok: false, error: `Unknown method: ${method}` };
    }
    try {
      const result = await route.handler({
        body: params.body,
        queryParams: params.queryParams,
      });
      return { ok: true, result };
    } catch (err) {
      const { buildIpcErrorResponse } =
        await import("../../ipc/assistant-server.js");
      const { error, statusCode, errorCode, errorDetails } =
        buildIpcErrorResponse("test-req", err);
      return {
        ok: false,
        error: error ?? "Unknown error",
        statusCode,
        errorCode,
        errorDetails,
      };
    }
  }
  // Route handlers return unknown. Leave response validation to the CLI.
  const client: { cliIpcCall: typeof cliClient.cliIpcCall<unknown> } =
    cliClient;
  const callSpy = spyOn(client, "cliIpcCall").mockImplementation(call);
  const exitSpy = spyOn(cliClient, "exitFromIpcResult").mockImplementation(
    (result) => {
      reportIpcFailureWithoutExiting(result);
      throw new Error("CLI exited after IPC failure");
    },
  );
  return {
    disconnect() {
      online = false;
    },
    restore() {
      callSpy.mockRestore();
      exitSpy.mockRestore();
    },
  };
}
