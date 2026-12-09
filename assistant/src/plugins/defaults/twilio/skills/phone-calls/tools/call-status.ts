import { daemonFetch, err, isRecord, ok } from "./lib.js";

function field(session: Record<string, unknown>, key: string): string | null {
  const value = session[key];
  return typeof value === "string" ? value : null;
}

export async function run(input: Record<string, unknown>): Promise<{
  content: string;
  isError: boolean;
}> {
  const callSessionId = input.call_session_id;
  if (typeof callSessionId !== "string" || !callSessionId.trim()) {
    return err(
      "call_session_id is required — capture the id call_start returns.",
    );
  }

  const result = await daemonFetch(
    "GET",
    `calls/${encodeURIComponent(callSessionId.trim())}`,
  );

  if (!result.ok) {
    return err(result.error);
  }

  const session = result.data;
  const lines = [
    `Call Conversation: ${field(session, "callSessionId") ?? ""}`,
    `  Status: ${field(session, "status") ?? ""}`,
    `  To: ${field(session, "toNumber") ?? ""}`,
    `  From: ${field(session, "fromNumber") ?? ""}`,
  ];

  const providerCallSid = field(session, "providerCallSid");
  if (providerCallSid) {
    lines.push(`  Call SID: ${providerCallSid}`);
  }
  const task = field(session, "task");
  if (task) {
    lines.push(`  Task: ${task}`);
  }
  const startedAt = field(session, "startedAt");
  const endedAt = field(session, "endedAt");
  if (startedAt) {
    const endMs = endedAt ? Date.parse(endedAt) : Date.now();
    const durationSec = Math.round((endMs - Date.parse(startedAt)) / 1000);
    lines.push(`  Duration: ${durationSec}s`);
  }
  const lastError = field(session, "lastError");
  if (lastError) {
    lines.push(`  Last Error: ${lastError}`);
  }
  const pendingQuestion = session.pendingQuestion;
  if (isRecord(pendingQuestion)) {
    lines.push("");
    lines.push(
      `  Pending Question: ${field(pendingQuestion, "questionText") ?? ""}`,
    );
    lines.push(`  Question ID: ${field(pendingQuestion, "id") ?? ""}`);
  }

  return ok(lines.join("\n"));
}
