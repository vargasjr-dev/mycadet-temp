/**
 * Shared plumbing for the phone-calls skill's sandbox tools.
 *
 * The tools run in the sandbox subprocess and reach the daemon through its
 * host-only loopback port — the same trust posture as the document-editor
 * skill's scripts, which present the daemon's own service identity to the
 * routes they compose. The calls routes demand the calls scopes, which the
 * daemon's general service profile deliberately omits, so the identity
 * presents the purpose-scoped `daemon_calls_v1` profile instead.
 */

const RUNTIME_PORT = process.env.RUNTIME_HTTP_PORT || "7821";
const BASE_URL = `http://127.0.0.1:${RUNTIME_PORT}`;

const IDENTITY: Record<string, string> = {
  "x-cadet-subject": "svc:daemon:self",
  "x-cadet-principal-type": "svc_daemon",
  "x-cadet-scope-profile": "daemon_calls_v1",
};

export interface ToolResult {
  content: string;
  isError: boolean;
}

export function ok(content: string): ToolResult {
  return { content, isError: false };
}

export function err(message: string): ToolResult {
  return { content: message, isError: true };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Dial a daemon route with the service identity. Returns the parsed JSON
 * body on success, or the server's error message on failure.
 */
export async function daemonFetch(
  method: string,
  path: string,
  body?: unknown,
): Promise<
  { ok: true; data: Record<string, unknown> } | { ok: false; error: string }
> {
  let response: Response;
  try {
    response = await fetch(`${BASE_URL}/v1/${path}`, {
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

/**
 * Normalize user-supplied phone input to E.164 — strips formatting, ensures
 * the leading +, and prepends +1 for bare 10-digit US numbers. The calls
 * domain validates E.164 strictly and the route does not normalize, so the
 * tools do it here.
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
