import z from "zod";

import { interfaceIdSchema } from "@mycadet/assistant-api";

/**
 * The runtime config a shell injects (`window.__CADET_CONFIG__`). This schema
 * is the single shape: hosts stamp it, served bundles parse the window
 * through it instead of re-declaring per-file object types.
 *
 * Deliberately remote-agnostic: the config carries the identity a served
 * surface needs (which assistant, its name) and nothing about which kind of
 * host serves it — the bundle's transport is same-origin regardless, and the
 * device id is the client's own (generated and persisted client side, like
 * every other client), never a host stamp.
 *
 * The URL fields are distinct origins in the topology, not synonyms:
 * `cloudUrl` is the cloud API base and `hubUrl` the cloud hub SPA the
 * pairing/settings pages link back to. The cloud login base is
 * deliberately absent: the loopback handoff reads it from the build's
 * environment seed (see startLoopbackAuth), keeping this config to the
 * origins a served bundle can't infer.
 */
export const InjectedConfigSchema = z.object({
  /**
   * Serving assistant's id, stamped by every host that fronts one assistant.
   * Required and truthy: the id is the bundle's primary key for everything
   * it loads — a host that cannot name its assistant has no business serving
   * the bundle, and treating the stamp as optional is what let the empty-id
   * boot state (and its `/v1/assistants/config`-style collapsed calls) exist
   * at all.
   */
  assistantId: z.string().min(1),
  /** Serving assistant's display name, stamped by every host that fronts one assistant. */
  assistantName: z.string().optional(),
  /** The embedding shell's interface id; absent in plain browsers. */
  interfaceId: interfaceIdSchema.optional(),
});

type InjectedConfig = z.infer<typeof InjectedConfigSchema>;

/**
 * The parsed injected config, or `undefined` when nothing usable was
 * injected (a host that injects nothing, or a config that doesn't parse).
 */
export function readInjectedConfig(): InjectedConfig | undefined {
  const parsed = InjectedConfigSchema.safeParse(window.__CADET_CONFIG__);
  return parsed.success ? parsed.data : undefined;
}
