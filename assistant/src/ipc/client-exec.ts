import { cliIpcCall } from "./cli-client.js";

export function clientActionName(action: string) {
  if (action === "bash") {
    return "host_bash";
  }
  return (
    "computer_use_" +
    (action === "type" ? "type_text" : action.replaceAll("-", "_"))
  );
}

export const CLIENT_EXEC_METHOD = "client_exec";
export async function invokeClientExec(
  target: string,
  action: string,
  input: Record<string, unknown>,
) {
  const handle = process.env.__CADET_SHELL_CALL;
  if (!handle) {
    throw new Error(
      "Run assistant clients exec in a foreground assistant bash call.",
    );
  }
  const response = await cliIpcCall<{ content: string; isError: boolean }>(
    CLIENT_EXEC_METHOD,
    { body: { handle, target, action, input } },
    { cancelOnDisconnect: true },
  );
  if (!response.ok || !response.result) {
    throw new Error(response.error ?? "Missing client result");
  }
  return response.result;
}
