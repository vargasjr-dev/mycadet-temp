/**
 * Canonical zod schema for the raw model-loop {@link ContentBlock} union in
 * `providers/types.ts` — the shape PERSISTED into `messages.content` and
 * consumed by plugins/hooks.
 *
 * This is deliberately distinct from `ConversationContentBlockSchema`
 * (`api/responses/conversation-message.ts`), which is the cleaned wire/display
 * projection: that form merges tool results into their calls and drops
 * internal fields, so it cannot validate raw persisted content.
 *
 * Provider variants preserve additional internal fields across round trips.
 * The provider types are inferred directly from these schemas.
 */
import { z } from "zod";

import { AnsweredQuestionSchema } from "../api/events/question-answered.js";
import { ToolActivityMetadataSchema } from "../api/events/tool-result.js";
import {
  ConversationDeletedBlockSchema,
  ConversationNoResponseBlockSchema,
  ConversationProviderErrorBlockSchema,
  ConversationReactionBlockSchema,
  ConversationSystemCardBlockSchema,
} from "../api/responses/conversation-message.js";

export const base64MediaSourceSchema = z
  .object({
    type: z.literal("base64"),
    media_type: z.string(),
    data: z.string(),
    filename: z.string().optional(),
  })
  .passthrough();

export const workspaceRefMediaSourceSchema = z
  .object({
    type: z.literal("workspace_ref"),
    media_type: z.string(),
    attachmentId: z.string(),
    sizeBytes: z.number(),
    filename: z.string().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
  })
  .passthrough();

export const mediaSourceSchema = z.discriminatedUnion("type", [
  base64MediaSourceSchema,
  workspaceRefMediaSourceSchema,
]);

export const textContentSchema = z
  .object({
    type: z.literal("text"),
    text: z.string(),
  })
  .passthrough();

export const thinkingContentSchema = z
  .object({
    type: z.literal("thinking"),
    thinking: z.string(),
    signature: z.string(),
    _startedAt: z.number().optional(),
    _completedAt: z.number().optional(),
  })
  .passthrough();

export const redactedThinkingContentSchema = z
  .object({
    type: z.literal("redacted_thinking"),
    data: z.string(),
  })
  .passthrough();

export const imageContentSchema = z
  .object({
    type: z.literal("image"),
    source: mediaSourceSchema,
    _attachmentId: z.string().optional(),
  })
  .passthrough();

export const fileContentSchema = z
  .object({
    type: z.literal("file"),
    source: mediaSourceSchema,
    extracted_text: z.string().optional(),
    _attachmentId: z.string().optional(),
  })
  .passthrough();

export const toolUseContentSchema = z
  .object({
    type: z.literal("tool_use"),
    id: z.string(),
    name: z.string(),
    input: z.record(z.string(), z.unknown()),
    _startedAt: z.number().optional(),
    _completedAt: z.number().optional(),
    _previewStartedAt: z.number().optional(),
    _answeredQuestion: AnsweredQuestionSchema.optional(),
    _confirmationDecision: z.string().optional(),
    _confirmationLabel: z.string().optional(),
    _riskLevel: z.string().optional(),
    _riskReason: z.string().optional(),
    _autoApproved: z.boolean().optional(),
    _matchedTrustRuleId: z.string().optional(),
    _approvalMode: z.string().optional(),
    _approvalReason: z.string().optional(),
    _riskThreshold: z.string().optional(),
    _riskScopeOptions: z
      .array(z.object({ pattern: z.string(), label: z.string() }))
      .optional(),
    _riskAllowlistOptions: z
      .array(
        z.object({
          label: z.string(),
          description: z.string(),
          pattern: z.string(),
        }),
      )
      .optional(),
    _riskDirectoryScopeOptions: z
      .array(z.object({ scope: z.string(), label: z.string() }))
      .optional(),
    _activityMetadata: ToolActivityMetadataSchema.optional(),
    providerMetadata: z
      .object({
        gemini: z
          .object({ thoughtSignature: z.string().optional() })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const toolResultContentSchema = z.looseObject({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  content: z.string(),
  is_error: z.boolean().optional(),
  get contentBlocks(): z.ZodOptional<z.ZodArray<typeof contentBlockSchema>> {
    return z.array(contentBlockSchema).optional();
  },
});

export const serverToolUseContentSchema = z
  .object({
    type: z.literal("server_tool_use"),
    _activityMetadata: ToolActivityMetadataSchema.optional(),
    id: z.string(),
    name: z.string(),
    input: z.record(z.string(), z.unknown()),
  })
  .passthrough();

export const webSearchToolResultContentSchema = z
  .object({
    type: z.literal("web_search_tool_result"),
    tool_use_id: z.string(),
    content: z.unknown(),
  })
  .passthrough();

/**
 * Client-rendered surface cards. `data`, `actions`, and `display` stay loose
 * because the concrete shape is chosen per `surfaceType` by
 * `daemon/message-types/surfaces.ts` — validating them strictly here would
 * reject renderable surfaces at the read boundary, which is exactly the
 * failure this variant exists to prevent.
 *
 * `display` is a bare string, not the `inline`/`panel` enum the
 * `ui_surface_show` WIRE event uses: persisted surfaces carry whatever the
 * `ui_show` tool wrote (`CurrentTurnSurface.display` is `string`), so an
 * LLM-chosen value must not fail the row.
 */
export const uiSurfaceContentSchema = z
  .object({
    type: z.literal("ui_surface"),
    surfaceId: z.string(),
    surfaceType: z.string().optional(),
    title: z.string().optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    actions: z.array(z.unknown()).optional(),
    display: z.string().optional(),
    completed: z.boolean().optional(),
  })
  .passthrough();

const variants = [
  textContentSchema,
  thinkingContentSchema,
  redactedThinkingContentSchema,
  imageContentSchema,
  fileContentSchema,
  toolUseContentSchema,
  toolResultContentSchema,
  serverToolUseContentSchema,
  webSearchToolResultContentSchema,
  uiSurfaceContentSchema,
  ConversationSystemCardBlockSchema,
  ConversationProviderErrorBlockSchema,
  ConversationReactionBlockSchema,
  ConversationDeletedBlockSchema,
  ConversationNoResponseBlockSchema,
] as const;
export const contentBlockSchema: z.ZodDiscriminatedUnion<
  typeof variants,
  "type"
> = z.discriminatedUnion("type", variants);

export const contentBlockArraySchema = z.array(contentBlockSchema);
