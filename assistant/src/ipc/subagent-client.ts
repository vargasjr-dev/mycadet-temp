import { cliIpcCall } from "./cli-client.js";

// Only the parent daemon holds the running conversation and child manager.
// Keep the binding out of argv and stop pending startup on disconnect.
export const SUBAGENT_COMMAND_METHOD = "subagent_command";

export async function invokeSubagentCommand(
  action: string,
  input: Record<string, unknown>,
) {
  const handle = process.env.__CADET_SUBAGENT_CALL;
  if (!handle) {
    return {
      isError: true,
      content:
        "Run assistant subagent in a foreground assistant bash call with delegation enabled.",
    };
  }
  const response = await cliIpcCall<{ content: string; isError: boolean }>(
    SUBAGENT_COMMAND_METHOD,
    { body: { handle, action, input } },
    { cancelOnDisconnect: true },
  );
  if (!response.ok || !response.result) {
    return {
      isError: true,
      content: response.error ?? "Missing subagent result",
    };
  }
  return response.result;
}
