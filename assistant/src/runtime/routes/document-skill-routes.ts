/**
 * Route handlers for the document-editor skill's scripts.
 *
 * The skill's tools used to run in-process in the daemon and reach the store
 * through `tools/document/document-tool.ts`; they are now standalone scripts
 * the model runs with the bash tool, and this file is their server side. It
 * carries the tool-shaped semantics the web CRUD routes in
 * `documents-routes.ts` deliberately lack: streaming update with
 * most-recent-document resolution, the empty-draft dedupe on create, find and
 * replace-text, delete, open, and the `document_editor_*` client messages
 * that open and refresh the live editor panel.
 *
 * Policies name no scopes on purpose: the daemon's port is host-only
 * (loopback-bound on the desktop, loopback-published in docker), so the
 * callers here are inside the host trust boundary by construction — the same
 * posture that lets the dev-bypass context exist. Data-level containment
 * still applies: every handler takes the calling conversation's id and, for
 * local principals (the desktop trust boundary, the same class the in-process
 * tools resolved), treats it as guardian-equivalent; every other principal is
 * scoped to documents associated with that conversation.
 */
import { z } from "zod";

import {
  createDocument,
  DEFAULT_DOCUMENT_TITLE,
  deleteDocument,
  findInDocument,
  findRecentEmptyDocumentByTitle,
  getDocumentById,
  getDocumentsForConversation,
  isDocumentAssociatedWithConversation,
  replaceInDocument,
  searchDocumentsByTitle,
  updateDocumentContent,
} from "../../documents/document-store.js";
import { getConversation } from "../../persistence/conversation-crud.js";
import { broadcastMessage } from "../assistant-event-hub.js";
import { ACTOR_PRINCIPALS } from "../auth/route-policy.js";
import {
  getOriginClientId,
  publishDocumentsChanged,
} from "../sync/resource-sync-events.js";
import { BadRequestError, InternalError, NotFoundError } from "./errors.js";
import type { RouteDefinition } from "./types.js";

const EMPTY_DOCUMENT_DEDUPE_WINDOW_MS = 5 * 60 * 1000;

type LoadedDocument = NonNullable<ReturnType<typeof getDocumentById>>;

/**
 * The caller's principal type, as the HTTP adapter derived it from the
 * verified auth context. The IPC adapter fills `local` when no verified
 * context exists — CLI-local callers. Empty (unrecognized) resolves to the
 * contained path, never the privileged one.
 */
function callerPrincipalType(
  headers: Record<string, string> | undefined,
): string {
  return headers?.["x-cadet-principal-type"] ?? "";
}

/**
 * The tool layer pre-compiled the pattern for a friendlier error than the
 * raw RegExp throw; the store's find catches and returns null (reading as
 * "not found"), and its replace lets the raw error escape.
 */
function validateRegexPattern(pattern: string): void {
  try {
    new RegExp(pattern);
  } catch (err) {
    throw new BadRequestError(
      `Invalid regex: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Whether the caller may touch this document. A local principal speaks from
 * the desktop trust boundary (the same class the in-process tools resolved
 * via `canActOnPrivilegedDocuments`); every other principal is contained to
 * documents associated with the conversation it names.
 */
function canAccessDocument(
  surfaceId: string,
  conversationId: string,
  principalType: string,
): boolean {
  if (principalType === "local") {
    return true;
  }
  return isDocumentAssociatedWithConversation(surfaceId, conversationId);
}

function requireConversation(body: Record<string, unknown>): string {
  const conversationId = body.conversationId;
  if (typeof conversationId !== "string" || conversationId.trim() === "") {
    throw new BadRequestError(
      "conversationId is required — the scripts inject it from $__CONVERSATION_ID",
    );
  }
  if (!getConversation(conversationId)) {
    throw new NotFoundError("Conversation not found");
  }
  return conversationId;
}

function loadAccessibleDocument(
  surfaceId: string,
  conversationId: string,
  principalType: string,
): LoadedDocument {
  if (!canAccessDocument(surfaceId, conversationId, principalType)) {
    throw new NotFoundError("Document not found");
  }
  const doc = getDocumentById(surfaceId);
  if (!doc) {
    throw new NotFoundError("Document not found");
  }
  return doc;
}

function emitEditorShow(doc: LoadedDocument, conversationId: string): void {
  broadcastMessage(
    {
      type: "document_editor_show",
      conversationId,
      surfaceId: doc.surfaceId,
      title: doc.title,
      initialContent: doc.content,
      revision: doc.revision,
    },
    conversationId,
  );
  broadcastMessage(
    {
      type: "ui_surface_show",
      conversationId,
      surfaceId: `preview-${doc.surfaceId}`,
      surfaceType: "document_preview",
      display: "inline",
      title: doc.title,
      data: {
        title: doc.title,
        surfaceId: doc.surfaceId,
        subtitle: "Document",
      },
    },
    conversationId,
  );
}

function emitEditorUpdate(
  surfaceId: string,
  conversationId: string,
  markdown: string,
  mode: "append" | "replace",
  revision: number | undefined,
): void {
  broadcastMessage(
    {
      type: "document_editor_update",
      conversationId,
      surfaceId,
      markdown,
      mode,
      revision,
    },
    conversationId,
  );
}

/**
 * If the model just created an empty same-title document in this conversation
 * and is now creating a second one with real content, reuse the first row
 * instead of producing a duplicate. Returns the reused document, or `null`
 * when no dedupe applies. Ported verbatim from the in-process tool.
 */
function maybeReuseEmptyDocument(
  conversationId: string,
  title: string,
  initialContent: string,
): LoadedDocument | null {
  if (initialContent.length === 0) {
    return null;
  }
  const existing = findRecentEmptyDocumentByTitle(
    conversationId,
    title,
    EMPTY_DOCUMENT_DEDUPE_WINDOW_MS,
  );
  if (!existing) {
    return null;
  }
  const update = updateDocumentContent(
    existing.surfaceId,
    initialContent,
    "replace",
  );
  if (!update.success) {
    return null;
  }
  const doc = getDocumentById(existing.surfaceId);
  if (!doc) {
    return null;
  }
  // Use document_editor_update — not document_editor_show — because the empty
  // draft is typically still OPEN on the macOS client. A *_show on an open doc
  // triggers DocumentManager.closeDocument() → async save() of the OLD (empty)
  // content, clobbering the initialContent we just persisted.
  emitEditorUpdate(
    doc.surfaceId,
    conversationId,
    initialContent,
    "replace",
    update.revision,
  );
  return doc;
}

/**
 * Resolve the target document for an update. An explicit surface id is used
 * verbatim; when absent, the update targets the conversation's most recently
 * updated document — the one being streamed into. This lets a model stream
 * chunks with only `content` instead of threading the opaque id back through
 * every call, a step weak models routinely drop.
 */
function resolveUpdateSurfaceId(
  conversationId: string,
  surfaceId: unknown,
): string {
  if (typeof surfaceId === "string" && surfaceId.trim() !== "") {
    return surfaceId;
  }
  const docs = getDocumentsForConversation(conversationId);
  if (docs.length === 0) {
    throw new BadRequestError(
      "surfaceId is required: no document is open in this conversation. Create one first.",
    );
  }
  return docs[0].surfaceId;
}

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "createSkillDocument",
    endpoint: "document-skill/create",
    method: "POST",
    policy: {
      requiredScopes: [],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Create a document for the document-editor skill",
    description:
      "Create a document owned by a conversation, optionally seeded with Markdown, and emit the editor-show messages that open the live editor panel. Reuses an empty same-title draft created in the last five minutes instead of duplicating it.",
    tags: ["documents"],
    requestBody: z.object({
      conversationId: z.string().describe("Owning conversation"),
      title: z.string().optional().describe("Document title"),
      initialContent: z
        .string()
        .optional()
        .describe("Markdown to seed the document with"),
    }),
    handler: ({ body, headers }) => {
      const payload = body ?? {};
      const conversationId = requireConversation(payload);
      const title =
        typeof payload.title === "string" && payload.title.trim() !== ""
          ? payload.title
          : undefined;
      const initialContent =
        typeof payload.initialContent === "string"
          ? payload.initialContent
          : "";

      const reused = maybeReuseEmptyDocument(
        conversationId,
        title ?? DEFAULT_DOCUMENT_TITLE,
        initialContent,
      );
      if (reused) {
        publishDocumentsChanged(getOriginClientId(headers));
        return {
          success: true as const,
          surface_id: reused.surfaceId,
          title: reused.title,
          reused: true,
        };
      }

      const created = createDocument({
        conversationId,
        title,
        content: initialContent,
      });
      if (!created.success) {
        throw new InternalError(created.error);
      }
      const doc = getDocumentById(created.surfaceId);
      if (!doc) {
        throw new InternalError("Created document could not be read back");
      }
      emitEditorShow(doc, conversationId);
      publishDocumentsChanged(getOriginClientId(headers));
      return {
        success: true as const,
        surface_id: doc.surfaceId,
        title: doc.title,
      };
    },
  },

  {
    operationId: "openSkillDocument",
    endpoint: "document-skill/:id/open",
    method: "POST",
    policy: {
      requiredScopes: [],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Open a document in the editor panel",
    description:
      "Emit the editor-show messages that open the live editor panel for an existing document.",
    tags: ["documents"],
    requestBody: z.object({
      conversationId: z.string().describe("Calling conversation"),
    }),
    handler: ({ pathParams, body, headers }) => {
      const payload = body ?? {};
      const conversationId = requireConversation(payload);
      const doc = loadAccessibleDocument(
        pathParams!.id,
        conversationId,
        callerPrincipalType(headers),
      );
      emitEditorShow(doc, conversationId);
      return { success: true as const, surface_id: doc.surfaceId };
    },
  },

  {
    operationId: "updateSkillDocument",
    endpoint: "document-skill/update",
    method: "POST",
    policy: {
      requiredScopes: [],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Append to or replace a document's content",
    description:
      "Write Markdown into a document. Without a surface id, targets the conversation's most recently updated document so streaming chunks need only `content`.",
    tags: ["documents"],
    requestBody: z.object({
      conversationId: z.string().describe("Calling conversation"),
      surfaceId: z
        .string()
        .optional()
        .describe(
          "Document to write. Defaults to the conversation's most recent.",
        ),
      content: z.string().describe("Markdown to set or append"),
      mode: z
        .enum(["append", "replace"])
        .optional()
        .describe('Defaults to "append"'),
    }),
    handler: ({ body, headers }) => {
      const payload = body ?? {};
      const conversationId = requireConversation(payload);
      if (typeof payload.content !== "string") {
        throw new BadRequestError("content is required and must be a string");
      }
      const mode =
        payload.mode === "replace" || payload.mode === "append"
          ? payload.mode
          : "append";
      const surfaceId = resolveUpdateSurfaceId(
        conversationId,
        payload.surfaceId,
      );
      loadAccessibleDocument(
        surfaceId,
        conversationId,
        callerPrincipalType(headers),
      );

      const result = updateDocumentContent(surfaceId, payload.content, mode);
      if (!result.success) {
        throw new InternalError(result.error);
      }
      // The store drops append content that merely restates the document's
      // tail, so the client renders what actually landed rather than the
      // submission.
      emitEditorUpdate(
        surfaceId,
        conversationId,
        result.appliedMarkdown,
        mode,
        result.revision,
      );
      publishDocumentsChanged(getOriginClientId(headers));
      return {
        success: true as const,
        surface_id: surfaceId,
        mode,
        duplicate_leading_content_skipped:
          result.duplicateLeadingContentSkipped,
      };
    },
  },

  {
    operationId: "findInSkillDocument",
    endpoint: "document-skill/:id/find",
    method: "POST",
    policy: {
      requiredScopes: [],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Search inside a document",
    description:
      "Find literal or regex matches of a query in a document, with line numbers and offsets.",
    tags: ["documents"],
    requestBody: z.object({
      conversationId: z.string().describe("Calling conversation"),
      query: z.string().describe("Text or regex pattern to find"),
      regex: z.boolean().optional().describe("Treat the query as a regex"),
      caseSensitive: z.boolean().optional().describe("Case-sensitive matching"),
    }),
    handler: ({ pathParams, body, headers }) => {
      const payload = body ?? {};
      const conversationId = requireConversation(payload);
      const query = payload.query;
      if (typeof query !== "string" || query === "") {
        throw new BadRequestError("query is required");
      }
      loadAccessibleDocument(
        pathParams!.id,
        conversationId,
        callerPrincipalType(headers),
      );
      if (payload.regex === true) {
        validateRegexPattern(query);
      }

      const result = findInDocument(pathParams!.id, query, {
        regex: payload.regex === true,
        caseSensitive: payload.caseSensitive === true,
      });
      if (!result) {
        throw new NotFoundError("Document not found");
      }
      return {
        success: true as const,
        surface_id: result.surfaceId,
        total_matches: result.totalMatches,
        matches: result.matches.map((m) => ({
          line_number: m.lineNumber,
          line_content: m.lineContent,
          match_start: m.matchStart,
          match_end: m.matchEnd,
          match_text: m.matchText,
        })),
      };
    },
  },

  {
    operationId: "replaceInSkillDocument",
    endpoint: "document-skill/:id/replace-text",
    method: "POST",
    policy: {
      requiredScopes: [],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Replace text inside a document",
    description:
      "Replace literal or regex matches of `find` with `replace`, optionally capped, and emit the editor-update message when content changed.",
    tags: ["documents"],
    requestBody: z.object({
      conversationId: z.string().describe("Calling conversation"),
      find: z.string().describe("Text or regex pattern to replace"),
      replace: z.string().optional().describe('Replacement text (default: "")'),
      regex: z.boolean().optional().describe("Treat `find` as a regex"),
      caseSensitive: z.boolean().optional().describe("Case-sensitive matching"),
      maxReplacements: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Cap on the number of replacements"),
    }),
    handler: ({ pathParams, body, headers }) => {
      const payload = body ?? {};
      const conversationId = requireConversation(payload);
      const find = payload.find;
      if (typeof find !== "string" || find === "") {
        throw new BadRequestError("find is required");
      }
      const surfaceId = pathParams!.id;
      loadAccessibleDocument(
        surfaceId,
        conversationId,
        callerPrincipalType(headers),
      );
      if (payload.regex === true) {
        validateRegexPattern(find);
      }

      const result = replaceInDocument(
        surfaceId,
        find,
        typeof payload.replace === "string" ? payload.replace : "",
        {
          regex: payload.regex === true,
          caseSensitive: payload.caseSensitive === true,
          maxReplacements:
            typeof payload.maxReplacements === "number"
              ? payload.maxReplacements
              : undefined,
        },
      );
      if (!result.success) {
        throw new BadRequestError(result.error);
      }
      if (result.content_changed) {
        emitEditorUpdate(
          surfaceId,
          conversationId,
          result.content,
          "replace",
          result.revision,
        );
        publishDocumentsChanged(getOriginClientId(headers));
      }
      return {
        success: true as const,
        surface_id: surfaceId,
        replacements_made: result.replacements_made,
        content_changed: result.content_changed,
      };
    },
  },

  {
    operationId: "deleteSkillDocument",
    endpoint: "document-skill/:id",
    method: "DELETE",
    policy: {
      requiredScopes: [],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Delete a document",
    description: "Delete a document and all of its comments.",
    tags: ["documents"],
    queryParams: [
      {
        name: "conversationId",
        schema: { type: "string" },
        description: "Calling conversation",
      },
    ],
    handler: ({ pathParams, queryParams, headers }) => {
      const conversationId = queryParams?.conversationId ?? "";
      if (conversationId.trim() === "") {
        throw new BadRequestError("conversationId is required");
      }
      const surfaceId = pathParams!.id;
      loadAccessibleDocument(
        surfaceId,
        conversationId,
        callerPrincipalType(headers),
      );
      if (!deleteDocument(surfaceId)) {
        throw new NotFoundError("Document not found");
      }
      publishDocumentsChanged(getOriginClientId(headers));
      return { success: true as const, surface_id: surfaceId };
    },
  },

  {
    operationId: "readSkillDocument",
    endpoint: "document-skill/:id/read",
    method: "GET",
    policy: {
      requiredScopes: [],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "Read a document's full content",
    description:
      "Return a document's title, Markdown content, and metadata after checking the caller may access it.",
    tags: ["documents"],
    queryParams: [
      {
        name: "conversationId",
        schema: { type: "string" },
        description: "Calling conversation",
      },
    ],
    handler: ({ pathParams, queryParams, headers }) => {
      const conversationId = queryParams?.conversationId ?? "";
      if (conversationId.trim() === "") {
        throw new BadRequestError("conversationId is required");
      }
      const doc = loadAccessibleDocument(
        pathParams!.id,
        conversationId,
        callerPrincipalType(headers),
      );
      return {
        success: true as const,
        surface_id: doc.surfaceId,
        title: doc.title,
        content: doc.content,
        word_count: doc.wordCount,
        created_at: doc.createdAt,
        updated_at: doc.updatedAt,
        revision: doc.revision,
      };
    },
  },

  {
    operationId: "listSkillDocuments",
    endpoint: "document-skill/list",
    method: "GET",
    policy: {
      requiredScopes: [],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "List documents",
    description:
      "List the calling conversation's documents, or — with a query — search titles. A local principal searches across conversations; every other principal is scoped to its own.",
    tags: ["documents"],
    queryParams: [
      {
        name: "conversationId",
        schema: { type: "string" },
        description: "Calling conversation",
      },
      {
        name: "query",
        schema: { type: "string" },
        description: "Title substring filter",
      },
    ],
    handler: ({ queryParams, headers }) => {
      const conversationId = queryParams?.conversationId ?? "";
      if (conversationId.trim() === "") {
        throw new BadRequestError("conversationId is required");
      }
      const query = queryParams?.query?.trim();
      const privileged = callerPrincipalType(headers) === "local";
      const docs = query
        ? searchDocumentsByTitle(query, privileged ? {} : { conversationId })
        : getDocumentsForConversation(conversationId);
      return {
        documents: docs.map((d) => ({
          surface_id: d.surfaceId,
          title: d.title,
          word_count: d.wordCount,
          created_at: d.createdAt,
          updated_at: d.updatedAt,
        })),
      };
    },
  },
];
