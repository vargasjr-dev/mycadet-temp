import { z } from "zod";

import {
  listInvokedToolNames,
  listToolInvocations,
  type ToolInvocationCursor,
  type ToolInvocationOutcome,
} from "../../persistence/tool-usage-store.js";
import { redactJsonStringLeaves } from "../../security/redact-json.js";
import { redactSensitiveFields } from "../../security/redaction.js";
import { redactSecrets } from "../../security/secret-scanner.js";
import { ACTOR_PRINCIPALS } from "../auth/route-policy.js";
import { BadRequestError } from "./errors.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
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
  outcome: z.enum(OUTCOMES),
  riskLevel: z.string(),
  durationMs: z.number(),
  createdAt: z.number(),
  model: z.string().nullable(),
});

export const monitoringToolsResponseSchema = z.object({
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

// Older rows predate write-time redaction. Never forward unparseable inputs.
function preview(raw: string, input = false): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    const value = redactSensitiveFields({ parsed }).parsed;
    return JSON.stringify(redactJsonStringLeaves(value).value).slice(0, 4096);
  } catch {
    return input ? "[redacted]" : redactSecrets(raw).slice(0, 1000);
  }
}

function handleMonitoringTools({ queryParams }: RouteHandlerArgs) {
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
  const invocations = rows.slice(0, pageSize).map((row) =>
    invocationSchema.parse({
      ...row,
      input: preview(row.input, true),
      result: preview(row.result),
      conversationTitle:
        row.conversationTitle && redactSecrets(row.conversationTitle),
    }),
  );
  const last = invocations.at(-1);
  return {
    invocations,
    nextCursor: rows.length > pageSize && last ? encodeCursor(last) : null,
    ...(before ? {} : { toolNames: listInvokedToolNames() }),
  };
}

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "monitoring_tools",
    endpoint: "monitoring/tools",
    method: "GET",
    policy: {
      requiredScopes: ["settings.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    summary: "List recent tool invocations",
    description: "Recent tool calls with redacted previews, newest first.",
    tags: ["monitoring"],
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
    responseBody: monitoringToolsResponseSchema,
    handler: handleMonitoringTools,
  },
];
