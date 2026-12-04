import { z } from "zod";

/** Minimal Gmail message metadata from list endpoint */
const gmailMessageRefSchema = z.looseObject({
  id: z.string(),
  threadId: z.string(),
});
export type GmailMessageRef = z.infer<typeof gmailMessageRefSchema>;

/** Gmail message list response */
export const gmailMessageListResponseSchema = z.looseObject({
  messages: z.array(gmailMessageRefSchema).optional(),
  nextPageToken: z.string().optional(),
  resultSizeEstimate: z.number().optional(),
});
export type GmailMessageListResponse = z.infer<
  typeof gmailMessageListResponseSchema
>;

/** A single header key-value pair */
const gmailHeaderSchema = z.looseObject({
  name: z.string(),
  value: z.string(),
});
export type GmailHeader = z.infer<typeof gmailHeaderSchema>;

/** Message payload part (recursive for multipart) */
export interface GmailMessagePart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: {
    attachmentId?: string;
    size?: number;
    data?: string; // base64url-encoded
  };
  parts?: GmailMessagePart[];
}

const gmailMessagePartSchema: z.ZodType<GmailMessagePart> = z.looseObject({
  partId: z.string().optional(),
  mimeType: z.string().optional(),
  filename: z.string().optional(),
  headers: z.array(gmailHeaderSchema).optional(),
  body: z
    .looseObject({
      attachmentId: z.string().optional(),
      size: z.number().optional(),
      data: z.string().optional(),
    })
    .optional(),
  parts: z.array(z.lazy(() => gmailMessagePartSchema)).optional(),
});

/** Full Gmail message */
export const gmailMessageSchema = z.looseObject({
  id: z.string(),
  threadId: z.string(),
  labelIds: z.array(z.string()).optional(),
  snippet: z.string().optional(),
  historyId: z.string().optional(),
  internalDate: z.string().optional(),
  payload: z.lazy(() => gmailMessagePartSchema).optional(),
  sizeEstimate: z.number().optional(),
  raw: z.string().optional(),
});
export type GmailMessage = z.infer<typeof gmailMessageSchema>;

/** Gmail thread response */
export const gmailThreadSchema = z.looseObject({
  id: z.string(),
  historyId: z.string().optional(),
  messages: z.array(gmailMessageSchema).optional(),
});
export type GmailThread = z.infer<typeof gmailThreadSchema>;

/** Gmail label */
const gmailLabelSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  type: z.enum(["system", "user"]).optional(),
  messageListVisibility: z.enum(["show", "hide"]).optional(),
  labelListVisibility: z
    .enum(["labelShow", "labelShowIfUnread", "labelHide"])
    .optional(),
  messagesTotal: z.number().optional(),
  messagesUnread: z.number().optional(),
  threadsTotal: z.number().optional(),
  threadsUnread: z.number().optional(),
  color: z
    .looseObject({
      textColor: z.string().optional(),
      backgroundColor: z.string().optional(),
    })
    .optional(),
});
export type GmailLabel = z.infer<typeof gmailLabelSchema>;

/** Gmail labels list response */
export const gmailLabelsListResponseSchema = z.looseObject({
  labels: z.array(gmailLabelSchema).optional(),
});
export type GmailLabelsListResponse = z.infer<
  typeof gmailLabelsListResponseSchema
>;

/** Gmail profile response */
export const gmailProfileSchema = z.looseObject({
  emailAddress: z.string(),
  messagesTotal: z.number().optional(),
  threadsTotal: z.number().optional(),
  historyId: z.string().optional(),
});
export type GmailProfile = z.infer<typeof gmailProfileSchema>;

/** Gmail draft response */
export const gmailDraftSchema = z.looseObject({
  id: z.string(),
  message: gmailMessageSchema.optional(),
});
export type GmailDraft = z.infer<typeof gmailDraftSchema>;

/** Modify request body */
export interface GmailModifyRequest {
  addLabelIds?: string[];
  removeLabelIds?: string[];
}

/** Message format for GET requests */
export type GmailMessageFormat = "minimal" | "full" | "raw" | "metadata";
