import { daemonFetch, err, ok } from "./lib.js";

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
  const reason = input.end_reason;
  if (reason !== undefined && typeof reason !== "string") {
    return err("end_reason must be a string when provided");
  }

  const result = await daemonFetch(
    "POST",
    `calls/${encodeURIComponent(callSessionId.trim())}/cancel`,
    {
      ...(typeof reason === "string" ? { reason } : {}),
    },
  );

  if (!result.ok) {
    return err(result.error);
  }

  const data = result.data;
  return ok(
    `Call ${String(data.callSessionId)} cancelled (status: ${String(data.status)}).`,
  );
}
