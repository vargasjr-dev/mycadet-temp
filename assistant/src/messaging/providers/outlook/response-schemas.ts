import { z } from "zod";

export const outlookUserProfileSchema = z.looseObject({
  displayName: z.string(),
  mail: z.string().nullish(),
  userPrincipalName: z.string(),
});
const outlookItemBodySchema = z.looseObject({
  contentType: z.enum(["text", "html"]),
  content: z.string(),
});
const outlookEmailAddressSchema = z.looseObject({
  name: z.string().optional(),
  address: z.string(),
});
const outlookRecipientSchema = z.looseObject({
  emailAddress: outlookEmailAddressSchema,
});
const outlookInternetMessageHeaderSchema = z.looseObject({
  name: z.string(),
  value: z.string(),
});
export const outlookMessageSchema = z.looseObject({
  id: z.string(),
  conversationId: z.string().nullish(),
  subject: z.string().nullish(),
  bodyPreview: z.string().nullish(),
  body: outlookItemBodySchema.nullish(),
  from: outlookRecipientSchema.nullish(),
  toRecipients: z.array(outlookRecipientSchema).nullish(),
  ccRecipients: z.array(outlookRecipientSchema).nullish(),
  receivedDateTime: z.string().nullish(),
  isRead: z.boolean().nullish(),
  hasAttachments: z.boolean().nullish(),
  parentFolderId: z.string().nullish(),
  categories: z.array(z.string()).nullish(),
  flag: z
    .looseObject({ flagStatus: z.enum(["notFlagged", "flagged", "complete"]) })
    .nullish(),
  internetMessageHeaders: z.array(outlookInternetMessageHeaderSchema).nullish(),
  webLink: z.string().nullish(),
});
export const outlookMessageListResponseSchema = z.looseObject({
  value: z.array(outlookMessageSchema).optional(),
  "@odata.nextLink": z.string().optional(),
  "@odata.count": z.number().optional(),
});
const outlookMailFolderSchema = z.looseObject({
  id: z.string(),
  displayName: z.string(),
  totalItemCount: z.number().optional(),
  unreadItemCount: z.number().optional(),
  parentFolderId: z.string().optional(),
  childFolderCount: z.number().optional(),
});
export const outlookMailFolderListResponseSchema = z.looseObject({
  value: z.array(outlookMailFolderSchema).optional(),
  "@odata.nextLink": z.string().optional(),
});
const outlookAttachmentSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  contentType: z.string(),
  size: z.number(),
  isInline: z.boolean(),
  "@odata.type": z.string().optional(),
});
export const outlookAttachmentListResponseSchema = z.looseObject({
  value: z.array(outlookAttachmentSchema).optional(),
  "@odata.nextLink": z.string().optional(),
});
export const outlookFileAttachmentSchema = outlookAttachmentSchema.extend({
  contentBytes: z.string(),
});
const outlookMessageRulePredicatesSchema = z.looseObject({
  senderContains: z.array(z.string()).optional(),
  subjectContains: z.array(z.string()).optional(),
  bodyContains: z.array(z.string()).optional(),
  fromAddresses: z.array(outlookRecipientSchema).optional(),
  hasAttachments: z.boolean().optional(),
  importance: z.enum(["low", "normal", "high"]).optional(),
});
const outlookMessageRuleActionsSchema = z.looseObject({
  moveToFolder: z.string().optional(),
  delete: z.boolean().optional(),
  stopProcessingRules: z.boolean().optional(),
  markAsRead: z.boolean().optional(),
  forwardTo: z.array(outlookRecipientSchema).optional(),
  markImportance: z.enum(["low", "normal", "high"]).optional(),
});
export const outlookMessageRuleSchema = z.looseObject({
  id: z.string().optional(),
  displayName: z.string(),
  sequence: z.number(),
  isEnabled: z.boolean(),
  conditions: outlookMessageRulePredicatesSchema.optional(),
  actions: outlookMessageRuleActionsSchema.optional(),
});
export const outlookMessageRuleListResponseSchema = z.looseObject({
  value: z.array(outlookMessageRuleSchema).optional(),
});
const outlookMasterCategorySchema = z.looseObject({
  displayName: z.string(),
  color: z.string(),
});
export const outlookMasterCategoryListResponseSchema = z.looseObject({
  value: z.array(outlookMasterCategorySchema).optional(),
});
export const outlookAutoReplySettingsSchema = z.looseObject({
  status: z.enum(["disabled", "alwaysEnabled", "scheduled"]),
  externalAudience: z.enum(["none", "contactsOnly", "all"]),
  internalReplyMessage: z.string().optional(),
  externalReplyMessage: z.string().optional(),
  scheduledStartDateTime: z
    .looseObject({ dateTime: z.string(), timeZone: z.string() })
    .optional(),
  scheduledEndDateTime: z
    .looseObject({ dateTime: z.string(), timeZone: z.string() })
    .optional(),
});
export const outlookDeltaResponseSchema = z.looseObject({
  value: z.array(outlookMessageSchema).optional(),
  "@odata.deltaLink": z.string().optional(),
  "@odata.nextLink": z.string().optional(),
});
