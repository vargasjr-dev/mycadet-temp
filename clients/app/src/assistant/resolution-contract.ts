import { z } from "zod";

import { RemoteSchema } from "@mycadet/local-mode/contract";

function publicUrl(value: string): boolean {
  if (/[\\\u0000-\u0020]/.test(value) || value.startsWith("//")) {
    return false;
  }
  if (
    (!value.startsWith("/") &&
      !/^https?:\/\//i.test(value) &&
      value.includes(":")) ||
    /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(value)
  ) {
    return false;
  }
  try {
    const url = new URL(value, "https://app.example");
    if (url.username || url.password || url.search || url.hash) {
      return false;
    }
    return (
      value.startsWith("/") ||
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    );
  } catch {
    return false;
  }
}

export const PublicUrlSchema = z
  .string()
  .min(1)
  .refine(
    publicUrl,
    "Expected a public host URL without credentials or query parameters.",
  );
export const ResolvedAssistantSchema = z.object({
  id: z.string().min(1),
  /**
   * Absent when the gateway's health body predates the version field, or
   * an edge stripped the reply — the assistant mounts either way, and the
   * clients' capability gates read an absent version as unmet.
   */
  version: z.string().min(1).optional(),
});

export const AssistantChoiceSchema = z.object({
  id: z.string().min(1),
  name: z
    .string()
    .nullish()
    .transform((name) => name?.trim() || "New Assistant"),
  /** The cloud's synced avatar thumbnail; null means the cloud holds none. */
  avatar_url: z.string().nullish(),
  /** When the cloud hatched the assistant (ISO 8601); null when unknown. */
  created: z.string().nullish(),
  /**
   * The assistant's own hosting kind, stamped per row by the serving control
   * plane — the cloud lists its assistants "cloud", a self-hosted edge
   * stamps its lockfile cloud. Unknown or absent values (servers predating
   * the stamp, a hostile row) fall back to undefined; the chooser then uses
   * the build's own remote.
   */
  remote: RemoteSchema.nullish().catch(() => undefined),
  /**
   * The assistant's admin-access opt-in (the owner's toggle on the
   * management page writes it through the operator's PATCH row; the
   * operator's list stamps it from the lockfile entry, the cloud's list
   * union from the cloud row). Absent values — servers predating the
   * field — decode to undefined, which the panel reads as not available.
   */
  allow_admin_access: z
    .boolean()
    .nullish()
    .catch(() => undefined),
});

export const AssistantResolutionSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), assistant: ResolvedAssistantSchema }),
  z.object({ status: z.literal("notReady") }),
  z.object({ status: z.literal("unavailable") }),
  // Selection carries no rows by design — the rows are the list contract's;
  // this arm just sends the shell to the selection page.
  z.object({ status: z.literal("selection") }),
  z.object({ status: z.literal("empty") }),
  z.object({ status: z.literal("unauthenticated") }),
]);
/**
 * What the list endpoint alone can answer: the choices on the machine
 * (nothing hatched is the empty arm), or no session to read them with. The chooser renders off this contract only —
 * the single-assistant resolution arms (ready/notReady/unavailable/empty)
 * belong to the shell's resolution flow, whose own selection arm carries no
 * rows — it routes here.
 */
export const AssistantListSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("selection"),
    assistants: z.array(AssistantChoiceSchema),
  }),
  z.object({ status: z.literal("empty") }),
  z.object({ status: z.literal("unauthenticated") }),
]);
export type ResolvedAssistant = z.infer<typeof ResolvedAssistantSchema>;
export type AssistantResolution = z.infer<typeof AssistantResolutionSchema>;
export type AssistantList = z.infer<typeof AssistantListSchema>;
export const AssistantNavigationSchema = z.object({
  source: z.literal("mycadet-web-nav"),
  nav: z.enum(["push", "replace", "pop"]),
  path: z.string(),
});

/**
 * The frame's HOST-navigation request: the assistant bundle opening a
 * surface outside its own url space (the account area — the Doctor page).
 * The frame listener allowlists `/account/*`; the schema only fixes the
 * message's shape.
 */
export const HostNavigationSchema = z.object({
  source: z.literal("mycadet-web-host-nav"),
  path: z.string(),
});

export const ShareFeedbackRequestSchema = z.object({
  source: z.literal("mycadet-web-share-feedback"),
});

/**
 * A host-proxy frame (`host_*_request` / `host_*_cancel`) the assistant
 * bundle received on its event stream and cannot serve itself — the
 * executors live in the desktop main process. The frame forwards the raw
 * message; the app shell posts it over the `cadet.hostProxy` bridge.
 */
export const HostProxyForwardSchema = z.object({
  source: z.literal("mycadet-web-host-proxy-forward"),
  message: z.record(z.string(), z.unknown()),
});
