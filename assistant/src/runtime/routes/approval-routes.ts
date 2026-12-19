/**
 * Route handlers for standalone approval endpoints.
 *
 * These endpoints resolve pending confirmations, secrets, and trust rules
 * by requestId — orthogonal to message sending.
 *
 * Auth is enforced at the transport layer (HTTP policy middleware, IPC
 * socket trust) — handlers contain only business logic.
 */
import { z } from "zod";

import { PendingToolQuestionSchema } from "../../api/responses/conversation-message.js";
import { syncTerminalGuardianRequestStatus } from "../../approvals/guardian-request-status-sync.js";
import { findConversation } from "../../daemon/conversation-registry.js";
import type { UserDecision } from "../../permissions/types.js";
import { getConversationByKey } from "../../persistence/conversation-key-store.js";
import {
  hasInteriorWhitespace,
  normalizeSecretValue,
} from "../../security/secret-normalize.js";
import { getLogger } from "../../util/logger.js";
import { ACTOR_PRINCIPALS } from "../auth/route-policy.js";
import {
  get,
  getByConversation,
  resolvePendingInteraction,
  resolvePluginInteraction,
} from "../pending-interactions.js";
import { listPending } from "../pending-store.js";
import { interactionSchema } from "../plugin-interaction.js";
import { BadRequestError, NotFoundError } from "./errors.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";

const log = getLogger("approval-routes");

function canonicalizeConfirmDecision(params: {
  decision: string;
  interaction: NonNullable<ReturnType<typeof get>>;
}): UserDecision | null {
  const { decision } = params;
  if (decision === "allow" || decision === "deny") {
    return decision;
  }
  return null;
}

/**
 * POST /v1/confirm — resolve a pending confirmation by requestId.
 */
function handleConfirm({ body }: RouteHandlerArgs) {
  const requestId = body?.requestId;
  const decision = body?.decision;

  if (!requestId || typeof requestId !== "string") {
    throw new BadRequestError("requestId is required");
  }

  const peeked = get(requestId);
  if (!peeked || peeked.kind === "plugin") {
    log.warn(
      { requestId, decision },
      "Confirmation POST for unknown requestId (already consumed or never registered)",
    );
    throw new NotFoundError("No pending interaction found for this requestId");
  }

  const effectiveDecision =
    typeof decision === "string"
      ? canonicalizeConfirmDecision({ decision, interaction: peeked })
      : null;

  if (effectiveDecision == null) {
    throw new BadRequestError("decision must resolve to allow or deny");
  }

  // Validation passed. Use get() here — the prompter (or ACP directResolve path)
  // owns deregistration via pendingInteractions.resolvePendingInteraction().
  const interaction = peeked;

  log.info(
    {
      requestId,
      decision: effectiveDecision,
      toolName: interaction.confirmationDetails?.toolName,
      conversationId: interaction.conversationId,
    },
    "Confirmation resolved",
  );

  // ACP permissions: resolve directly without a Conversation object.
  // No PermissionPrompter involved, so the route owns deregistration.
  if (interaction.directResolve) {
    resolvePendingInteraction(
      requestId,
      effectiveDecision === "allow" ? "approved" : "rejected",
    );
    interaction.directResolve(effectiveDecision);
    // When a guardian request was promoted for this confirmation, bring its
    // row to the matching terminal status and withdraw its cards; with no
    // such row the CAS misses and this is a no-op.
    void syncTerminalGuardianRequestStatus({
      requestId,
      status: effectiveDecision === "allow" ? "approved" : "denied",
      syncContext: "confirm-direct-resolve",
    });
    return { accepted: true };
  }

  const conversation = findConversation(interaction.conversationId);
  if (!conversation) {
    throw new NotFoundError(
      "Conversation not found for this pending confirmation",
    );
  }

  conversation.handleConfirmationResponse(requestId, effectiveDecision, {
    emissionContext: { source: "button" },
  });

  return { accepted: true };
}

/**
 * POST /v1/secret — resolve a pending secret request by requestId.
 */
function handleSecret({ body }: RouteHandlerArgs) {
  const requestId = body?.requestId;
  const delivery = body?.delivery;

  if (!requestId || typeof requestId !== "string") {
    throw new BadRequestError("requestId is required");
  }

  // Legacy compat shim: already-shipped web clients send `delivery: "none"` to
  // cancel a secret prompt. Normalize it to the cancellation path (value
  // undefined) so the request settles cleanly rather than 400-ing and stranding
  // the pending interaction.
  const isCancel = delivery === "none";
  const rawValue = isCancel ? undefined : body?.value;

  if (rawValue !== undefined && typeof rawValue !== "string") {
    throw new BadRequestError("value must be a string");
  }
  const value =
    rawValue === undefined ? undefined : normalizeSecretValue(rawValue);
  if (value !== undefined && value !== rawValue) {
    log.info(
      { hadEdgeWhitespace: true },
      "Trimmed edge whitespace from submitted secret value",
    );
  }
  if (value !== undefined && hasInteriorWhitespace(value)) {
    log.warn(
      { interiorWhitespace: true },
      "Submitted secret contains interior whitespace — expected for multi-line secrets (e.g. PEM keys), unexpected for API tokens",
    );
  }

  if (
    delivery !== undefined &&
    delivery !== "store" &&
    delivery !== "transient_send" &&
    delivery !== "none"
  ) {
    throw new BadRequestError('delivery must be "store" or "transient_send"');
  }

  const effectiveDelivery =
    isCancel || delivery === undefined ? undefined : delivery;

  const interaction = get(requestId);
  if (!interaction) {
    throw new NotFoundError("No pending interaction found for this requestId");
  }

  // /v1/secret only settles secret prompts. A requestId belonging to another
  // interaction kind (a confirmation or host-proxy request posted here from
  // stale or mismatched client state) must not be consumed or resolved with a
  // SecretPromptResult, which would strand its real approval/result endpoint.
  if (interaction.kind !== "secret") {
    throw new NotFoundError(
      "No pending secret request found for this requestId",
    );
  }

  // When a live conversation owns the request, route through it so the
  // SecretPrompter's ownership tracking and dispose path stay consistent (this
  // also drives the voice auto-resolve path). The prompter owns deregistration.
  const conversation = interaction.conversationId
    ? findConversation(interaction.conversationId)
    : undefined;
  if (conversation?.hasPendingSecret(requestId)) {
    conversation.handleSecretResponse(requestId, value, effectiveDelivery);
    return { accepted: true };
  }

  // Conversation-less requests (e.g. the CLI `credentials prompt` command) and
  // any request no live conversation owns resolve generically via the resolver
  // stored on the interaction, with no Conversation in the loop.
  const resolved = resolvePendingInteraction(
    requestId,
    value === undefined ? "cancelled" : "answered",
  );
  resolved?.rpcResolve?.({
    value: value ?? null,
    delivery: effectiveDelivery ?? "store",
    // A missing value here is a deliberate user cancel (the client dismissed
    // the prompt), distinct from the timeout path. Tag it so downstream callers
    // can treat it as a valid outcome rather than a failure.
    ...(value === undefined ? { reason: "cancelled" as const } : {}),
  });
  return { accepted: true };
}

/**
 * GET /v1/pending-interactions?conversationKey=...&conversationId=...
 *
 * Returns pending interactions. When conversationKey or conversationId is
 * provided, returns the outstanding confirmation, secret, plugin request, and question for
 * that conversation. When neither is provided, returns all pending
 * interactions across all conversations (diagnostic mode).
 *
 * This registry is the authority on whether a prompt is still awaiting the
 * user, so the conversation-scoped shape is what clients project their prompt
 * UI from: a key present with a `null` value states "nothing outstanding of
 * this kind" as positively as an object states the opposite. Every
 * conversation-scoped return path below therefore names all three keys, even
 * the early return for an unresolvable conversation. A client that sees a key
 * missing entirely is talking to an assistant that predates it, which is how
 * `pendingQuestion` consumers detect support without a version check.
 */
function handleListPendingInteractions({ queryParams }: RouteHandlerArgs) {
  const conversationKey = queryParams?.conversationKey;
  const conversationId = queryParams?.conversationId;

  // When no filters are provided, return all interactions (diagnostic mode).
  if (!conversationId && !conversationKey) {
    return {
      interactions: listPending(),
    };
  }

  let resolvedConversationId: string | undefined;
  if (conversationId) {
    resolvedConversationId = conversationId;
  } else if (conversationKey) {
    const mapping = getConversationByKey(conversationKey);
    resolvedConversationId = mapping?.conversationId;
  }

  if (!resolvedConversationId) {
    return {
      pendingPlugin: null,
      pendingConfirmation: null,
      pendingSecret: null,
      pendingQuestion: null,
    };
  }

  const interactions = getByConversation(resolvedConversationId);

  const plugin = interactions.find((i) => i.kind === "plugin");
  const confirmation = interactions.find(
    (i) => i.kind === "confirmation" || i.kind === "acp_confirmation",
  );
  const secret = interactions.find((i) => i.kind === "secret");
  // Newest-first for questions: a new user message supersedes an open
  // ask_question by steering to it, which settles the old prompt through its
  // abort signal rather than synchronously, so both can sit in the registry
  // for the width of that turn. The newer prompt is the one the user is being
  // asked, so it is the one to report.
  const questions = interactions.filter((i) => i.kind === "question");
  const question = questions[questions.length - 1];

  return {
    pendingPlugin: plugin?.pluginDetails
      ? { requestId: plugin.requestId, ...plugin.pluginDetails.request }
      : null,
    pendingConfirmation: confirmation
      ? {
          requestId: confirmation.requestId,
          toolName: confirmation.confirmationDetails?.toolName,
          toolUseId: confirmation.requestId,
          input: confirmation.confirmationDetails?.input ?? {},
          riskLevel: confirmation.confirmationDetails?.riskLevel ?? "unknown",
          executionTarget: confirmation.confirmationDetails?.executionTarget,
          allowlistOptions:
            confirmation.confirmationDetails?.allowlistOptions?.map((o) => ({
              label: o.label,
              pattern: o.pattern,
            })),
          scopeOptions: confirmation.confirmationDetails?.scopeOptions,
          persistentDecisionsAllowed:
            confirmation.confirmationDetails?.persistentDecisionsAllowed,
          acpToolKind: confirmation.confirmationDetails?.acpToolKind,
          acpOptions: confirmation.confirmationDetails?.acpOptions,
        }
      : null,
    pendingSecret: secret
      ? {
          requestId: secret.requestId,
          service: secret.secretDetails?.service,
          field: secret.secretDetails?.field,
          label: secret.secretDetails?.label,
          description: secret.secretDetails?.description,
          placeholder: secret.secretDetails?.placeholder,
          purpose: secret.secretDetails?.purpose,
          allowedTools: secret.secretDetails?.allowedTools,
          allowedDomains: secret.secretDetails?.allowedDomains,
          allowOneTimeSend: secret.secretDetails?.allowOneTimeSend,
        }
      : null,
    // Reported only with its `entries`, since the batch is what the card
    // renders; a prompt that somehow carries none is not something a client
    // could raise.
    pendingQuestion: question?.questionDetails
      ? {
          requestId: question.requestId,
          entries: question.questionDetails.entries,
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Route definitions
// ---------------------------------------------------------------------------

const pluginResponse = z.object({
  requestId: z.string().min(1),
  conversationId: z.string().min(1),
  decision: z.discriminatedUnion("accepted", [
    z.object({
      accepted: z.literal(true),
      text: z.string().trim().min(1).max(4096),
    }),
    z.object({ accepted: z.literal(false) }),
  ]),
});

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "plugin_interaction_response",
    endpoint: "plugin-interaction-response",
    method: "POST",
    policy: {
      requiredScopes: ["approval.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    requireGuardian: true,
    summary: "Resolve a pending plugin interaction",
    description: "Submit an edited value or dismiss the plugin request.",
    tags: ["approvals"],
    requestBody: pluginResponse,
    responseBody: z.object({ ok: z.boolean() }),
    handler: ({ body }) => {
      const parsed = pluginResponse.safeParse(body);
      if (!parsed.success) {
        throw new BadRequestError("Invalid plugin response");
      }
      const { requestId, conversationId, decision } = parsed.data;
      if (
        !resolvePluginInteraction(
          requestId,
          conversationId,
          decision.accepted ? decision.text : null,
        )
      ) {
        throw new NotFoundError(
          "No pending plugin request for this conversation",
        );
      }
      return { ok: true };
    },
  },
  {
    operationId: "confirm",
    endpoint: "confirm",
    method: "POST",
    policy: {
      requiredScopes: ["approval.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleConfirm,
    requireGuardian: true,
    summary: "Resolve a pending confirmation",
    description: "Approve or deny a pending tool confirmation by requestId.",
    tags: ["approvals"],
    requestBody: z.object({
      requestId: z.string().describe("Pending interaction request ID"),
      decision: z.string().describe("One of: allow, deny"),
    }),
    responseBody: z.object({
      accepted: z.boolean(),
    }),
  },
  {
    operationId: "secret",
    endpoint: "secret",
    method: "POST",
    policy: {
      requiredScopes: ["approval.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleSecret,
    requireGuardian: true,
    summary: "Resolve a pending secret request",
    description: "Provide a secret value for a pending secret request.",
    tags: ["approvals"],
    requestBody: z.object({
      requestId: z.string().describe("Pending interaction request ID"),
      value: z.string().describe("Secret value").optional(),
      delivery: z
        .string()
        .describe("Delivery mode: store or transient_send")
        .optional(),
    }),
    responseBody: z.object({
      accepted: z.boolean(),
    }),
  },
  {
    operationId: "pending_interactions",
    endpoint: "pending-interactions",
    method: "GET",
    policy: {
      requiredScopes: ["approval.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleListPendingInteractions,
    summary: "List pending interactions",
    description:
      "Return pending interactions. When conversationKey or conversationId is provided, returns details for that conversation. When neither is provided, returns all pending interactions.",
    tags: ["approvals"],
    queryParams: [
      {
        name: "conversationKey",
        description: "Conversation key (optional)",
      },
      {
        name: "conversationId",
        description: "Conversation ID (optional)",
      },
    ],
    responseBody: z.object({
      pendingConfirmation: z
        .object({})
        .passthrough()
        .describe("Pending confirmation details or null")
        .optional(),
      pendingSecret: z
        .object({
          requestId: z.string(),
          service: z.string().optional(),
          field: z.string().optional(),
          label: z.string().optional(),
          description: z.string().optional(),
          placeholder: z.string().optional(),
          purpose: z.string().optional(),
          allowedTools: z.array(z.string()).optional(),
          allowedDomains: z.array(z.string()).optional(),
          allowOneTimeSend: z.boolean().optional(),
        })
        .passthrough()
        .nullable()
        .describe("Pending secret request or null")
        .optional(),
      pendingPlugin: interactionSchema
        .safeExtend({ requestId: z.string() })
        .nullable()
        .optional(),
      pendingQuestion: PendingToolQuestionSchema.nullable()
        .describe("Outstanding ask_question prompt or null")
        .optional(),
      interactions: z
        .array(
          z.object({
            requestId: z.string(),
            conversationId: z.string().optional(),
            kind: z.string(),
            toolName: z.string().optional(),
            riskLevel: z.string().optional(),
          }),
        )
        .describe("All pending interactions (returned when no filters given)")
        .optional(),
    }),
  },
];
