/**
 * Route handlers for the user's connected messaging platforms.
 *
 * Each handler is a pass-through to the messaging provider registry — the
 * same seam the bundled messaging tools ran in-process — so a skill script
 * composes the same provider operations the tool era did. Channel sends are
 * not split out: when the destination names an addressable channel, the send
 * handler delegates to the same transport `channels/send` serves, so both
 * doors share one seam and one conversation record.
 */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import { and, eq, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { z } from "zod";

import {
  createDraft as createLocalDraft,
  deleteDraft as deleteLocalDraft,
  listDrafts as listLocalDrafts,
} from "../../messaging/draft-store.js";
import {
  getProviderConnection,
  resolveProvider,
} from "../../messaging/provider-resolution.js";
import type {
  Message,
  OutboundAttachment,
} from "../../messaging/provider-types.js";
import {
  createDraft,
  createDraftRaw,
  getProfile,
  getThread,
} from "../../messaging/providers/gmail/client.js";
import { buildMultipartMime } from "../../messaging/providers/gmail/mime-builder.js";
import {
  createDraft as createOutlookDraft,
  createReplyDraft as createOutlookReplyDraft,
  toOutlookFileAttachments,
} from "../../messaging/providers/outlook/client.js";
import type { OutlookDraftMessage } from "../../messaging/providers/outlook/types.js";
import { extractStylePatterns } from "../../messaging/style-analyzer.js";
import { getMemoryDb } from "../../persistence/db-connection.js";
import {
  enqueueMemoryJob,
  isMemoryEnabled,
} from "../../persistence/jobs-store.js";
import { memoryGraphNodes } from "../../persistence/schema/memory-graph.js";
import { clampUnitInterval } from "../../plugins/defaults/memory/validation.js";
import { wrapUntrustedContent } from "../../security/untrusted-content.js";
import { guessMimeType } from "../../util/mime-type.js";
import { truncate } from "../../util/truncate.js";
import { DAEMON_INTERNAL_ASSISTANT_ID } from "../assistant-scope.js";
import { ACTOR_PRINCIPALS } from "../auth/route-policy.js";
import { isProactivelyAddressable, sendChannelText } from "../channel-send.js";
import { BadRequestError, NotFoundError } from "./errors.js";
import { parseBody } from "./parse-body.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";

// ---------------------------------------------------------------------------
// Provider plumbing (the tool era's shared helpers, daemon-side now)
// ---------------------------------------------------------------------------

/** Email providers that accept file attachments on outbound sends. */
const ATTACHMENT_CAPABLE_PLATFORMS = new Set(["gmail", "outlook"]);

/** Read attachment files from disk into in-memory parts for outbound sending. */
async function readAttachments(paths: string[]): Promise<OutboundAttachment[]> {
  return Promise.all(
    paths.map(async (filePath) => ({
      filename: basename(filePath),
      mimeType: guessMimeType(filePath),
      data: await readFile(filePath),
    })),
  );
}

export function extractHeader(
  headers: Array<{ name: string; value: string }> | undefined,
  name: string,
): string {
  return (
    headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ??
    ""
  );
}

/**
 * Extracts the bare email from an address that may carry a display name,
 * angle brackets, or RFC 5322 comments. Prefers the last angle-bracketed
 * segment containing `@` so a display name like `"Acme <support@acme.com>"`
 * never wins over the real mailbox.
 */
export function extractEmail(address: string): string {
  const cleaned = address.replace(/\(.*?\)/g, "");
  const segments = [...cleaned.matchAll(/<([^>]+)>/g)].map((m) => m[1]);
  if (segments.length > 0) {
    const emailSegment = [...segments].reverse().find((s) => s.includes("@"));
    if (emailSegment) {
      return emailSegment.trim().toLowerCase();
    }
  }
  return address
    .replace(/<[^>]+>/g, "")
    .replace(/\(.*?\)/g, "")
    .trim()
    .toLowerCase();
}

/** True when `value` contains a usable mailbox (has `@`, no spaces). */
export function isMailboxAddress(value: string): boolean {
  const email = extractEmail(value);
  return email.includes("@") && !email.includes(" ");
}

/**
 * RFC 5322-aware address list parser. Splits a header value like
 * `"Doe, Jane" <jane@example.com>, bob@example.com` into individual
 * addresses without breaking on commas inside quoted display names.
 */
export function parseAddressList(header: string): string[] {
  const addresses: string[] = [];
  let current = "";
  let inQuotes = false;
  const inAngle = false;

  for (let i = 0; i < header.length; i++) {
    const ch = header[i];

    if (ch === '"' && !inAngle) {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === "\\" && inQuotes) {
      current += ch;
      if (i + 1 < header.length) {
        current += header[i + 1];
        i++;
      }
    } else if (ch === "," && !inQuotes && !inAngle) {
      const trimmed = current.trim();
      if (trimmed) {
        addresses.push(trimmed);
      }
      current = "";
    } else {
      current += ch;
    }
  }

  const trimmed = current.trim();
  if (trimmed) {
    addresses.push(trimmed);
  }

  return addresses;
}

/** Wrap message text as untrusted content so provider output stays quarantined. */
function wrapMessageContent(msg: Message): Message {
  const source =
    msg.platform === "gmail" || msg.platform === "outlook" ? "email" : "slack";
  return {
    ...msg,
    text: wrapUntrustedContent(msg.text, {
      source,
      sourceDetail: msg.sender.email ?? msg.sender.name,
    }),
  };
}

/** Map legacy caller kinds to valid MemoryType values. */
const KIND_TO_MEMORY_TYPE: Record<string, string> = {
  style: "behavioral",
  relationship: "semantic",
};

function upsertMemoryItem(opts: {
  kind: string;
  subject: string;
  statement: string;
  importance: number;
}): void {
  const db = getMemoryDb();
  if (!db) {
    return;
  }
  const now = Date.now();
  const content = `${opts.subject}\n${opts.statement}`;

  const existing = db
    .select()
    .from(memoryGraphNodes)
    .where(
      and(
        eq(memoryGraphNodes.content, content),
        sql`${memoryGraphNodes.fidelity} != 'gone'`,
      ),
    )
    .get();

  if (existing) {
    db.update(memoryGraphNodes)
      .set({
        content,
        type: KIND_TO_MEMORY_TYPE[opts.kind] ?? opts.kind,
        fidelity: "vivid",
        significance: clampUnitInterval(
          Math.max(existing.significance ?? 0, opts.importance),
        ),
        lastAccessed: now,
        sourceType: existing.sourceType === "direct" ? "direct" : "inferred",
      })
      .where(eq(memoryGraphNodes.id, existing.id))
      .run();
    if (isMemoryEnabled()) {
      enqueueMemoryJob("embed_graph_node", { nodeId: existing.id });
    }
  } else {
    const id = uuid();
    db.insert(memoryGraphNodes)
      .values({
        id,
        content,
        type: KIND_TO_MEMORY_TYPE[opts.kind] ?? opts.kind,
        created: now,
        lastAccessed: now,
        lastConsolidated: now,
        emotionalCharge:
          '{"valence":0,"intensity":0.1,"decayCurve":"linear","decayRate":0.05,"originalIntensity":0.1}',
        fidelity: "vivid",
        confidence: 0.8,
        significance: clampUnitInterval(opts.importance),
        stability: 14,
        reinforcementCount: 0,
        lastReinforced: now,
        sourceConversations: "[]",
        sourceType: "inferred",
        narrativeRole: null,
        partOfStory: null,
      })
      .run();
    if (isMemoryEnabled()) {
      enqueueMemoryJob("embed_graph_node", { nodeId: id });
    }
  }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handleAuthTest({ body }: RouteHandlerArgs) {
  const request = parseBody(AuthTestRequestSchema, body);
  const provider = await resolveProvider(request.platform);
  const conn = await getProviderConnection(provider, request.account);
  return provider.testConnection(conn);
}
async function handleListConversations({ body }: RouteHandlerArgs) {
  const request = parseBody(ListConversationsRequestSchema, body);
  const provider = await resolveProvider(request.platform);
  const conn = await getProviderConnection(provider, request.account);
  const conversations = await provider.listConversations(conn, {
    types: request.types,
    limit: request.limit,
  });
  return { conversations };
}

async function handleReadMessages({ body }: RouteHandlerArgs) {
  const request = parseBody(ReadRequestSchema, body);
  const provider = await resolveProvider(request.platform);
  const conn = await getProviderConnection(provider, request.account);
  let messages: Message[];
  if (request.threadId && provider.getThreadReplies) {
    messages = await provider.getThreadReplies(
      conn,
      request.conversationId,
      request.threadId,
      { limit: request.limit },
    );
  } else {
    messages = await provider.getHistory(conn, request.conversationId, {
      limit: request.limit,
    });
  }
  return { messages: messages.map(wrapMessageContent) };
}

async function handleSearch({ body }: RouteHandlerArgs) {
  const request = parseBody(SearchRequestSchema, body);
  const provider = await resolveProvider(request.platform);
  const conn = await getProviderConnection(provider, request.account);
  const result = await provider.search(conn, request.query, {
    count: request.maxResults,
  });
  return { ...result, messages: result.messages.map(wrapMessageContent) };
}

async function handleMarkRead({ body }: RouteHandlerArgs) {
  const request = parseBody(MarkReadRequestSchema, body);
  const provider = await resolveProvider(request.platform);
  if (!provider.markRead) {
    throw new BadRequestError(
      `${provider.displayName} does not support marking messages as read.`,
    );
  }
  const conn = await getProviderConnection(provider, request.account);
  await provider.markRead(conn, request.conversationId, request.messageId);
  return { ok: true };
}

async function handleSend({ body }: RouteHandlerArgs) {
  const request = parseBody(SendRequestSchema, body);
  const attachmentPaths = request.attachmentPaths?.length
    ? request.attachmentPaths
    : undefined;

  // A channel whose transport can be addressed from a named chat is sent
  // through the transport, which is the one send implementation for that
  // channel, records what it sent, and reaches channels with no messaging
  // provider at all. A platform named outright is checked first; one
  // auto-detected from the connected providers is checked the same way.
  const namedChannel =
    request.platform && isProactivelyAddressable(request.platform)
      ? request.platform
      : undefined;
  const provider = namedChannel
    ? undefined
    : await resolveProvider(request.platform);
  const channel =
    namedChannel ??
    (provider && isProactivelyAddressable(provider.id)
      ? provider.id
      : undefined);

  if (channel) {
    if (attachmentPaths?.length) {
      throw new BadRequestError(
        "Attachments are only supported on Gmail and Outlook.",
      );
    }
    // A channel's transport sends as the channel's one bot identity, so an
    // account cannot select where the send goes out from. Refusing is
    // safer than silently sending from the default account.
    if (request.account) {
      throw new BadRequestError(
        `account does not apply to ${channel}: a channel send goes out as the channel's own bot.`,
      );
    }
    const sent = await sendChannelText({
      channel,
      target: {
        kind: "chat",
        chatId: request.conversationId,
        ...(request.threadId ? { threadId: request.threadId } : {}),
      },
      text: request.text,
      renderRichly: true,
      // A script names only the conversation it acts for; the home
      // comparison decides on its own.
      sender: request.conversationContextId
        ? { conversationId: request.conversationContextId }
        : undefined,
    });
    return {
      channel,
      conversationId: sent.chatId,
      threadId: sent.threadId,
      messageId: sent.lastMessageId,
    };
  }

  if (!provider) {
    throw new BadRequestError(
      `Messaging provider "${request.platform}" not found.`,
    );
  }

  if (
    attachmentPaths?.length &&
    !ATTACHMENT_CAPABLE_PLATFORMS.has(provider.id)
  ) {
    throw new BadRequestError(
      "Attachments are only supported on Gmail and Outlook.",
    );
  }

  const conn = await getProviderConnection(provider, request.account);

  // Gmail: create a draft instead of sending directly
  if (provider.id === "gmail") {
    if (!conn) {
      throw new BadRequestError(
        "Gmail requires an OAuth connection — is the account connected?",
      );
    }
    const gmailConn = conn;
    // Reply mode: thread_id provided - create a threaded draft with reply-all recipients
    if (request.threadId) {
      const thread = await getThread(gmailConn, request.threadId, "metadata", [
        "From",
        "To",
        "Cc",
        "Message-ID",
        "Subject",
      ]);
      const messages = thread.messages ?? [];
      if (!messages.length) {
        throw new BadRequestError("No messages found in this thread.");
      }

      const latest = messages[messages.length - 1];
      const latestHeaders = latest.payload?.headers ?? [];

      const messageIdHeader = extractHeader(latestHeaders, "Message-ID");
      let replySubject = extractHeader(latestHeaders, "Subject");
      if (replySubject && !replySubject.startsWith("Re:")) {
        replySubject = `Re: ${replySubject}`;
      }

      const profile = await getProfile(gmailConn);
      const userEmail = profile.emailAddress.toLowerCase();

      const allRecipients = new Set<string>();
      const allCc = new Set<string>();

      const fromAddr = extractHeader(latestHeaders, "From");
      const toAddrs = extractHeader(latestHeaders, "To");
      const ccAddrs = extractHeader(latestHeaders, "Cc");

      if (fromAddr) {
        allRecipients.add(fromAddr);
      }
      for (const addr of parseAddressList(toAddrs)) {
        allRecipients.add(addr);
      }
      for (const addr of parseAddressList(ccAddrs)) {
        allCc.add(addr);
      }

      const filterSelf = (addr: string) => extractEmail(addr) !== userEmail;
      const toList = [...allRecipients].filter(filterSelf);
      const ccList = [...allCc].filter(filterSelf);

      if (toList.length === 0) {
        throw new BadRequestError(
          "Could not determine reply recipients from thread.",
        );
      }

      if (attachmentPaths?.length) {
        const attachments = await readAttachments(attachmentPaths);
        const raw = buildMultipartMime({
          to: toList.join(", "),
          subject: replySubject,
          body: request.text,
          inReplyTo: messageIdHeader || undefined,
          cc: ccList.length > 0 ? ccList.join(", ") : undefined,
          attachments,
        });
        const draft = await createDraftRaw(gmailConn, raw, request.threadId);
        return { draftId: draft.id, to: toList, cc: ccList };
      }

      const draft = await createDraft(
        gmailConn,
        toList.join(", "),
        replySubject,
        request.text,
        messageIdHeader || undefined,
        ccList.length > 0 ? ccList.join(", ") : undefined,
        undefined,
        request.threadId,
      );
      return { draftId: draft.id, to: toList, cc: ccList };
    }

    if (attachmentPaths?.length) {
      const attachments = await readAttachments(attachmentPaths);
      const raw = buildMultipartMime({
        to: request.conversationId,
        subject: request.subject ?? "",
        body: request.text,
        inReplyTo: request.inReplyTo,
        attachments,
      });
      const draft = await createDraftRaw(gmailConn, raw, request.threadId);
      return {
        draftId: draft.id,
        attachments: attachments.map((a) => a.filename),
      };
    }

    const draft = await createDraft(
      gmailConn,
      request.conversationId,
      request.subject ?? "",
      request.text,
      request.inReplyTo,
      undefined,
      undefined,
      request.threadId,
    );
    return { draftId: draft.id };
  }

  // Outlook: create a Graph draft instead of sending. Recipients are
  // optional so a voice-composed email can land in Drafts before the user
  // names a To address.
  if (provider.id === "outlook") {
    if (!conn) {
      throw new BadRequestError(
        "Outlook requires an OAuth connection. Is the account connected?",
      );
    }

    const attachments = attachmentPaths?.length
      ? await readAttachments(attachmentPaths)
      : undefined;
    const graphAttachments = attachments?.length
      ? toOutlookFileAttachments(attachments)
      : undefined;
    const toAddress = isMailboxAddress(request.conversationId)
      ? extractEmail(request.conversationId)
      : undefined;

    if (request.inReplyTo) {
      const draft = await createOutlookReplyDraft(
        conn,
        request.inReplyTo,
        request.text,
      );
      return {
        draftId: draft.id,
        webLink: draft.webLink ?? undefined,
        to: toAddress,
      };
    }

    const draftBody: OutlookDraftMessage = {
      subject: request.subject ?? "",
      body: { contentType: "text", content: request.text },
      ...(toAddress
        ? { toRecipients: [{ emailAddress: { address: toAddress } }] }
        : {}),
      ...(graphAttachments ? { attachments: graphAttachments } : {}),
    };
    const draft = await createOutlookDraft(conn, draftBody);
    return {
      draftId: draft.id,
      webLink: draft.webLink ?? undefined,
      to: toAddress,
    };
  }

  // A provider with a send of its own and no direct transport (a plugin's,
  // for instance). Its send is tool-mediated and has no chat conversation
  // to record in.
  if (!provider.sendMessage) {
    throw new BadRequestError(
      `${provider.displayName} cannot send from here: it has no send of its own and no channel transport to address.`,
    );
  }
  const attachments = attachmentPaths?.length
    ? await readAttachments(attachmentPaths)
    : undefined;
  const result = await provider.sendMessage(
    conn,
    request.conversationId,
    request.text,
    {
      subject: request.subject,
      inReplyTo: request.inReplyTo,
      threadId: request.threadId,
      attachments,
      assistantId: DAEMON_INTERNAL_ASSISTANT_ID,
    },
  );
  return {
    conversationId: request.conversationId,
    threadId: result.threadId,
    messageId: result.id,
  };
}

function handleListDrafts({ body }: RouteHandlerArgs) {
  const request = parseBody(ListDraftsRequestSchema, body);
  return { drafts: listLocalDrafts(request.platform) };
}

function handleCreateDraft({ body }: RouteHandlerArgs) {
  const request = parseBody(CreateDraftRequestSchema, body);
  const draft = createLocalDraft({
    platform: request.platform,
    conversationId: request.conversationId,
    text: request.text,
    ...(request.subject ? { subject: request.subject } : {}),
  });
  return { draftId: draft.id };
}

function handleDeleteDraft({ pathParams }: RouteHandlerArgs) {
  const platform = pathParams?.platform;
  const draftId = pathParams?.draftId;
  if (!platform || !draftId) {
    throw new BadRequestError("platform and draftId are required.");
  }
  if (!deleteLocalDraft(platform, draftId)) {
    throw new NotFoundError(`Draft ${draftId} not found.`);
  }
  return { ok: true };
}

async function handleAnalyzeStyle({ body, abortSignal }: RouteHandlerArgs) {
  const request = parseBody(AnalyzeStyleRequestSchema, body);
  const provider = await resolveProvider(request.platform);
  const conn = await getProviderConnection(provider, request.account);
  const maxMessages = request.maxMessages ?? 50;
  // Search for sent messages using the platform's search
  const query =
    request.queryFilter ?? (provider.id === "gmail" ? "in:sent" : "from:me");
  const searchResult = await provider.search(conn, query, {
    count: maxMessages,
  });

  if (searchResult.messages.length === 0) {
    throw new BadRequestError(
      "No sent messages found. Send some messages first, then try again.",
    );
  }

  const result = await extractStylePatterns(searchResult.messages, abortSignal);

  if (result.stylePatterns.length === 0) {
    throw new BadRequestError(
      "No style patterns were extracted. Try with more messages.",
    );
  }

  let savedCount = 0;

  for (const pattern of result.stylePatterns) {
    const subject = `${provider.id} writing style: ${pattern.aspect}`;
    const importance = clampUnitInterval(
      Math.min(0.85, Math.max(0.55, pattern.importance ?? 0.65)),
    );
    upsertMemoryItem({
      kind: "style",
      subject,
      statement: pattern.summary,
      importance,
    });
    savedCount++;
  }

  for (const contact of result.contactObservations) {
    if (!contact.name || !contact.toneNote) {
      continue;
    }
    const subject = `${provider.id} relationship: ${contact.name}`;
    upsertMemoryItem({
      kind: "relationship",
      subject,
      statement: truncate(
        `${contact.name} (${contact.email}): ${contact.toneNote}`,
        500,
        "",
      ),
      importance: 0.6,
    });
    savedCount++;
  }

  const aspects = result.stylePatterns.map((p) => p.aspect).join(", ");
  const contactCount = result.contactObservations.length;
  return {
    messagesAnalyzed: searchResult.messages.length,
    stylePatterns: result.stylePatterns.length,
    contactObservations: contactCount,
    memoryItemsSaved: savedCount,
    aspects,
  };
}

async function handleSenderDigest({ body }: RouteHandlerArgs) {
  const request = parseBody(SenderDigestRequestSchema, body);
  const provider = await resolveProvider(request.platform);
  if (!provider.senderDigest) {
    throw new BadRequestError(
      `The ${provider.displayName} provider does not support sender digest scanning.`,
    );
  }
  const conn = await getProviderConnection(provider, request.account);
  const result = await provider.senderDigest(
    conn,
    request.query ?? "category:promotions newer_than:90d",
    {
      maxMessages: request.maxMessages,
      maxSenders: request.maxSenders,
      pageToken: request.pageToken,
    },
  );
  return {
    senders: result.senders,
    totalScanned: result.totalScanned,
    queryUsed: result.queryUsed,
    ...(result.truncated ? { truncated: true } : {}),
  };
}

async function handleArchiveByQuery({ body }: RouteHandlerArgs) {
  const request = parseBody(ArchiveRequestSchema, body);
  const provider = await resolveProvider(request.platform);
  if (!provider.archiveByQuery) {
    throw new BadRequestError(
      `The ${provider.displayName} provider does not support archive by query.`,
    );
  }
  const conn = await getProviderConnection(provider, request.account);
  const result = await provider.archiveByQuery(conn, request.query);
  return { archived: result.archived };
}

// ---------------------------------------------------------------------------
// Schemas + route table
// ---------------------------------------------------------------------------

const PlatformParam = z
  .string()
  .optional()
  .describe(
    "Platform to operate on (gmail, outlook, slack, ...). Auto-selected when only one is connected.",
  );

const AccountParam = z
  .string()
  .optional()
  .describe("Account to operate on when the provider holds several");

const AuthTestRequestSchema = z.object({
  platform: PlatformParam,
  account: AccountParam,
});

const ListConversationsRequestSchema = z.object({
  platform: PlatformParam,
  account: AccountParam,
  types: z
    .array(z.enum(["channel", "dm", "group", "inbox"]))
    .optional()
    .describe("Restrict the listing to these conversation types"),
  limit: z.number().optional().describe("Maximum conversations to list"),
});

const ReadRequestSchema = z.object({
  platform: PlatformParam,
  account: AccountParam,
  conversationId: z.string().describe("Conversation to read"),
  threadId: z.string().optional().describe("Read a specific thread's replies"),
  limit: z.number().optional().describe("Maximum messages to return"),
});

const SearchRequestSchema = z.object({
  platform: PlatformParam,
  account: AccountParam,
  query: z.string().describe("Search query in the platform's native syntax"),
  maxResults: z.number().optional().describe("Maximum results to return"),
});

const MarkReadRequestSchema = z.object({
  platform: PlatformParam,
  account: AccountParam,
  conversationId: z.string().describe("Conversation to mark read"),
  messageId: z
    .string()
    .optional()
    .describe("Mark a single message instead of the conversation"),
});

const SendRequestSchema = z.object({
  platform: PlatformParam,
  account: AccountParam,
  conversationId: z
    .string()
    .describe("Destination: a chat id on a channel, or an email address"),
  text: z.string().describe("Message text"),
  subject: z.string().optional().describe("Email subject (email providers)"),
  inReplyTo: z
    .string()
    .optional()
    .describe("Message id being replied to (email providers)"),
  threadId: z.string().optional().describe("Thread to reply within"),
  conversationContextId: z
    .string()
    .optional()
    .describe(
      "The conversation the send acts for, so the post is recorded there",
    ),
  attachmentPaths: z
    .array(z.string())
    .optional()
    .describe("File paths to attach (Gmail and Outlook only)"),
});

const SendResponseSchema = z.object({
  channel: z.string().optional(),
  conversationId: z.string().optional(),
  draftId: z.string().optional(),
  webLink: z.string().optional(),
  messageId: z.string().optional(),
  threadId: z.string().optional(),
  to: z.union([z.string(), z.array(z.string())]).optional(),
  cc: z.array(z.string()).optional(),
  attachments: z.array(z.string()).optional(),
});

const ListDraftsRequestSchema = z.object({
  platform: z.string().describe("Platform the drafts belong to"),
});

const DraftResponseSchema = z.object({
  draftId: z.string(),
});

const CreateDraftRequestSchema = z.object({
  platform: z.string().describe("Platform the draft belongs to"),
  conversationId: z.string().describe("Draft destination, when one is known"),
  text: z.string().describe("Draft body"),
  subject: z.string().optional().describe("Draft subject"),
});

const AnalyzeStyleRequestSchema = z.object({
  platform: z.string().describe("Platform whose sent messages to analyze"),
  account: AccountParam,
  maxMessages: z
    .number()
    .optional()
    .describe("Sent messages to analyze, 1-100 (default 50)"),
  queryFilter: z
    .string()
    .optional()
    .describe("Override the sent-messages search query"),
});

const SenderDigestRequestSchema = z.object({
  platform: PlatformParam,
  account: AccountParam,
  query: z
    .string()
    .optional()
    .describe(
      "Search query scoping the scan (default targets promotions from the last 90 days)",
    ),
  maxMessages: z.number().optional(),
  maxSenders: z.number().optional(),
  pageToken: z.string().optional(),
});

const ArchiveRequestSchema = z.object({
  platform: PlatformParam,
  account: AccountParam,
  query: z.string().describe("Archive messages matching this search query"),
});

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "messaging_auth_test",
    endpoint: "messaging/auth-test",
    method: "POST",
    policy: {
      requiredScopes: ["chat.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Verify a messaging platform connection",
    tags: ["messaging"],
    handler: handleAuthTest,
    requestBody: AuthTestRequestSchema,
    responseBody: z.record(z.string(), z.unknown()),
  },
  {
    operationId: "messaging_list_conversations",
    endpoint: "messaging/conversations",
    method: "POST",
    policy: {
      requiredScopes: ["chat.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "List conversations on a platform",
    tags: ["messaging"],
    handler: handleListConversations,
    requestBody: ListConversationsRequestSchema,
    responseBody: z.object({
      conversations: z.array(z.record(z.string(), z.unknown())),
    }),
  },
  {
    operationId: "messaging_read",
    endpoint: "messaging/read",
    method: "POST",
    policy: {
      requiredScopes: ["chat.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Read message history from a conversation",
    tags: ["messaging"],
    handler: handleReadMessages,
    requestBody: ReadRequestSchema,
    responseBody: z.object({
      messages: z.array(z.record(z.string(), z.unknown())),
    }),
  },
  {
    operationId: "messaging_search",
    endpoint: "messaging/search",
    method: "POST",
    policy: {
      requiredScopes: ["chat.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Search messages on a platform",
    tags: ["messaging"],
    handler: handleSearch,
    requestBody: SearchRequestSchema,
    responseBody: z.record(z.string(), z.unknown()),
  },
  {
    operationId: "messaging_mark_read",
    endpoint: "messaging/mark-read",
    method: "POST",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Mark a conversation or message as read",
    tags: ["messaging"],
    handler: handleMarkRead,
    requestBody: MarkReadRequestSchema,
    responseBody: z.object({ ok: z.boolean() }),
  },
  {
    operationId: "messaging_send",
    endpoint: "messaging/send",
    method: "POST",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Send a message or create a mailbox draft",
    description:
      "Channel-addressable destinations go out through the channel's transport; Gmail and Outlook create real mailbox drafts; other providers send through their own send.",
    tags: ["messaging"],
    handler: handleSend,
    requestBody: SendRequestSchema,
    responseBody: SendResponseSchema,
  },
  {
    operationId: "messaging_drafts_list",
    endpoint: "messaging/drafts/list",
    method: "POST",
    policy: {
      requiredScopes: ["chat.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "List local drafts for a platform",
    tags: ["messaging"],
    handler: handleListDrafts,
    requestBody: ListDraftsRequestSchema,
    responseBody: z.object({
      drafts: z.array(z.record(z.string(), z.unknown())),
    }),
  },
  {
    operationId: "messaging_drafts_create",
    endpoint: "messaging/drafts/create",
    method: "POST",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Create a local draft",
    tags: ["messaging"],
    handler: handleCreateDraft,
    requestBody: CreateDraftRequestSchema,
    responseBody: DraftResponseSchema,
  },
  {
    operationId: "messaging_drafts_delete",
    endpoint: "messaging/drafts/:platform/:draftId",
    method: "DELETE",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Delete a local draft",
    tags: ["messaging"],
    handler: handleDeleteDraft,
    responseBody: z.object({ ok: z.boolean() }),
  },
  {
    operationId: "messaging_analyze_style",
    endpoint: "messaging/analyze-style",
    method: "POST",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Analyze sent messages to extract writing style",
    tags: ["messaging"],
    handler: handleAnalyzeStyle,
    requestBody: AnalyzeStyleRequestSchema,
    responseBody: z.record(z.string(), z.unknown()),
  },
  {
    operationId: "messaging_sender_digest",
    endpoint: "messaging/sender-digest",
    method: "POST",
    policy: {
      requiredScopes: ["chat.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Scan messages and group by sender",
    tags: ["messaging"],
    handler: handleSenderDigest,
    requestBody: SenderDigestRequestSchema,
    responseBody: z.record(z.string(), z.unknown()),
  },
  {
    operationId: "messaging_archive_by_query",
    endpoint: "messaging/archive",
    method: "POST",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Archive messages matching a search query",
    tags: ["messaging"],
    handler: handleArchiveByQuery,
    requestBody: ArchiveRequestSchema,
    responseBody: z.record(z.string(), z.unknown()),
  },
];
