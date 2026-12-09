import { daemonFetch, err, ok } from "./lib.js";

interface CallSession {
  callSessionId: string;
  status: string;
  toNumber: string;
  fromNumber: string;
  providerCallSid: string | null;
  task: string | null;
  startedAt: string | null;
  endedAt: string | null;
  lastError: string | null;
  pendingQuestion: { id?: string; questionText?: string } | null;
}

export async function run(input: Record<string, unknown>): Promise<{
  content: string;
  isError: boolean;
}> {
  const callSessionId = input.call_session_id;
  if (typeof callSessionId !== "string" || !callSessionId.trim()) {
    return err("call_session_id is required — capture the id call_start returns.");
  }

  const result = await daemonFetch(
    "GET",
    `calls/${encodeURIComponent(callSessionId.trim())}`,
  );

  if (!result.ok) {
    return err(result.error);
  }

  const session = result.data as unknown as CallSession;
  const lines = [
    `Call Conversation: ${session.callSessionId}`,
    `  Status: ${session.status}`,
    `  To: ${session.toNumber}`,
    `  From: ${session.fromNumber}`,
  ];

  if (session.providerCallSid) {
    lines.push(`  Call SID: ${session.providerCallSid}`);
  }
  if (session.task) {
    lines.push(`  Task: ${session.task}`);
  }
  if (session.startedAt) {
    const endMs = session.endedAt ? Date.parse(session.endedAt) : Date.now();
    const durationSec = Math.round((endMs - Date.parse(session.startedAt)) / 1000);
    lines.push(`  Duration: ${durationSec}s`);
  }
  if (session.lastError) {
    lines.push(`  Last Error: ${session.lastError}`);
  }
  if (session.pendingQuestion) {
    lines.push("");
    lines.push(`  Pending Question: ${session.pendingQuestion.questionText ?? ""}`);
    lines.push(`  Question ID: ${session.pendingQuestion.id ?? ""}`);
  }

  return ok(lines.join("\n"));
}
