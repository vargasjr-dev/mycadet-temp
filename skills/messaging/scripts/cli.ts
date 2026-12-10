#!/usr/bin/env bun

/**
 * The messaging skill's entry point.
 *
 * `bun cli.ts <op> [flags]` — read, search, send, and manage messages
 * across the connected messaging platforms (Gmail, Outlook, Telegram,
 * Slack, Discord, WhatsApp). These commands compose the messaging routes
 * over the daemon's host-only loopback port, presenting the daemon's own
 * service identity — the same posture the twilio-setup call script uses.
 * Gmail and Outlook sends create real mailbox drafts; channel-addressable
 * destinations go out through the channel's transport and are recorded in
 * the chat's conversation.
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
      signal: AbortSignal.timeout(120_000),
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
  if (typeof parsed !== "object" || parsed === null) {
    return {
      ok: false,
      error: `Daemon returned a non-JSON response (${response.status})`,
    };
  }

  if (!response.ok) {
    const errorBody = (parsed as Record<string, unknown>).error;
    if (
      typeof errorBody === "object" &&
      errorBody !== null &&
      typeof (errorBody as Record<string, unknown>).message === "string"
    ) {
      return {
        ok: false,
        error: (errorBody as Record<string, unknown>).message as string,
      };
    }
    return { ok: false, error: `HTTP ${response.status}` };
  }

  return { ok: true, data: parsed as Record<string, unknown> };
}

function stringArg(
  args: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberArg(
  args: Record<string, string | boolean>,
  key: string,
): number | undefined {
  const value = args[key];
  if (typeof value !== "string") {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Request user confirmation via `assistant ui confirm`.
 * Blocks until the user approves, denies, or the request times out.
 */
export async function requestConfirmation(opts: {
  title: string;
  message: string;
  confirmLabel?: string;
}): Promise<boolean> {
  const args = [
    "assistant",
    "ui",
    "confirm",
    "--title",
    opts.title,
    "--message",
    opts.message,
    "--confirm-label",
    opts.confirmLabel ?? "Confirm",
    "--json",
  ];

  const proc = Bun.spawn(args, {
    windowsHide: true,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;

  try {
    const result = JSON.parse(stdout);
    return result.ok === true && result.confirmed === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

async function authTest(args: Record<string, string | boolean>): Promise<void> {
  const result = await daemonFetch("POST", "messaging/auth-test", {
    ...(stringArg(args, "platform")
      ? { platform: stringArg(args, "platform") }
      : {}),
    ...(stringArg(args, "account")
      ? { account: stringArg(args, "account") }
      : {}),
  });
  if (!result.ok) {
    fail(result.error);
  }
  printJson({ ok: true, data: result.data });
}

async function list(args: Record<string, string | boolean>): Promise<void> {
  const result = await daemonFetch("POST", "messaging/conversations", {
    ...(stringArg(args, "platform")
      ? { platform: stringArg(args, "platform") }
      : {}),
    ...(stringArg(args, "account")
      ? { account: stringArg(args, "account") }
      : {}),
    ...(stringArg(args, "types")
      ? {
          types: stringArg(args, "types")!
            .split(",")
            .map((t) => t.trim()),
        }
      : {}),
    ...(numberArg(args, "limit") !== undefined
      ? { limit: numberArg(args, "limit") }
      : {}),
  });
  if (!result.ok) {
    fail(result.error);
  }
  printJson({ ok: true, data: result.data });
}

async function read(args: Record<string, string | boolean>): Promise<void> {
  const conversationId = stringArg(args, "conversation-id");
  if (!conversationId) {
    fail("read requires --conversation-id <id>.");
  }
  const result = await daemonFetch("POST", "messaging/read", {
    ...(stringArg(args, "platform")
      ? { platform: stringArg(args, "platform") }
      : {}),
    ...(stringArg(args, "account")
      ? { account: stringArg(args, "account") }
      : {}),
    conversationId,
    ...(stringArg(args, "thread-id")
      ? { threadId: stringArg(args, "thread-id") }
      : {}),
    ...(numberArg(args, "limit") !== undefined
      ? { limit: numberArg(args, "limit") }
      : {}),
  });
  if (!result.ok) {
    fail(result.error);
  }
  printJson({ ok: true, data: result.data });
}

async function search(args: Record<string, string | boolean>): Promise<void> {
  const query = stringArg(args, "query");
  if (!query) {
    fail("search requires --query <text>.");
  }
  const result = await daemonFetch("POST", "messaging/search", {
    ...(stringArg(args, "platform")
      ? { platform: stringArg(args, "platform") }
      : {}),
    ...(stringArg(args, "account")
      ? { account: stringArg(args, "account") }
      : {}),
    query,
    ...(numberArg(args, "max-results") !== undefined
      ? { maxResults: numberArg(args, "max-results") }
      : {}),
  });
  if (!result.ok) {
    fail(result.error);
  }
  printJson({ ok: true, data: result.data });
}

async function markRead(args: Record<string, string | boolean>): Promise<void> {
  const conversationId = stringArg(args, "conversation-id");
  if (!conversationId) {
    fail("mark-read requires --conversation-id <id>.");
  }
  const result = await daemonFetch("POST", "messaging/mark-read", {
    ...(stringArg(args, "platform")
      ? { platform: stringArg(args, "platform") }
      : {}),
    ...(stringArg(args, "account")
      ? { account: stringArg(args, "account") }
      : {}),
    conversationId,
    ...(stringArg(args, "message-id")
      ? { messageId: stringArg(args, "message-id") }
      : {}),
  });
  if (!result.ok) {
    fail(result.error);
  }
  printJson({ ok: true, data: result.data });
}

async function send(args: Record<string, string | boolean>): Promise<void> {
  const conversationId = stringArg(args, "conversation-id");
  const text = stringArg(args, "text");
  if (!conversationId) {
    fail(
      "send requires --conversation-id <id> (a chat id on a channel, or an email address).",
    );
  }
  if (!text) {
    fail("send requires --text <body>.");
  }

  const conversationContext =
    stringArg(args, "conversation-context-id") ?? process.env.__CONVERSATION_ID;

  const result = await daemonFetch("POST", "messaging/send", {
    ...(stringArg(args, "platform")
      ? { platform: stringArg(args, "platform") }
      : {}),
    ...(stringArg(args, "account")
      ? { account: stringArg(args, "account") }
      : {}),
    conversationId,
    text,
    ...(stringArg(args, "subject")
      ? { subject: stringArg(args, "subject") }
      : {}),
    ...(stringArg(args, "thread-id")
      ? { threadId: stringArg(args, "thread-id") }
      : {}),
    ...(stringArg(args, "in-reply-to")
      ? { inReplyTo: stringArg(args, "in-reply-to") }
      : {}),
    ...(conversationContext
      ? { conversationContextId: conversationContext }
      : {}),
    ...(stringArg(args, "attachment-paths")
      ? {
          attachmentPaths: stringArg(args, "attachment-paths")!
            .split(",")
            .map((p) => p.trim()),
        }
      : {}),
  });
  if (!result.ok) {
    fail(result.error);
  }

  const data = result.data;
  if (typeof data.draftId === "string") {
    printJson({
      ok: true,
      data: {
        ...data,
        note: "A mailbox draft was created for review — it has not been sent. Review it in the mailbox, then send it there or tell me to send it.",
      },
    });
    return;
  }
  // The via tag is the delivery receipt: the notifications producer reads it
  // from the tool result to know a scheduled run already reached the user.
  printJson({ ok: true, data: { ...data, via: "messaging-script" } });
}

async function draftCreate(
  args: Record<string, string | boolean>,
): Promise<void> {
  const platform = stringArg(args, "platform");
  const conversationId = stringArg(args, "conversation-id");
  const text = stringArg(args, "text");
  if (!platform) {
    fail("draft-create requires --platform <platform>.");
  }
  if (!text) {
    fail("draft-create requires --text <body>.");
  }
  const result = await daemonFetch("POST", "messaging/drafts/create", {
    platform,
    ...(conversationId ? { conversationId } : {}),
    text,
    ...(stringArg(args, "subject")
      ? { subject: stringArg(args, "subject") }
      : {}),
  });
  if (!result.ok) {
    fail(result.error);
  }
  printJson({ ok: true, data: result.data });
}

async function draftList(
  args: Record<string, string | boolean>,
): Promise<void> {
  const platform = stringArg(args, "platform");
  if (!platform) {
    fail("draft-list requires --platform <platform>.");
  }
  const result = await daemonFetch("POST", "messaging/drafts/list", {
    platform,
  });
  if (!result.ok) {
    fail(result.error);
  }
  printJson({ ok: true, data: result.data });
}

async function draftDelete(
  args: Record<string, string | boolean>,
): Promise<void> {
  const platform = stringArg(args, "platform");
  const draftId = stringArg(args, "draft-id");
  if (!platform || !draftId) {
    fail("draft-delete requires --platform <platform> and --draft-id <id>.");
  }
  const result = await daemonFetch(
    "DELETE",
    `messaging/drafts/${encodeURIComponent(platform)}/${encodeURIComponent(draftId)}`,
  );
  if (!result.ok) {
    fail(result.error);
  }
  printJson({ ok: true, data: result.data });
}

async function style(args: Record<string, string | boolean>): Promise<void> {
  const platform = stringArg(args, "platform");
  if (!platform) {
    fail("style requires --platform <platform>.");
  }
  const result = await daemonFetch("POST", "messaging/analyze-style", {
    platform,
    ...(stringArg(args, "account")
      ? { account: stringArg(args, "account") }
      : {}),
    ...(numberArg(args, "max-messages") !== undefined
      ? { maxMessages: numberArg(args, "max-messages") }
      : {}),
    ...(stringArg(args, "query-filter")
      ? { queryFilter: stringArg(args, "query-filter") }
      : {}),
  });
  if (!result.ok) {
    fail(result.error);
  }
  const data = result.data;
  printJson({
    ok: true,
    data: {
      ...data,
      note: "Style and relationship memories saved. Future drafts will automatically reflect the writing style.",
    },
  });
}

async function digest(args: Record<string, string | boolean>): Promise<void> {
  const result = await daemonFetch("POST", "messaging/sender-digest", {
    ...(stringArg(args, "platform")
      ? { platform: stringArg(args, "platform") }
      : {}),
    ...(stringArg(args, "account")
      ? { account: stringArg(args, "account") }
      : {}),
    ...(stringArg(args, "query") ? { query: stringArg(args, "query") } : {}),
    ...(numberArg(args, "max-messages") !== undefined
      ? { maxMessages: numberArg(args, "max-messages") }
      : {}),
    ...(numberArg(args, "max-senders") !== undefined
      ? { maxSenders: numberArg(args, "max-senders") }
      : {}),
    ...(stringArg(args, "page-token")
      ? { pageToken: stringArg(args, "page-token") }
      : {}),
  });
  if (!result.ok) {
    fail(result.error);
  }
  printJson({ ok: true, data: result.data });
}

async function archive(args: Record<string, string | boolean>): Promise<void> {
  const query = stringArg(args, "query");
  if (!query) {
    fail(
      'archive requires --query <query> (e.g. "from:newsletter@example.com category:promotions newer_than:90d").',
    );
  }

  // Bulk archiving acts on many messages at once, so the confirmation is
  // part of the operation: a blocking dialog the user must approve.
  const skipConfirm = args["yes"] === true;
  if (!skipConfirm) {
    const confirmed = await requestConfirmation({
      title: "Archive messages",
      message: `Archive all messages matching "${query}"? This moves them out of the inbox in bulk. Never offer Delete or Trash for these operations.`,
      confirmLabel: "Archive",
    });
    if (!confirmed) {
      fail("Archive cancelled — nothing was archived.");
    }
  }

  const result = await daemonFetch("POST", "messaging/archive", {
    ...(stringArg(args, "platform")
      ? { platform: stringArg(args, "platform") }
      : {}),
    ...(stringArg(args, "account")
      ? { account: stringArg(args, "account") }
      : {}),
    query,
  });
  if (!result.ok) {
    fail(result.error);
  }
  printJson({
    ok: true,
    data: {
      ...result.data,
      summary: `Archived ${String(result.data.archived)} messages.`,
    },
  });
}

const COMMANDS: Record<
  string,
  (args: Record<string, string | boolean>) => Promise<void>
> = {
  "auth-test": authTest,
  list,
  read,
  search,
  "mark-read": markRead,
  send,
  "draft-create": draftCreate,
  "draft-list": draftList,
  "draft-delete": draftDelete,
  style,
  digest,
  archive,
};

if (import.meta.main) {
  const command = process.argv[2];
  const handler = command !== undefined ? COMMANDS[command] : undefined;
  if (!handler) {
    fail(
      "Usage: bun cli.ts <auth-test|list|read|search|mark-read|send|draft-create|draft-list|draft-delete|style|digest|archive> [flags] — see the messaging skill for the flags.",
    );
  }

  await handler(parseArgs(process.argv.slice(3)));
}
