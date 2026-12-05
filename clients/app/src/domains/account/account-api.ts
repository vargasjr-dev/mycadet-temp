/**
 * The account-level operator dial: the subscription state, waitlist
 * folded in — a waitlisted user reads `plan: null` with reason
 * `waitlisted`. The dial rides the serving host's account path — the
 * same spelling the operator layer serves and proxies verbatim to the
 * cloud on the operator's own credentials. The response is validated
 * with the surface's own schema at this boundary (the
 * assistants-management dial is the precedent). A failed dial resolves
 * to `{ ok: false }` — the profile page hides the section, it never
 * invents billing state.
 */

import { z } from "zod";

import { dial as dialCore } from "@app/lib/dial";

export type AccountResult<T> =
  | { ok: true; data: T }
  | { ok: false };

const SubscriptionSchema = z.object({
  plan: z.string().nullable(),
  reason: z.string().optional(),
});

export type AccountSubscription = z.infer<typeof SubscriptionSchema>;

/** The account's subscription state: the plan when an active infra
 * subscription exists, `plan: null` plus a reason otherwise
 * (`waitlisted` when the account is still cohort-gated). */
export async function fetchAccountSubscription(): Promise<
  AccountResult<AccountSubscription>
> {
  const { response, data } = await dialCore("/v1/account/subscription");
  if (!response?.ok) return { ok: false };
  const parsed = SubscriptionSchema.safeParse(data);
  if (!parsed.success) return { ok: false };
  return { ok: true, data: parsed.data };
}
