import { cliIpcCall } from "./cli-client.js";

export const CLIENT_EXEC_METHOD = "client_exec";
export async function invokeClientExec(
  target: string,
  action: string,
  input: Record<string, unknown>,
  capture = false,
) {
  const conversationId = process.env.__CONVERSATION_ID;
  const nonce = process.env.__REVEAL_NONCE;
  if (!conversationId || !nonce) {
    throw new Error("Run clients exec from an active assistant conversation.");
  }
  const response = await cliIpcCall<{
    content: string;
    isError: boolean;
    screenshot?: string;
  }>(
    CLIENT_EXEC_METHOD,
    { body: { conversationId, nonce, target, action, input, capture } },
    { cancelOnDisconnect: true, timeoutMs: 120000 },
  );
  if (!response.ok || !response.result) {
    throw new Error(response.error ?? "Missing client result");
  }
  return response.result;
}
