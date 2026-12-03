/**
 * The Cadet cloud email API access shared by the email routes and the CLI:
 * client acquisition, the registered-address listing, and the email status
 * logic the `assistant email status` command invokes directly (no IPC hop).
 *
 * The configured email service is the currently active one: "cadet" — the
 * cloud-managed inbox — when an address is registered on the cloud, else a
 * credential-backed provider (resend, mailgun) via
 * {@link resolveConfiguredEmailService}, which is the same
 * credential-presence detection the email channel's readiness check
 * applies.
 */

import { z } from "zod";

import { CadetCloudClient } from "../cloud/client.js";
import {
  NotFoundError,
  RouteError,
  UnauthorizedError,
} from "../runtime/routes/errors.js";
import {
  type EmailService,
  resolveConfiguredEmailService,
} from "./email-service.js";
import {
  listEmailAddresses,
  type RegisteredEmailAddress,
} from "./registered-inbox.js";

/** The cloud's error wire shape. */

/** The cloud's error wire shape. */
const errorBodyProbe = z.object({
  detail: z.string().optional(),
});

export async function requireClient(): Promise<CadetCloudClient> {
  const client = await CadetCloudClient.create();
  if (!client) {
    throw new UnauthorizedError(
      "Platform credentials not configured. Run: assistant cloud connect",
    );
  }
  if (!client.cloudAssistantId) {
    throw new UnauthorizedError(
      "Assistant ID not configured. Run: assistant cloud connect",
    );
  }
  return client;
}

/** The cloud's status wire shape for a registered address. */
export const statusResponseProbe = z.object({
  address: z.string(),
  status: z.string(),
  created_at: z.string(),
  usage: z.object({
    sent_today: z.number(),
    daily_limit: z.number(),
    received_today: z.number(),
    sent_this_month: z.number(),
    received_this_month: z.number(),
  }),
});

/**
 * The registered addresses, or the route-appropriate error: a listing
 * failure maps to LIST_FAILED with the cloud's status when it sent one.
 */
export async function requireEmailAddressList(
  client: CadetCloudClient,
): Promise<RegisteredEmailAddress[]> {
  const list = await listEmailAddresses(client);
  if (!list.ok) {
    throw new RouteError(
      `Failed to list email addresses: ${list.detail}`,
      "LIST_FAILED",
      list.status ?? 502,
    );
  }
  return list.addresses;
}

/** The email status response: the currently configured service plus, for
 * "cadet", the registered inbox's address and usage. */
export interface EmailStatusResult {
  /** The currently configured email service. "cadet" is the cloud-managed
   * inbox; the other ids are credential-backed providers. */
  provider: EmailService;
  address?: string;
  status: string;
  created_at?: string;
  usage?: {
    sent_today: number;
    daily_limit: number;
    received_today: number;
    sent_this_month: number;
    received_this_month: number;
  };
}

/**
 * Resolve the currently configured email service and its status. Shared by
 * the email status route and the CLI command, which invokes this directly.
 *
 * Only the configured service is reported: a registered Cadet inbox wins
 * (the cloud path is the built-in), and a credential-backed provider shows
 * only when the Cadet path has nothing to show — no platform credentials
 * (UnauthorizedError) or no registered inbox (NotFoundError). Cloud
 * transport failures after identity (LIST_FAILED, STATUS_FAILED) are not
 * fallback-worthy: a registered inbox may exist, we just could not ask
 * about it, and reporting a credential-backed provider would mask the blip.
 */
export async function getEmailStatus(): Promise<EmailStatusResult> {
  const credentialService = await resolveConfiguredEmailService().catch(
    () => undefined,
  );

  try {
    const client = await requireClient();

    const addresses = await requireEmailAddressList(client);
    if (addresses.length === 0) {
      throw new NotFoundError(
        "No email address registered for this assistant. Run: assistant email register <username>",
      );
    }

    const target = addresses[0];

    const statusResponse = await client.fetch(
      `/v1/assistants/${client.cloudAssistantId}/email-addresses/${target.id}/status/`,
    );

    if (!statusResponse.ok) {
      const respBody = errorBodyProbe.parse(
        await statusResponse.json().catch(() => ({})),
      );
      const detail = respBody.detail ?? `HTTP ${statusResponse.status}`;
      throw new RouteError(
        String(detail),
        "STATUS_FAILED",
        statusResponse.status,
      );
    }

    const cloud = statusResponseProbe.parse(await statusResponse.json());
    return { provider: "cadet", ...cloud };
  } catch (err) {
    if (
      credentialService &&
      (err instanceof UnauthorizedError || err instanceof NotFoundError)
    ) {
      return { provider: credentialService, status: "configured" };
    }
    throw err;
  }
}
