/**
 * Route handlers for the tool invocation audit log.
 *
 * GET /v1/audit?limit=20 — list recent tool invocations, newest first
 *
 * Inputs and results are redacted before they are stored (see
 * `persistence/tool-audit.ts`), so rows are served as they are. The app's
 * activity page reads this too, so it accepts actor principals.
 */

import { z } from "zod";

import {
  listInvokedToolNames,
  listToolInvocations,
  type ToolInvocationCursor,
  type ToolInvocationOutcome,
} from "../../persistence/tool-usage-store.js";
import { ACTOR_PRINCIPALS } from "../auth/route-policy.js";
import { BadRequestError } from "./errors.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 500;
const OUTCOMES = ["ran", "failed", "blocked"] as const;

const invocationSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  conversationTitle: z
    .string()
    .nullable()
    .describe("The conversation's title; null when it has none or is gone"),
  toolName: z.string(),
  input: z.string().describe("The tool input as JSON, secrets redacted"),
  result: z
    .string()
    .describe("The start of the result, secrets redacted, or why it failed"),
  decision: z
    .string()
    .describe(
      'How the call was allowed, or "error" / "denied" when it did not finish',
    ),
  outcome: z.enum(OUTCOMES),
  riskLevel: z.string(),
  matchedTrustRuleId: z.string().nullable(),
  durationMs: z.number(),
  createdAt: z.number(),
  argBytes: z.number().nullable(),
  resultBytes: z.number().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  inferenceProfile: z.string().nullable(),
  inferenceProfileSource: z.string().nullable(),
});

export const auditListResponseSchema = z.object({
  invocations: z.array(invocationSchema).describe("Tool invocation records"),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass as `before` for the next page; null on the last page"),
  toolNames: z
    .array(z.string())
    .optional()
    .describe("Every tool in the log, on the first page only"),
});

function encodeCursor(cursor: ToolInvocationCursor): string {
  return `${cursor.createdAt}:${cursor.id}`;
}

function parseCursor(raw: string): ToolInvocationCursor {
  const split = raw.indexOf(":");
  const createdAt = Number(raw.slice(0, split));
  const id = raw.slice(split + 1);
  if (split <= 0 || !Number.isInteger(createdAt) || id === "") {
    throw new BadRequestError("before must be a cursor from nextCursor");
  }
  return { createdAt, id };
}

function parseOutcome(raw: string): ToolInvocationOutcome {
  const outcome = OUTCOMES.find((value) => value === raw);
  if (!outcome) {
    throw new BadRequestError(`outcome must be one of ${OUTCOMES.join(", ")}`);
  }
  return outcome;
}

function handleAuditList({ queryParams }: RouteHandlerArgs) {
  const limitRaw = queryParams?.limit;
  const parsed = limitRaw !== undefined ? parseInt(limitRaw, 10) : NaN;
  const limit = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LIMIT;
  const before = queryParams?.before
    ? parseCursor(queryParams.before)
    : undefined;
  const pageSize = Math.min(limit, MAX_LIMIT);
  // One extra row says whether another page follows.
  const rows = listToolInvocations({
    limit: pageSize + 1,
    before,
    conversationId: queryParams?.conversationId || undefined,
    toolName: queryParams?.toolName || undefined,
    outcome: queryParams?.outcome
      ? parseOutcome(queryParams.outcome)
      : undefined,
  });
  const invocations = rows.slice(0, pageSize);
  const last = invocations.at(-1);
  return {
    invocations,
    nextCursor: rows.length > pageSize && last ? encodeCursor(last) : null,
    ...(before ? {} : { toolNames: listInvokedToolNames() }),
  };
}

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "audit_list",
    endpoint: "audit",
    method: "GET",
    policy: {
      requiredScopes: ["settings.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "List recent tool invocations",
    description:
      "Returns recent tool invocation records from the audit log, ordered by most recent first. Inputs and results are redacted before they are stored.",
    tags: ["audit"],
    queryParams: [
      {
        name: "limit",
        type: "integer",
        description: `Maximum number of entries to return (default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT})`,
      },
      {
        name: "before",
        type: "string",
        description: "Return entries after this one: a previous nextCursor",
      },
      {
        name: "conversationId",
        type: "string",
        description: "Only calls made in this conversation",
      },
      {
        name: "toolName",
        type: "string",
        description: "Only calls to this tool",
      },
      {
        name: "outcome",
        type: "string",
        schema: { type: "string", enum: [...OUTCOMES] },
        description:
          "Only calls that ran, failed while running, or were blocked before running",
      },
    ],
    responseBody: auditListResponseSchema,
    handler: handleAuditList,
  },
];
