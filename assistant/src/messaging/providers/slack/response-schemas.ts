import { z } from "zod";

export const slackApiResponseSchema = z.looseObject({
  ok: z.boolean(),
  error: z.string().optional(),
});
export const slackOutboundApiResponseSchema = slackApiResponseSchema.extend({
  ts: z.string().optional(),
  upload_url: z.string().optional(),
  file_id: z.string().optional(),
});
export const slackHistoryResponseSchema = slackApiResponseSchema.extend({
  messages: z
    .array(
      z.looseObject({
        ts: z.string().optional(),
        blocks: z.array(z.unknown()).optional(),
      }),
    )
    .optional(),
});
export const slackAuthTestResponseSchema = slackApiResponseSchema.extend({
  url: z.string(),
  team: z.string(),
  user: z.string(),
  team_id: z.string(),
  user_id: z.string(),
});
export const slackBotsInfoResponseSchema = slackApiResponseSchema.extend({
  bot: z.looseObject({
    id: z.string(),
    user_id: z.string().optional(),
    app_id: z.string().optional(),
    name: z.string().optional(),
    deleted: z.boolean().optional(),
    updated: z.number().optional(),
  }),
});
const slackMessageSchema = z.looseObject({
  type: z.string(),
  subtype: z.string().optional(),
  ts: z.string(),
  user: z.string().optional(),
  bot_id: z.string().optional(),
  username: z.string().optional(),
  bot_profile: z.looseObject({ name: z.string().optional() }).optional(),
  text: z.string(),
  attachments: z.array(z.unknown()).optional(),
  blocks: z.array(z.unknown()).optional(),
  thread_ts: z.string().optional(),
  reply_count: z.number().optional(),
  reactions: z
    .array(
      z.looseObject({
        name: z.string(),
        count: z.number(),
        users: z.array(z.string()),
      }),
    )
    .optional(),
  files: z
    .array(
      z.looseObject({
        id: z.string(),
        name: z.string(),
        mimetype: z.string(),
        url_private_download: z.string().optional(),
        url_private: z.string().optional(),
        size: z.number().optional(),
      }),
    )
    .optional(),
});
const slackConversationSchema = z.looseObject({
  id: z.string(),
  name: z.string().optional(),
  name_normalized: z.string().optional(),
  is_channel: z.boolean().optional(),
  is_group: z.boolean().optional(),
  is_im: z.boolean().optional(),
  is_mpim: z.boolean().optional(),
  is_private: z.boolean().optional(),
  is_archived: z.boolean().optional(),
  is_member: z.boolean().optional(),
  topic: z.looseObject({ value: z.string() }).optional(),
  purpose: z.looseObject({ value: z.string() }).optional(),
  num_members: z.number().optional(),
  unread_count: z.number().optional(),
  unread_count_display: z.number().optional(),
  latest: slackMessageSchema.optional(),
  user: z.string().optional(),
  is_user_deleted: z.boolean().optional(),
});
export const slackConversationsListResponseSchema =
  slackApiResponseSchema.extend({
    channels: z.array(slackConversationSchema),
    response_metadata: z
      .looseObject({ next_cursor: z.string().optional() })
      .optional(),
  });
export const slackConversationHistoryResponseSchema =
  slackApiResponseSchema.extend({
    messages: z.array(slackMessageSchema),
    has_more: z.boolean(),
    response_metadata: z
      .looseObject({ next_cursor: z.string().optional() })
      .optional(),
  });
export const slackConversationRepliesResponseSchema =
  slackApiResponseSchema.extend({
    messages: z.array(slackMessageSchema),
    has_more: z.boolean(),
    response_metadata: z
      .looseObject({ next_cursor: z.string().optional() })
      .optional(),
  });
export const slackConversationsOpenResponseSchema =
  slackApiResponseSchema.extend({ channel: z.looseObject({ id: z.string() }) });
export const slackConversationInfoResponseSchema =
  slackApiResponseSchema.extend({ channel: slackConversationSchema });
const slackUserSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  real_name: z.string().optional(),
  tz: z.string().optional(),
  tz_label: z.string().optional(),
  tz_offset: z.number().optional(),
  profile: z
    .looseObject({
      display_name: z.string().optional(),
      real_name: z.string().optional(),
      email: z.string().optional(),
      image_48: z.string().optional(),
    })
    .optional(),
  is_bot: z.boolean().optional(),
  deleted: z.boolean().optional(),
});
export const slackUserInfoResponseSchema = slackApiResponseSchema.extend({
  user: slackUserSchema,
});
export const slackPostMessageResponseSchema = slackApiResponseSchema.extend({
  channel: z.string(),
  ts: z.string(),
  message: slackMessageSchema.optional(),
});
const slackSearchMatchSchema = z.looseObject({
  iid: z.string(),
  ts: z.string(),
  text: z.string(),
  user: z.string().optional(),
  username: z.string().optional(),
  channel: z.looseObject({ id: z.string(), name: z.string() }),
  permalink: z.string(),
  thread_ts: z.string().optional(),
});
export const slackSearchMessagesResponseSchema = slackApiResponseSchema.extend({
  messages: z.looseObject({
    total: z.number(),
    matches: z.array(slackSearchMatchSchema),
    paging: z.looseObject({
      count: z.number(),
      total: z.number(),
      page: z.number(),
      pages: z.number(),
    }),
  }),
});
export const slackUsersListResponseSchema = slackApiResponseSchema.extend({
  members: z.array(slackUserSchema),
  response_metadata: z
    .looseObject({ next_cursor: z.string().optional() })
    .optional(),
});
