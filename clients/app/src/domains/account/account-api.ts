/**
 * The account-level operator dials: the subscription state and the
 * waitlist flag, at the serving host's account paths — the same spelling
 * the operator layer serves and proxies verbatim to the cloud on the
 * operator's own credentials. Responses are validated with the surface's
 * own schemas at this boundary (the assistants-management dials are the
 * precedent). A failed dial resolves to `{ ok: false }` — the profile
 * page hides the section, it never invents billing state.
 */

import { z } from "zod";

import { dial as dialCore } from "@app/lib/dial";

export type AccountResult<T> = { ok: true; data: T } | { ok: false };

const SubscriptionSchema = z.object({
  plan: z.string().nullable(),
  reason: z.string().optional(),
});

const WaitlistSchema = z.object({
  waitlisted: z.boolean(),
});

export type AccountSubscription = z.infer<typeof SubscriptionSchema>;

/** The account's subscription state: the plan when an active infra
 * subscription exists, `plan: null` plus a reason otherwise. */
export async function fetchAccountSubscription(): Promise<
  AccountResult<AccountSubscription>
> {
  const { response, data } = await dialCore("/v1/account/subscription");
  if (!response?.ok) return { ok: false };
  const parsed = SubscriptionSchema.safeParse(data);
  if (!parsed.success) return { ok: false };
  return { ok: true, data: parsed.data };
}

/** The account's waitlist membership. */
export async function fetchAccountWaitlist(): Promise<
  AccountResult<{ waitlisted: boolean }>
> {
  const { response, data } = await dialCore("/v1/account/waitlist");
  if (!response?.ok) return { ok: false };
  const parsed = WaitlistSchema.safeParse(data);
  if (!parsed.success) return { ok: false };
  return { ok: true, data: parsed.data };
}
