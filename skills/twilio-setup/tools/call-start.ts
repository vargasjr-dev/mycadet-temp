import { daemonFetch, err, isE164, normalizePhoneNumber, ok } from "./lib.js";

interface ToolInput {
  phone_number: string;
  task: string;
  context?: string;
  caller_identity_mode?: string;
}

export async function run(input: Record<string, unknown>): Promise<{
  content: string;
  isError: boolean;
}> {
  const parsed = parseInput(input);
  if (typeof parsed === "string") {
    return err(`Invalid input for call_start: ${parsed}`);
  }

  const requestedPhone = normalizePhoneNumber(parsed.phone_number);
  if (!isE164(requestedPhone)) {
    return err(
      `"${parsed.phone_number}" is not a parseable phone number. Use E.164 (e.g. +14155551234).`,
    );
  }

  const conversationId = process.env.__CONVERSATION_ID;
  if (!conversationId) {
    return err("call_start requires a conversation context, which is missing.");
  }

  const result = await daemonFetch("POST", "calls/start", {
    phoneNumber: requestedPhone,
    task: parsed.task,
    conversationId,
    ...(parsed.context ? { context: parsed.context } : {}),
    ...(parsed.caller_identity_mode
      ? { callerIdentityMode: parsed.caller_identity_mode }
      : {}),
  });

  if (!result.ok) {
    return err(result.error);
  }

  const data = result.data;
  return ok(
    [
      "Call initiated successfully.",
      `  Call Conversation ID: ${String(data.callSessionId)}`,
      `  Call SID: ${String(data.callSid)}`,
      `  To: ${String(data.toNumber)}`,
      `  From: ${String(data.fromNumber)}`,
      `  Caller Identity Mode: ${String(data.callerIdentityMode)}`,
      `  Status: ${String(data.status)}`,
      "",
      "The AI voice assistant is now placing the call. Use call_status to check progress.",
    ].join("\n"),
  );
}

function parseInput(input: Record<string, unknown>): ToolInput | string {
  const phoneNumber = input.phone_number;
  if (typeof phoneNumber !== "string" || !phoneNumber.trim()) {
    return "phone_number is required and must be a phone number string";
  }
  const task = input.task;
  if (typeof task !== "string" || !task.trim()) {
    return "task is required and must be a description of what the call should accomplish";
  }
  const context = input.context;
  if (context !== undefined && typeof context !== "string") {
    return "context must be a string when provided";
  }
  const identityMode = input.caller_identity_mode;
  if (
    identityMode !== undefined &&
    identityMode !== "assistant_number" &&
    identityMode !== "user_number"
  ) {
    return 'caller_identity_mode must be "assistant_number" or "user_number" when provided';
  }
  return {
    phone_number: phoneNumber,
    task: task,
    ...(context !== undefined ? { context: context } : {}),
    ...(identityMode !== undefined
      ? { caller_identity_mode: identityMode }
      : {}),
  };
}
