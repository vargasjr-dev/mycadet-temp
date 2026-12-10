#!/usr/bin/env bun

/**
 * The twilio-setup skill's call entry point.
 *
 * `bun call.ts <start|status|end> [flags]` — place an outbound AI voice
 * call, inspect a live one, or cancel it. These commands compose the same
 * calls routes the API surface exposes, over the daemon's host-only
 * loopback port, presenting the daemon's own service identity — the script
 * runs inside that trust boundary as the daemon's child, which is the same
 * posture that lets the gateway's forwarded-identity headers through
 * unverified.
 */

const RUNTIME_PORT = process.env.RUNTIME_HTTP_PORT || "7821";
const BASE_URL = `http://127.0.0.1:${RUNTIME_PORT}`;

/** The daemon's own service identity — the loopback trust boundary is the gate. */
const IDENTITY: Record<string, string> = {
  "x-cadet-subject": "svc:daemon:self",
  "x-cadet-principal-type": "svc_daemon",
  "x-cadet-scope-profile": "gateway_service_v1",
};

/** Parse `--key value` and `--flag` CLI arguments. */
export function parseArgs(argv: string[]): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      result[key] = true;
    } else {
      result[key] = next;
      i++;
    }
  }
  return result;
}

function printJson(data: unknown): void {
  process.stdout.write(JSON.stringify(data) + "\n");
}

/** Write `{ ok: false, error: message }` to stdout and exit 1. */
function fail(message: string): never {
  printJson({ ok: false, error: message });
  process.exit(1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Normalize user-supplied phone input to E.164 — strips formatting, ensures
 * the leading +, and prepends +1 for bare 10-digit US numbers. The calls
 * domain validates E.164 strictly and the route does not normalize, so the
 * script does it here.
 */
export function normalizePhoneNumber(input: string): string {
  const trimmed = input.trim();
  const leadingPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (leadingPlus) {
    return `+${digits}`;
  }
  if (digits.length === 10) {
    return `+1${digits}`;
  }
  return `+${digits}`;
}

export function isE164(value: string): boolean {
  return /^\+[1-9]\d{6,14}$/.test(value);
}

/**
 * Dial a daemon route with the service identity. Returns the parsed JSON
 * body on success, or the server's error message on failure. `fetchImpl`
 * is injectable for tests.
 */
export async function daemonFetch(
  method: string,
  path: string,
  body?: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<
  { ok: true; data: Record<string, unknown> } | { ok: false; error: string }
> {
  let response: Response;
  try {
    response = await fetchImpl(`${BASE_URL}/v1/${path}`, {
      method,
      headers: {
        ...IDENTITY,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (requestError) {
    return {
      ok: false,
      error: `Could not reach the daemon at ${BASE_URL}: ${
        requestError instanceof Error
          ? requestError.message
          : String(requestError)
      }`,
    };
  }

  const parsed: unknown = await response.json().catch(() => undefined);
  if (!isRecord(parsed)) {
    return {
      ok: false,
      error: `Daemon returned a non-JSON response (${response.status})`,
    };
  }

  if (!response.ok) {
    return { ok: false, error: errorFromBody(parsed, response.status) };
  }

  return { ok: true, data: parsed };
}

function errorFromBody(data: Record<string, unknown>, status: number): string {
  const errorBody = data.error;
  if (isRecord(errorBody) && typeof errorBody.message === "string") {
    return errorBody.message;
  }
  return `HTTP ${status}`;
}

/** Resolve the conversation the call belongs to. */
function conversationId(args: Record<string, string | boolean>): string {
  const override = args["conversation-id"];
  if (typeof override === "string" && override.trim()) {
    return override.trim();
  }
  const fromEnv = process.env.__CONVERSATION_ID;
  if (!fromEnv) {
    fail(
      "No conversation context. Run this script from the assistant's bash tool, or pass --conversation-id.",
    );
  }
  return fromEnv;
}

async function start(args: Record<string, string | boolean>): Promise<void> {
  const phone = args.phone;
  if (typeof phone !== "string" || !phone.trim()) {
    fail(
      "start requires --phone <number> (E.164 or near enough to normalize).",
    );
  }
  const task = args.task;
  if (typeof task !== "string" || !task.trim()) {
    fail(
      "start requires --task <description> — what the call should accomplish, in one concrete sentence.",
    );
  }

  const requestedPhone = normalizePhoneNumber(phone);
  if (!isE164(requestedPhone)) {
    fail(
      `"${phone}" is not a parseable phone number. Use E.164 (e.g. +14155551234).`,
    );
  }

  const identityMode = args.identity;
  if (
    identityMode !== undefined &&
    identityMode !== true &&
    identityMode !== "assistant_number" &&
    identityMode !== "user_number"
  ) {
    fail('--identity must be "assistant_number" or "user_number".');
  }

  const result = await daemonFetch("POST", "calls/start", {
    phoneNumber: requestedPhone,
    task: task.trim(),
    conversationId: conversationId(args),
    ...(typeof args.context === "string" ? { context: args.context } : {}),
    ...(typeof identityMode === "string"
      ? { callerIdentityMode: identityMode }
      : {}),
  });

  if (!result.ok) {
    fail(result.error);
  }

  printJson({
    ok: true,
    data: {
      callSessionId: result.data.callSessionId,
      callSid: result.data.callSid,
      toNumber: result.data.toNumber,
      fromNumber: result.data.fromNumber,
      status: result.data.status,
      note: "The AI voice assistant is now placing the call. Use `status` to check progress; save the callSessionId.",
    },
  });
}

function field(session: Record<string, unknown>, key: string): string {
  const value = session[key];
  return typeof value === "string" ? value : "";
}

async function status(args: Record<string, string | boolean>): Promise<void> {
  const sessionId = args["session-id"];
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    fail("status requires --session-id <id> — the id `start` returns.");
  }

  const result = await daemonFetch(
    "GET",
    `calls/${encodeURIComponent(sessionId.trim())}`,
  );
  if (!result.ok) {
    fail(result.error);
  }

  const session = result.data;
  const lines = [
    `Status: ${field(session, "status")}`,
    `To: ${field(session, "toNumber")}`,
    `From: ${field(session, "fromNumber")}`,
  ];

  const callSid = field(session, "providerCallSid");
  if (callSid) {
    lines.push(`Call SID: ${callSid}`);
  }
  const task = field(session, "task");
  if (task) {
    lines.push(`Task: ${task}`);
  }
  const startedAt = field(session, "startedAt");
  const endedAt = field(session, "endedAt");
  if (startedAt) {
    const endMs = endedAt ? Date.parse(endedAt) : Date.now();
    lines.push(
      `Duration: ${Math.round((endMs - Date.parse(startedAt)) / 1000)}s`,
    );
  }
  const lastError = field(session, "lastError");
  if (lastError) {
    lines.push(`Last Error: ${lastError}`);
  }
  const pendingQuestion = session.pendingQuestion;
  if (isRecord(pendingQuestion)) {
    lines.push(`Pending Question: ${field(pendingQuestion, "questionText")}`);
    lines.push(`Question ID: ${field(pendingQuestion, "id")}`);
  }

  printJson({
    ok: true,
    data: { callSessionId: sessionId.trim(), report: lines.join("\n") },
  });
}

async function end(args: Record<string, string | boolean>): Promise<void> {
  const sessionId = args["session-id"];
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    fail("end requires --session-id <id> — the id `start` returns.");
  }

  const result = await daemonFetch(
    "POST",
    `calls/${encodeURIComponent(sessionId.trim())}/cancel`,
    { ...(typeof args.reason === "string" ? { reason: args.reason } : {}) },
  );
  if (!result.ok) {
    fail(result.error);
  }

  printJson({
    ok: true,
    data: {
      callSessionId: result.data.callSessionId,
      status: result.data.status,
    },
  });
}

const COMMANDS: Record<
  string,
  (args: Record<string, string | boolean>) => Promise<void>
> = {
  start,
  status,
  end,
};

if (import.meta.main) {
  const command = process.argv[2];
  const handler = command !== undefined ? COMMANDS[command] : undefined;
  if (!handler) {
    fail(
      "Usage: bun call.ts <start|status|end> [flags] -- see the twilio-setup skill for the flags.",
    );
  }

  await handler(parseArgs(process.argv.slice(3)));
}
