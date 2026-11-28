import { z } from "zod";

export const followUpStatusSchema = z.enum([
  "pending",
  "resolved",
  "overdue",
  "nudged",
]);
export type FollowUpStatus = z.infer<typeof followUpStatusSchema>;

export interface FollowUp {
  id: string;
  channel: string;
  conversationId: string;
  contactId: string | null;
  sentAt: number;
  expectedResponseBy: number | null;
  status: FollowUpStatus;
  reminderScheduleId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface FollowUpCreateInput {
  channel: string;
  conversationId: string;
  contactId?: string | null;
  sentAt?: number;
  expectedResponseBy?: number | null;
  reminderScheduleId?: string | null;
}
